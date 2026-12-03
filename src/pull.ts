import { z } from "zod/v4";
import { CAPABILITY_DATA, FeedPageSchema } from "./schemas.js";
import type { Capability } from "./capabilities.js";
import { MAX_FEED_LIMIT, MAX_FEED_PAGE_BYTES } from "./limits.js";
import { isKindRef, kindRef, type KindRef } from "./kinds.js";
import { pageKind } from "./feed.js";
import { applyMappings, type Mapping } from "./mapping.js";
import { findChain } from "./chain.js";

export class NeedsReapproval extends Error {}
/** A feed page exceeded the byte cap; the body was not fully read. */
export class FeedTooLarge extends Error {
  constructor(readonly limit: number) { super("feed page too large"); }
}
/** A feed page's kind has no chain of mappings to the kind the receiver wants. Nothing on that page was applied. */
export class NoMappingChain extends Error {
  override name = "NoMappingChain";
  constructor(readonly from: KindRef, readonly to: KindRef) { super("no mapping to the wanted kind"); }
}
export type FeedItem = { key: string; op: "upsert" | "delete"; updated_at: string; data: unknown };
export type PullDeps = { fetch: typeof fetch; getToken(): Promise<string>; refreshToken(): Promise<string>; sleep(ms: number): Promise<void> };
export type PullResult = { cursor: string; applied: number; skipped: number; resnapshot: boolean; truncated: boolean;
  /** Applied upserts that went through a non-empty chain of mappings. */
  converted: number };

/** Read a response body incrementally, aborting as soon as it exceeds `max` bytes. */
async function readCappedText(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel().catch(() => {}); throw new FeedTooLarge(max); }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0, text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); throw new FeedTooLarge(max); }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

async function readJson(res: Response): Promise<unknown> {
  const text = await readCappedText(res, MAX_FEED_PAGE_BYTES);
  try { return JSON.parse(text); } catch { throw new Error("invalid feed page"); }
}

export async function pull(
  opts: { url: string; capability: Capability; cursor: string | null; limit?: number; maxPages?: number;
          apply(items: FeedItem[]): Promise<void>; onResnapshot?(): Promise<void>;
          /** Called after each page is applied, with the cursor to resume from. */
          onPage?(cursor: string): Promise<void>;
          /** The kind version to deliver to `apply`. Default `<capability>@1`. */
          want?: KindRef;
          /** Mappings to convert each page's kind version to `want`. Default none. */
          mappings?: readonly Mapping[];
          /** Schema for `want`'s data. Default `CAPABILITY_DATA[capability]`; required when `want` is not `<capability>@1`. */
          dataSchema?: z.ZodTypeAny },
  deps: PullDeps,
): Promise<PullResult> {
  const v1 = kindRef(opts.capability, 1);
  const want = opts.want ?? v1;
  if (!isKindRef(want)) throw new TypeError("invalid want");
  if (want !== v1 && !opts.dataSchema) throw new TypeError("dataSchema is required when want is not version 1 of the capability");
  const dataSchema = opts.dataSchema ?? CAPABILITY_DATA[opts.capability];
  const mappings = opts.mappings ?? [];
  // The envelope only: each upsert's data is mapped first, then checked against `dataSchema`.
  const itemShape = FeedPageSchema(z.unknown()).shape.items.element;
  const chains = new Map<KindRef, Mapping[] | null>();
  let cursor = opts.cursor;
  let token = await deps.getToken();
  let refreshed = false, resnapshot = false, applied = 0, skipped = 0, converted = 0, pages = 0, rateWaits = 0, truncated = false;

  for (;;) {
    if (++pages > (opts.maxPages ?? 1000)) { truncated = true; break; }
    const u = new URL(opts.url);
    u.searchParams.set("limit", String(opts.limit ?? MAX_FEED_LIMIT));
    if (cursor) u.searchParams.set("since", cursor);
    // Never follow a redirect: a 3xx could send the bearer token, or the request
    // itself, to another host. "error" makes a standard fetch reject; the status
    // check covers a custom fetch that hands back the 3xx instead.
    const res = await deps.fetch(u, { redirect: "error", headers: { authorization: `Bearer ${token}`, accept: "application/json" } });
    if (res.status >= 300 && res.status < 400) throw new Error(`remote redirected (${res.status}); redirects are not followed`);

    if (res.status === 401) {
      if (refreshed) throw new NeedsReapproval("token rejected after refresh");
      try { token = await deps.refreshToken(); } catch { throw new NeedsReapproval("refresh failed"); }
      refreshed = true; pages--; continue;
    }
    if (res.status === 410) {
      if (resnapshot) throw new Error("410 on snapshot");
      await opts.onResnapshot?.();
      resnapshot = true; cursor = null; pages--; continue;
    }
    if (res.status === 429 || res.status === 503) {
      if (++rateWaits > 5) throw new Error(`remote busy (${res.status})`);
      const ra = Number(res.headers.get("retry-after"));
      await deps.sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 600) * 1000 : 30_000);
      pages--; continue;
    }
    if (!res.ok) throw new Error(`feed HTTP ${res.status}`);

    const parsed = await readJson(res);
    if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as { items?: unknown }).items)) {
      throw new Error("invalid feed page");
    }
    const body = parsed as { items: unknown[]; next?: string; more?: boolean; kind?: unknown };
    const label = pageKind(body, opts.capability);
    if (label === null) throw new Error("invalid kind label");
    if (!chains.has(label)) chains.set(label, findChain(mappings, label, want));
    const chain = chains.get(label);
    if (!chain) throw new NoMappingChain(label, want);
    const good: FeedItem[] = [];
    let pageConverted = 0;
    for (const raw of body.items) {
      const p = itemShape.safeParse(raw);
      if (!p.success) { skipped++; continue; }
      const item = p.data as FeedItem;
      if (item.op === "delete") { good.push(item); continue; }
      let data: unknown = item.data;
      if (chain.length > 0) {
        // A refused item (not an object, cannot be copied) is dropped; the pull goes on.
        const mapped = applyMappings(data, chain);
        if (!mapped.ok) { skipped++; continue; }
        data = mapped.data;
      }
      const checked = dataSchema.safeParse(data);
      if (!checked.success) { skipped++; continue; }
      good.push({ ...item, data: checked.data });
      if (chain.length > 0) pageConverted++;
    }
    if (good.length) await opts.apply(good);
    applied += good.length;
    converted += pageConverted;
    if (typeof body.next !== "string") throw new Error("feed page without next cursor");
    if (body.more && (body.next === "" || body.next === cursor)) throw new Error("feed cursor did not advance");
    cursor = body.next;
    await opts.onPage?.(cursor);
    if (!body.more) break;
  }
  return { cursor: cursor ?? "", applied, skipped, resnapshot, truncated, converted };
}
