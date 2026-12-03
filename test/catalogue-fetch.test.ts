import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CATALOGUE_INDEX_URL,
  MAX_CATALOGUE_BYTES,
  MAX_MANIFEST_BYTES,
  baseCatalogue,
  loadCatalogue,
  memoryCatalogueStore,
  pull,
  sha256Hex,
  type CatalogueStore,
  type FeedItem,
} from "../src/index.js";
import { deps, json } from "./helpers.js";

const root = join(import.meta.dirname, "..");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");

const indexText = read("catalogue", "index.json");
const bundle1 = read("catalogue", "releases", "1.json");
const bundleUrl = (serial: number) => new URL(`releases/${serial}.json`, CATALOGUE_INDEX_URL).href;

type Route = () => Response | Promise<Response>;
/** A fetch that serves `routes` by URL (404 otherwise) and records each call with its init. */
function fakeFetch(routes: Record<string, Route>) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch = vi.fn(async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u);
    calls.push({ url, init });
    const route = routes[url];
    return route ? route() : new Response("not found", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls, urls: () => calls.map((c) => c.url) };
}

const text = (body: string, init: ResponseInit = {}) => () => new Response(body, { status: 200, ...init });

/** A store that records saves. */
function spyStore(initial: string | null = null): CatalogueStore & { save: ReturnType<typeof vi.fn> } {
  const inner = memoryCatalogueStore();
  let seeded = initial;
  return {
    load: async () => (seeded !== null ? seeded : inner.load()),
    save: vi.fn(async (t: string) => { seeded = null; await inner.save(t); }),
  };
}

/** A bundle at `serial` built from the serial-1 bundle, with extra kinds and mappings. */
function bundleAt(serial: number, extra: { kinds?: Record<string, unknown>; mappings?: unknown[] } = {}): string {
  const b = JSON.parse(bundle1) as { serial: number; kinds: Record<string, unknown>; mappings: unknown[] };
  b.serial = serial;
  Object.assign(b.kinds, extra.kinds ?? {});
  b.mappings = extra.mappings ?? [];
  return JSON.stringify(b, null, 2) + "\n";
}

async function indexFor(serial: number, bundleText: string, bundle = `releases/${serial}.json`): Promise<string> {
  return JSON.stringify({ format: "mc-catalogue/1", serial, bundle, sha256: await sha256Hex(bundleText) });
}

/** Routes serving the committed index and serial-1 bundle. */
const committed = (): Record<string, Route> => ({
  [CATALOGUE_INDEX_URL]: text(indexText),
  [bundleUrl(1)]: text(bundle1),
});

