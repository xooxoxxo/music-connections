import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CAPABILITIES,
  CATALOGUE_FORMAT,
  CatalogueIndexSchema,
  MAX_CATALOGUE_MAPPINGS,
  baseCatalogue,
  capabilityJsonSchema,
  parseCatalogue,
  sha256Hex,
  type Catalogue,
} from "../src/index.js";

const root = join(import.meta.dirname, "..");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");

const base = baseCatalogue();
const good = { from: "listens@2", to: "listens@1", ops: [{ op: "drop", path: "x" }] };
const newer = { from: "listens@1", to: "listens@2", ops: [{ op: "split_field", path: "x" }] };
const cat = (mappings: unknown[], extra: object = {}) => ({
  format: "mc-catalogue/1",
  serial: 3,
  kinds: { ...base.kinds, listens: { versions: { "1": {}, "2": {} } } },
  mappings,
  ...extra,
});
const withListens = (versions: Record<string, unknown>) => ({ kinds: { ...base.kinds, listens: { versions } } });

describe("sha256Hex", () => {
  it("digests the UTF-8 bytes as lowercase hex", async () => {
    expect(await sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("baseCatalogue", () => {
  it("is serial 0 with the six v1 kind schemas and no mappings", () => {
    expect(CATALOGUE_FORMAT).toBe("mc-catalogue/1");
    expect(base.format).toBe(CATALOGUE_FORMAT);
    expect(base.serial).toBe(0);
    expect(Object.keys(base.kinds).sort()).toEqual([...CAPABILITIES].sort());
    for (const c of CAPABILITIES) expect(base.kinds[c]!.versions["1"]).toEqual(capabilityJsonSchema(c));
    expect(base.mappings).toEqual([]);
  });
});

describe("the committed catalogue matches the code", () => {
  it("index, bundle digest, bundle contents and kind files agree", async () => {
    const index = CatalogueIndexSchema.parse(JSON.parse(read("catalogue", "index.json")));
    const text = read("catalogue", index.bundle);
    expect(await sha256Hex(text)).toBe(index.sha256);
    const parsed = parseCatalogue(JSON.parse(text))!;
    expect(parsed.dropped).toBe(0);
    expect(parsed.catalogue.serial).toBe(index.serial);
    expect(parsed.catalogue.kinds).toEqual(base.kinds);
    for (const c of CAPABILITIES)
      expect(JSON.parse(read("catalogue", "kinds", c, "1.schema.json"))).toEqual(capabilityJsonSchema(c));
  });
});

describe("CatalogueIndexSchema", () => {
  const index = { format: "mc-catalogue/1", serial: 4, bundle: "releases/4.json", sha256: "a".repeat(64) };
  it("accepts a well-formed index", () => {
    expect(CatalogueIndexSchema.safeParse(index).success).toBe(true);
  });
  it.each([
    ["bundle naming another serial", { bundle: "releases/5.json" }],
    ["bundle outside releases", { bundle: "../4.json" }],
    ["bundle with a leading zero", { serial: 4, bundle: "releases/04.json" }],
    ["upper-case digest", { sha256: "A".repeat(64) }],
    ["short digest", { sha256: "a".repeat(63) }],
    ["serial 0", { serial: 0, bundle: "releases/0.json" }],
    ["other format", { format: "mc-catalogue/2" }],
  ])("refuses %s", (_, patch) => {
    expect(CatalogueIndexSchema.safeParse({ ...index, ...patch }).success).toBe(false);
  });
});

describe("parseCatalogue", () => {
  it("drops only the mapping with an op it does not know (a newer catalogue)", () => {
    expect(parseCatalogue(cat([good, newer]))).toMatchObject({ dropped: 1, catalogue: { mappings: [good] } });
  });

  it("drops a mapping that names an undefined kind or version", () => {
    expect(parseCatalogue(cat([{ ...good, from: "listens@7" }]))!.dropped).toBe(1);
    expect(parseCatalogue(cat([{ ...good, from: "plays@2" }]))!.dropped).toBe(1);
    expect(parseCatalogue(cat([{ ...good, to: "ratings@2" }]))!.dropped).toBe(1);
  });

  it("refuses two valid mappings with the same from and to", () => {
    expect(parseCatalogue(cat([good, good]))).toBeNull();
    expect(parseCatalogue(cat([good, { ...good, ops: [{ op: "drop", path: "y" }] }]))).toBeNull();
  });

  it("refuses a wrong format or serial", () => {
    expect(parseCatalogue(cat([], { format: "mc-catalogue/2" }))).toBeNull();
    for (const serial of [0, -1, 1.5, "3", null]) expect(parseCatalogue(cat([], { serial }))).toBeNull();
  });

  it("refuses a catalogue missing any of the six v1 kinds", () => {
    expect(parseCatalogue(cat([], { kinds: { listens: { versions: { "1": {} } } } }))).toBeNull();
    expect(parseCatalogue(cat([], withListens({ "2": {} })))).toBeNull();
  });

  it("refuses an app kind, or a name that is not a kind", () => {
    expect(parseCatalogue(cat([], { kinds: { ...base.kinds, "myapp.plays": { versions: { "1": {} } } } }))).toBeNull();
    expect(parseCatalogue(cat([], { kinds: { ...base.kinds, Plays: { versions: { "1": {} } } } }))).toBeNull();
  });

  it("refuses version keys outside 1 to 9999 and schemas that are not objects", () => {
    for (const v of ["0", "01", "10000", "x", ""]) expect(parseCatalogue(cat([], withListens({ "1": {}, [v]: {} })))).toBeNull();
    for (const s of [[], null, "s", 1]) expect(parseCatalogue(cat([], withListens({ "1": s })))).toBeNull();
    expect(parseCatalogue(cat([], withListens({ "1": {}, "9999": {} })))).not.toBeNull();
  });

  it("refuses broken structure", () => {
    for (const raw of [null, [], "x", cat([], { kinds: [] }), cat([], { mappings: {} }), cat([], withListens([] as never))])
      expect(parseCatalogue(raw)).toBeNull();
  });

  it("refuses more than MAX_CATALOGUE_MAPPINGS mappings", () => {
    const many = Array.from({ length: MAX_CATALOGUE_MAPPINGS + 1 }, () => newer);
    expect(parseCatalogue(cat(many))).toBeNull();
    expect(parseCatalogue(cat(many.slice(1)))!.dropped).toBe(MAX_CATALOGUE_MAPPINGS);
  });

  it("keeps copies, so later changes to the raw input do not reach it", () => {
    // A fresh baseCatalogue(), not cat(): cat() shares base.kinds' nested objects with every later test.
    const fresh = baseCatalogue();
    const kinds: Catalogue["kinds"] = { ...fresh.kinds, listens: { versions: { "1": {}, "2": {} } } };
    const raw = { ...fresh, serial: 3, kinds, mappings: [good] as unknown[] };
    const { catalogue } = parseCatalogue(raw)!;
    raw.kinds.ratings!.versions["1"]!.type = "changed";
    raw.mappings.length = 0;
    expect(catalogue.kinds.ratings!.versions["1"]).toEqual(capabilityJsonSchema("ratings"));
    expect(catalogue.mappings).toHaveLength(1);
    expect(base.kinds.ratings!.versions["1"]).toEqual(capabilityJsonSchema("ratings"));
  });

  it("accepts the base catalogue once it has a positive serial", () => {
    expect(parseCatalogue({ ...base, serial: 1 })).toEqual({ catalogue: { ...base, serial: 1 }, dropped: 0 });
  });
});
