import { describe, it, expect, vi } from "vitest";
import { z } from "zod/v4";
import { pull, parseMapping, NoMappingChain, CAPABILITY_DATA, type FeedItem } from "../src/index.js";
import { json, deps } from "./helpers.js";

const album = { rg_mbid: null, artist: "A", title: "B" };
const v1 = (k: string, count = 3) => ({ key: k, op: "upsert", updated_at: "2026-10-15T10:00:00Z", data: { album, date: "2026-10-01", count, formats: [] } });
const v2 = (k: string, plays = 3) => ({ key: k, op: "upsert", updated_at: "2026-10-15T10:00:00Z", data: { album, date: "2026-10-01", plays, formats: [] } });
const toV1 = parseMapping({ from: "listens@2", to: "listens@1", ops: [{ op: "rename", path: "plays", to: "count" }] })!;
const toV2 = parseMapping({ from: "listens@1", to: "listens@2", ops: [{ op: "rename", path: "count", to: "plays" }] })!;
const listensV2 = z.object({ album: z.object({ rg_mbid: z.string().nullable(), artist: z.string(), title: z.string() }),
  date: z.string(), plays: z.number().int().min(1), formats: z.array(z.string()) });

// A neutral feed URL: pull does not care which protocol path a labelled page comes from.
const URL_ = "http://x/feed/listens";

function setup() {
  const seen: FeedItem[] = [];
  const base = { url: URL_, capability: "listens" as const, cursor: null, apply: async (it: FeedItem[]) => { seen.push(...it); } };
  return { seen, base };
}

describe("pull: receiver-side mappings", () => {
  it("converts a labelled v2 page through a mapping to v1", async () => {
    const { seen, base } = setup();
    const r1 = await pull({ ...base, mappings: [toV1] }, deps([json(200, { kind: "listens@2", items: [v2("a")], next: "c1", more: false })]).d);
    expect(seen[0]!.data).toEqual({ album, date: "2026-10-01", count: 3, formats: [] });
    expect(r1).toMatchObject({ applied: 1, skipped: 0, converted: 1 });
  });

  it("throws NoMappingChain when no chain reaches the wanted kind, applying nothing", async () => {
    const { seen, base } = setup();
    const err = await pull(base, deps([json(200, { kind: "listens@2", items: [v2("a")], next: "c1", more: false })]).d).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoMappingChain);
    expect(err).toMatchObject({ name: "NoMappingChain", from: "listens@2", to: "listens@1", message: "no mapping to the wanted kind" });
    expect(seen).toEqual([]);
  });

  it("stops at the first page with no chain, after applying and checkpointing the pages before it", async () => {
    const { base } = setup();
    const apply = vi.fn(async () => {});
    const onPage = vi.fn(async () => {});
    const { d } = deps([
      json(200, { items: [v1("a")], next: "c1", more: true }),
      json(200, { kind: "listens@3", items: [v2("b")], next: "c2", more: false }),
    ]);
    await expect(pull({ ...base, mappings: [toV1], apply, onPage }, d)).rejects.toMatchObject({ name: "NoMappingChain", from: "listens@3", to: "listens@1" });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(onPage.mock.calls).toEqual([["c1"]]);
  });

  it("skips a mapped item that fails the wanted schema and counts only applied conversions", async () => {
    const { seen, base } = setup();
    const r = await pull({ ...base, mappings: [toV1] },
      deps([json(200, { kind: "listens@2", items: [v2("a", 0), v2("b")], next: "c1", more: false })]).d);
    expect(r).toMatchObject({ applied: 1, skipped: 1, converted: 1 });
    expect(seen.map((i) => i.key)).toEqual(["b"]);
  });

  it("passes a tombstone on a labelled page through with data null, not counted as converted", async () => {
    const { seen, base } = setup();
    const tomb = { key: "t", op: "delete", updated_at: "2026-10-15T10:00:00Z", data: null };
    const r = await pull({ ...base, mappings: [toV1] },
      deps([json(200, { kind: "listens@2", items: [tomb], next: "c1", more: false })]).d);
    expect(seen).toEqual([tomb]);
    expect(r).toMatchObject({ applied: 1, skipped: 0, converted: 0 });
  });

  it("refuses want above version 1 without a dataSchema, before any fetch", async () => {
    const { base } = setup();
    const { d } = deps([json(200, { items: [], next: "c1", more: false })]);
    await expect(pull({ ...base, want: "listens@2" }, d)).rejects.toBeInstanceOf(TypeError);
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it("refuses an invalid want before any fetch", async () => {
    const { base } = setup();
    const { d } = deps([json(200, { items: [], next: "c1", more: false })]);
    await expect(pull({ ...base, want: "listens@0", dataSchema: listensV2 }, d)).rejects.toBeInstanceOf(TypeError);
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it("reads an unlabelled v1 page as listens@2 with a dataSchema and a v1 -> v2 mapping", async () => {
    const { seen, base } = setup();
    const r = await pull({ ...base, want: "listens@2", dataSchema: listensV2, mappings: [toV2] },
      deps([json(200, { items: [v1("a", 5)], next: "c1", more: false })]).d);
    expect(r).toMatchObject({ applied: 1, skipped: 0, converted: 1 });
    expect(seen[0]!.data).toEqual({ album, date: "2026-10-01", plays: 5, formats: [] });
  });

  it("pushes the wanted schema's parsed output, so unknown fields of mapped data are dropped", async () => {
    const { seen, base } = setup();
    const extra = { ...v2("a"), data: { ...v2("a").data, future_field: "x" } };
    await pull({ ...base, mappings: [toV1] }, deps([json(200, { kind: "listens@2", items: [extra], next: "c1", more: false })]).d);
    expect(seen[0]!.data).toEqual({ album, date: "2026-10-01", count: 3, formats: [] });
  });

  it("drops an item the mapping refuses and goes on with the pull", async () => {
    const { seen, base } = setup();
    const notObject = { key: "x", op: "upsert", updated_at: "2026-10-15T10:00:00Z", data: "nope" };
    const r = await pull({ ...base, mappings: [toV1] },
      deps([json(200, { kind: "listens@2", items: [notObject, v2("b")], next: "c1", more: false })]).d);
    expect(r).toMatchObject({ applied: 1, skipped: 1, converted: 1, cursor: "c1" });
    expect(seen.map((i) => i.key)).toEqual(["b"]);
  });

  it("fails a page with an invalid kind label before applying it", async () => {
    const { base } = setup();
    const apply = vi.fn(async () => {});
    for (const kind of [7, "listens", "Listens@1"]) {
      await expect(pull({ ...base, apply }, deps([json(200, { kind, items: [v1("a")], next: "c1", more: false })]).d)).rejects.toThrow("invalid kind label");
    }
    expect(apply).not.toHaveBeenCalled();
  });

  it("reads a page labelled with the wanted kind without mappings, converting nothing", async () => {
    const { base } = setup();
    const r = await pull(base, deps([json(200, { kind: "listens@1", items: [v1("a")], next: "c1", more: false })]).d);
    expect(r).toMatchObject({ applied: 1, skipped: 0, converted: 0 });
  });

  it("uses a given dataSchema for the default want", async () => {
    const { base } = setup();
    const strict = (CAPABILITY_DATA.listens as z.ZodObject).extend({ count: z.number().int().min(10) });
    const r = await pull({ ...base, dataSchema: strict }, deps([json(200, { items: [v1("a", 3), v1("b", 12)], next: "c1", more: false })]).d);
    expect(r).toMatchObject({ applied: 1, skipped: 1, converted: 0 });
  });
});
