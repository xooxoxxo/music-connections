import { z } from "zod/v4";
import { CAPABILITIES } from "./capabilities.js";
import { capabilityJsonSchema } from "./json-schema.js";
import { isAppKind, isKindName, parseKindRef } from "./kinds.js";
import { MAX_CATALOGUE_BYTES, MAX_CATALOGUE_MAPPINGS, MAX_MANIFEST_BYTES, REMOTE_TIMEOUT_MS } from "./limits.js";
import { parseMapping, type Mapping } from "./mapping.js";
import { readCapped } from "./body.js";
import { sha256Hex } from "./digest.js";
import { LinkError } from "./errors.js";

/**
 * The catalogue: the standard kinds, each version's JSON Schema, and the
 * standard mappings between versions. It is published as numbered release
 * bundles (`releases/<serial>.json`) plus an index naming the newest bundle
 * and its SHA-256. App kinds are not in it: they live in app manifests.
 */

export const CATALOGUE_FORMAT = "mc-catalogue/1";

export type Catalogue = {
  format: typeof CATALOGUE_FORMAT;
  serial: number;
  kinds: Record<string, { versions: Record<string, Record<string, unknown>> }>;
  mappings: Mapping[];
};

/** The catalogue index: which bundle is current, and its digest. */
export const CatalogueIndexSchema = z
  .object({
    format: z.literal(CATALOGUE_FORMAT),
    serial: z.number().int().positive(),
    bundle: z.string().regex(/^releases\/[1-9][0-9]{0,5}\.json$/),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .refine((i) => i.bundle === `releases/${i.serial}.json`, "bundle does not match serial");
export type CatalogueIndex = z.infer<typeof CatalogueIndexSchema>;

/** The catalogue this package was built with: serial 0, the six v1 kinds, no mappings. */
export const baseCatalogue = (): Catalogue => ({
  format: CATALOGUE_FORMAT,
  serial: 0,
  kinds: Object.fromEntries(
    CAPABILITIES.map((c) => [c, { versions: { "1": capabilityJsonSchema(c) as Record<string, unknown> } }]),
  ),
  mappings: [],
});

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** A copy of JSON data, or null when it cannot be copied. */
const copy = <T>(v: T): T | null => {
  try {
    return structuredClone(v);
  } catch {
    return null;
  }
};

const parseKinds = (raw: unknown): Catalogue["kinds"] | null => {
  if (!isPlainObject(raw)) return null;
  const kinds: Catalogue["kinds"] = {};
  for (const [kind, entry] of Object.entries(raw)) {
    if (!isKindName(kind) || isAppKind(kind)) return null;
    if (!isPlainObject(entry) || !isPlainObject(entry.versions)) return null;
    const versions: Record<string, Record<string, unknown>> = {};
    for (const [v, schema] of Object.entries(entry.versions)) {
      if (parseKindRef(`${kind}@${v}`) === null || !isPlainObject(schema)) return null;
      const copied = copy(schema);
      if (copied === null) return null;
      versions[v] = copied;
    }
    kinds[kind] = { versions };
  }
  return CAPABILITIES.every((c) => Object.hasOwn(kinds, c) && Object.hasOwn(kinds[c]!.versions, "1")) ? kinds : null;
};

const defines = (kinds: Catalogue["kinds"], ref: string): boolean => {
  const r = parseKindRef(ref)!;
  return Object.hasOwn(kinds, r.kind) && Object.hasOwn(kinds[r.kind]!.versions, String(r.version));
};

/**
 * Read a catalogue bundle, or null when it breaks a rule: the format, a
 * positive integer serial, standard kind names only, version keys 1 to 9999,
 * object schemas, all six capabilities at version 1, at most
 * MAX_CATALOGUE_MAPPINGS mappings, and no two kept mappings with the same
 * `from` and `to`. A single mapping that `parseMapping` refuses (an op from a
 * newer catalogue, say) or that names a kind version the catalogue does not
 * define is dropped and counted in `dropped`; it does not fail the catalogue.
 */
export const parseCatalogue = (raw: unknown): { catalogue: Catalogue; dropped: number } | null => {
  if (!isPlainObject(raw) || raw.format !== CATALOGUE_FORMAT) return null;
  const serial = raw.serial;
  if (typeof serial !== "number" || !Number.isSafeInteger(serial) || serial < 1) return null;
  const kinds = parseKinds(raw.kinds);
  if (kinds === null) return null;
  if (!Array.isArray(raw.mappings) || raw.mappings.length > MAX_CATALOGUE_MAPPINGS) return null;
  const mappings: Mapping[] = [];
  const pairs = new Set<string>();
  let dropped = 0;
  for (const r of raw.mappings) {
    const m = parseMapping(r);
    if (m === null || !defines(kinds, m.from) || !defines(kinds, m.to)) {
      dropped += 1;
      continue;
    }
    const pair = `${m.from} ${m.to}`;
    if (pairs.has(pair)) return null;
    pairs.add(pair);
    mappings.push(m);
  }
  return { catalogue: { format: CATALOGUE_FORMAT, serial, kinds, mappings }, dropped };
};

/** Where the catalogue index is published: this repository's `catalogue/index.json` on GitHub. */
export const CATALOGUE_INDEX_URL = "https://raw.githubusercontent.com/xooxoxxo/music-connections/main/catalogue/index.json";

/** Where `loadCatalogue` keeps the last good bundle text. */
export type CatalogueStore = { load(): Promise<string | null>; save(text: string): Promise<void> };

/** A store that lives as long as the process. */
export const memoryCatalogueStore = (): CatalogueStore => {
  let text: string | null = null;
  return {
    load: async () => text,
    save: async (t) => { text = t; },
  };
};

/** Why a fetch did not give a new catalogue. Fixed strings, safe to log. */
export type CatalogueFailure =
  | "catalogue unreachable"
  | "catalogue index invalid"
  | "catalogue too large"
  | "catalogue digest mismatch"
  | "catalogue invalid"
  | "catalogue older than cache";

export type CatalogueLoad = { catalogue: Catalogue; source: "fetched" | "cache" | "base"; reason?: CatalogueFailure };

class CatalogueFetchError extends Error {
  constructor(readonly reason: CatalogueFailure) { super(reason); }
}

/** GET `url` as text: no redirects, a timeout, status 200 only, at most `max` bytes. */
const getText = async (fetchFn: typeof fetch, url: string, max: number, tooLarge: CatalogueFailure): Promise<string> => {
  let res: Response;
  try {
    res = await fetchFn(url, { redirect: "error", signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS), headers: { accept: "application/json" } });
  } catch {
    throw new CatalogueFetchError("catalogue unreachable");
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    throw new CatalogueFetchError("catalogue unreachable");
  }
  try {
    return await readCapped(res, max);
  } catch (err) {
    throw new CatalogueFetchError(err instanceof LinkError && err.message === "response too large" ? tooLarge : "catalogue unreachable");
  }
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const readCache = async (store: CatalogueStore): Promise<Catalogue | null> => {
  try {
    const text = await store.load();
    return text === null ? null : (parseCatalogue(parseJson(text))?.catalogue ?? null);
  } catch {
    return null;
  }
};

/**
 * Fetch the newest catalogue: the index at `indexUrl` (default
 * CATALOGUE_INDEX_URL), then the bundle it names, which must match the
 * index's SHA-256 and serial. A serial never goes backwards: an index older
 * than the cached bundle keeps the cache, and one equal to it keeps the cache
 * without fetching the bundle. On any failure it returns the last good bundle
 * from `store`, else `baseCatalogue()`, with the reason. It never throws.
 *
 * The digest proves the bundle is the one the index names and that it
 * arrived whole; it does not prove who wrote it.
 */
export async function loadCatalogue(opts: { fetch: typeof fetch; store: CatalogueStore; indexUrl?: string }): Promise<CatalogueLoad> {
  const cache = await readCache(opts.store);
  const fallback = (reason: CatalogueFailure): CatalogueLoad =>
    cache ? { catalogue: cache, source: "cache", reason } : { catalogue: baseCatalogue(), source: "base", reason };
  try {
    const indexUrl = opts.indexUrl ?? CATALOGUE_INDEX_URL;
    const indexText = await getText(opts.fetch, indexUrl, MAX_MANIFEST_BYTES, "catalogue index invalid");
    const index = CatalogueIndexSchema.safeParse(parseJson(indexText));
    if (!index.success) return fallback("catalogue index invalid");
    if (cache && index.data.serial < cache.serial) return fallback("catalogue older than cache");
    if (cache && index.data.serial === cache.serial) return { catalogue: cache, source: "cache" };

    const text = await getText(opts.fetch, new URL(index.data.bundle, indexUrl).href, MAX_CATALOGUE_BYTES, "catalogue too large");
    if ((await sha256Hex(text)) !== index.data.sha256) return fallback("catalogue digest mismatch");
    const parsed = parseCatalogue(parseJson(text));
    if (!parsed || parsed.catalogue.serial !== index.data.serial) return fallback("catalogue invalid");
    try {
      await opts.store.save(text);
    } catch {
      // The bundle is good; a store that cannot save only loses the cache.
    }
    return { catalogue: parsed.catalogue, source: "fetched" };
  } catch (err) {
    return fallback(err instanceof CatalogueFetchError ? err.reason : "catalogue unreachable");
  }
}