describe("loadCatalogue", () => {
  it("fetches the committed index and bundle, saves the bundle text, and never follows a redirect", async () => {
    const f = fakeFetch(committed());
    const store = spyStore();
    const r = await loadCatalogue({ fetch: f.fetch, store });
    expect(r.source).toBe("fetched");
    expect(r.reason).toBeUndefined();
    expect(r.catalogue.serial).toBe(1);
    expect(await store.load()).toBe(bundle1);
    expect(f.urls()).toEqual([CATALOGUE_INDEX_URL, bundleUrl(1)]);
    for (const c of f.calls) {
      expect(c.init?.redirect).toBe("error");
      expect(c.init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("uses CATALOGUE_INDEX_URL, the repository's public raw path", () => {
    expect(CATALOGUE_INDEX_URL).toBe("https://raw.githubusercontent.com/xooxoxxo/music-connections/main/catalogue/index.json");
  });

  it("refuses a bundle whose bytes do not match the digest, and saves nothing", async () => {
    const changed = bundle1.replace('"format"', '"formaT"');
    expect(changed).not.toBe(bundle1);
    const f = fakeFetch({ ...committed(), [bundleUrl(1)]: text(changed) });
    const store = spyStore();
    const r = await loadCatalogue({ fetch: f.fetch, store });
    expect(r).toMatchObject({ source: "base", reason: "catalogue digest mismatch" });
    expect(r.catalogue).toEqual(baseCatalogue());
    expect(store.save).not.toHaveBeenCalled();
  });

  it("keeps a newer cache when the index is older, without fetching the bundle", async () => {
    const f = fakeFetch(committed());
    const store = spyStore(bundleAt(2));
    const r = await loadCatalogue({ fetch: f.fetch, store });
    expect(r).toMatchObject({ source: "cache", reason: "catalogue older than cache" });
    expect(r.catalogue.serial).toBe(2);
    expect(f.urls()).toEqual([CATALOGUE_INDEX_URL]);
    expect(store.save).not.toHaveBeenCalled();
  });

  it("keeps a cache at the index's serial with no reason, without fetching the bundle", async () => {
    const f = fakeFetch(committed());
    const store = spyStore(bundle1);
    const r = await loadCatalogue({ fetch: f.fetch, store });
    expect(r.source).toBe("cache");
    expect(r.reason).toBeUndefined();
    expect(r.catalogue.serial).toBe(1);
    expect(f.urls()).toEqual([CATALOGUE_INDEX_URL]);
  });

  it("replaces an older cache with a newer fetched bundle", async () => {
    const b2 = bundleAt(2);
    const f = fakeFetch({ [CATALOGUE_INDEX_URL]: text(await indexFor(2, b2)), [bundleUrl(2)]: text(b2) });
    const store = spyStore(bundle1);
    const r = await loadCatalogue({ fetch: f.fetch, store });
    expect(r).toMatchObject({ source: "fetched" });
    expect(r.catalogue.serial).toBe(2);
    expect(store.save).toHaveBeenCalledWith(b2);
  });

  it("falls back to the cache, else the base catalogue, when fetch rejects", async () => {
    const fail = vi.fn(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    const withCache = await loadCatalogue({ fetch: fail, store: spyStore(bundle1) });
    expect(withCache).toMatchObject({ source: "cache", reason: "catalogue unreachable" });
    expect(withCache.catalogue.serial).toBe(1);
    const without = await loadCatalogue({ fetch: fail, store: spyStore() });
    expect(without).toMatchObject({ source: "base", reason: "catalogue unreachable" });
    expect(without.catalogue).toEqual(baseCatalogue());
  });

  it("treats an index that answers 404, or 302 with a location, as unreachable", async () => {
    const f404 = fakeFetch({});
    expect(await loadCatalogue({ fetch: f404.fetch, store: spyStore() })).toMatchObject({ source: "base", reason: "catalogue unreachable" });
    const f302 = fakeFetch({
      [CATALOGUE_INDEX_URL]: () => new Response(null, { status: 302, headers: { location: "https://other.example/index.json" } }),
    });
    expect(await loadCatalogue({ fetch: f302.fetch, store: spyStore() })).toMatchObject({ source: "base", reason: "catalogue unreachable" });
    expect(f302.urls()).toEqual([CATALOGUE_INDEX_URL]);
  });

  it("treats a bundle that answers 404 as unreachable", async () => {
    const f = fakeFetch({ [CATALOGUE_INDEX_URL]: text(indexText) });
    expect(await loadCatalogue({ fetch: f.fetch, store: spyStore() })).toMatchObject({ source: "base", reason: "catalogue unreachable" });
  });

  it.each(["../evil.json", "https://other.example/releases/1.json"])("refuses an index naming bundle %s, without fetching it", async (bundle) => {
    const f = fakeFetch({ ...committed(), [CATALOGUE_INDEX_URL]: text(await indexFor(1, bundle1, bundle)) });
    const r = await loadCatalogue({ fetch: f.fetch, store: spyStore() });
    expect(r).toMatchObject({ source: "base", reason: "catalogue index invalid" });
    expect(f.urls()).toEqual([CATALOGUE_INDEX_URL]);
  });

  it("refuses an index that is not JSON, or larger than MAX_MANIFEST_BYTES, as an invalid index", async () => {
    const notJson = fakeFetch({ ...committed(), [CATALOGUE_INDEX_URL]: text("{") });
    expect(await loadCatalogue({ fetch: notJson.fetch, store: spyStore() })).toMatchObject({ reason: "catalogue index invalid" });
    const big = fakeFetch({ ...committed(), [CATALOGUE_INDEX_URL]: text(" ".repeat(MAX_MANIFEST_BYTES + 1) + indexText) });
    expect(await loadCatalogue({ fetch: big.fetch, store: spyStore() })).toMatchObject({ source: "base", reason: "catalogue index invalid" });
    expect(big.urls()).toEqual([CATALOGUE_INDEX_URL]);
  });

  it("refuses a bundle whose serial is not the index's, even when the digest matches", async () => {
    const b2 = bundleAt(2);
    const f = fakeFetch({ [CATALOGUE_INDEX_URL]: text(await indexFor(1, b2)), [bundleUrl(1)]: text(b2) });
    const store = spyStore();
    const r = await loadCatalogue({ fetch: f.fetch, store });
    expect(r).toMatchObject({ source: "base", reason: "catalogue invalid" });
    expect(store.save).not.toHaveBeenCalled();
  });

  it("refuses a bundle that is not a valid catalogue, even when the digest matches", async () => {
    const bad = "{\"format\": \"mc-catalogue/1\"}";
    const f = fakeFetch({ [CATALOGUE_INDEX_URL]: text(await indexFor(1, bad)), [bundleUrl(1)]: text(bad) });
    expect(await loadCatalogue({ fetch: f.fetch, store: spyStore() })).toMatchObject({ source: "base", reason: "catalogue invalid" });
    const notJson = "{";
    const g = fakeFetch({ [CATALOGUE_INDEX_URL]: text(await indexFor(1, notJson)), [bundleUrl(1)]: text(notJson) });
    expect(await loadCatalogue({ fetch: g.fetch, store: spyStore() })).toMatchObject({ source: "base", reason: "catalogue invalid" });
  });

  it("refuses a bundle declaring more than MAX_CATALOGUE_BYTES", async () => {
    const f = fakeFetch({
      ...committed(),
      [bundleUrl(1)]: text(bundle1, { headers: { "content-length": String(MAX_CATALOGUE_BYTES + 1) } }),
    });
    const r = await loadCatalogue({ fetch: f.fetch, store: spyStore() });
    expect(r).toMatchObject({ source: "base", reason: "catalogue too large" });
  });

  it("treats an unparseable cache as no cache", async () => {
    const fail = vi.fn(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    const r = await loadCatalogue({ fetch: fail, store: spyStore("not json") });
    expect(r).toMatchObject({ source: "base", reason: "catalogue unreachable" });
  });

  it("never throws, even when the store and fetch throw unexpected errors", async () => {
    const store: CatalogueStore = {
      load: async () => { throw new Error("disk gone"); },
      save: async () => { throw new Error("disk gone"); },
    };
    const odd = vi.fn(async () => { throw "not an error"; }) as unknown as typeof fetch;
    expect(await loadCatalogue({ fetch: odd, store })).toMatchObject({ source: "base", reason: "catalogue unreachable" });
    const f = fakeFetch(committed());
    const r = await loadCatalogue({ fetch: f.fetch, store });
    expect(r.source).toBe("fetched");
    expect(r.catalogue.serial).toBe(1);
  });

  it("fetches from indexUrl when given, resolving the bundle next to it", async () => {
    const indexUrl = "https://mirror.example/cat/index.json";
    const f = fakeFetch({ [indexUrl]: text(indexText), "https://mirror.example/cat/releases/1.json": text(bundle1) });
    const r = await loadCatalogue({ fetch: f.fetch, store: memoryCatalogueStore(), indexUrl });
    expect(r.source).toBe("fetched");
    expect(f.urls()).toEqual([indexUrl, "https://mirror.example/cat/releases/1.json"]);
  });
});

describe("memoryCatalogueStore", () => {
  it("starts empty and returns what was saved", async () => {
    const s = memoryCatalogueStore();
    expect(await s.load()).toBeNull();
    await s.save("x");
    expect(await s.load()).toBe("x");
  });
});

const album = { rg_mbid: null, artist: "A", title: "B" };
const feedUrl = "http://x/feed/listens";

describe("pull with a loaded catalogue", () => {
  it("still applies an unlabelled v1 page with the base catalogue", async () => {
    const fail = vi.fn(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    const loaded = await loadCatalogue({ fetch: fail, store: memoryCatalogueStore() });
    expect(loaded.source).toBe("base");
    const seen: FeedItem[] = [];
    const item = { key: "a", op: "upsert", updated_at: "2026-10-15T10:00:00Z", data: { album, date: "2026-10-01", count: 3, formats: [] } };
    const r = await pull(
      { url: feedUrl, capability: "listens", cursor: null, mappings: loaded.catalogue.mappings, apply: async (it) => { seen.push(...it); } },
      deps([json(200, { items: [item], next: "c1", more: false })]).d,
    );
    expect(r).toMatchObject({ applied: 1, skipped: 0, converted: 0 });
    expect(seen.map((i) => i.data)).toEqual([item.data]);
  });

  it("reads a listens@2 page as listens@1 through a mapping fetched at run time", async () => {
    const b2 = bundleAt(2, {
      kinds: { listens: { versions: { "1": { type: "object" }, "2": { type: "object" } } } },
      mappings: [
        { from: "listens@1", to: "listens@2", ops: [{ op: "rename", path: "count", to: "plays" }] },
        { from: "listens@2", to: "listens@1", ops: [{ op: "rename", path: "plays", to: "count" }] },
      ],
    });
    const f = fakeFetch({ [CATALOGUE_INDEX_URL]: text(await indexFor(2, b2)), [bundleUrl(2)]: text(b2) });
    const loaded = await loadCatalogue({ fetch: f.fetch, store: memoryCatalogueStore() });
    expect(loaded.source).toBe("fetched");
    expect(loaded.catalogue.mappings).toHaveLength(2);

    const v2 = (key: string, plays: number) => ({ key, op: "upsert", updated_at: "2026-10-15T10:00:00Z", data: { album, date: "2026-10-01", plays, formats: [] } });
    const seen: FeedItem[] = [];
    const r = await pull(
      { url: feedUrl, capability: "listens", cursor: null, want: "listens@1", mappings: loaded.catalogue.mappings, apply: async (it) => { seen.push(...it); } },
      deps([json(200, { kind: "listens@2", items: [v2("a", 3), v2("b", 5)], next: "c1", more: false })]).d,
    );
    expect(seen.map((i) => i.data)).toEqual([
      { album, date: "2026-10-01", count: 3, formats: [] },
      { album, date: "2026-10-01", count: 5, formats: [] },
    ]);
    expect(r).toMatchObject({ applied: 2, skipped: 0, converted: 2 });
  });
});
