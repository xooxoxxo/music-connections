import { describe, expect, it } from "vitest";
import {
  MAPPING_OPS, MAX_DEFAULT_VALUE_BYTES, MAX_MAPPING_OPS, MAX_MAP_TABLE_ENTRIES, MAX_PATH_DEPTH, UNITS,
  acceptAppMappings, applyMappings, parseMapping, type Mapping,
} from "../src/index.js";

const m = (ops: unknown[], from = "listens@2", to = "listens@1") => parseMapping({ from, to, ops })!;
const run = (d: unknown, c: Mapping[]) => {
  const r = applyMappings(d, c);
  if (!r.ok) throw new Error(r.reason);
  return r.data;
};
const album = { rg_mbid: null, artist: "A", title: "B" };

describe("constants", () => {
  it("names the six ops, the unit groups and the limits", () => {
    expect(MAPPING_OPS).toEqual(["rename", "move", "drop", "default", "map_values", "convert_unit"]);
    expect(UNITS).toEqual({ score: ["score-0-1", "score-0-5", "score-0-10", "score-0-100"], duration: ["ms", "s", "min", "h"] });
    expect([MAX_MAPPING_OPS, MAX_PATH_DEPTH, MAX_MAP_TABLE_ENTRIES, MAX_DEFAULT_VALUE_BYTES]).toEqual([50, 8, 200, 1024]);
  });
});

describe("applyMappings", () => {
  it("rename moves the key under the same parent and overwrites an existing target", () => {
    expect(applyMappings({ album, plays: 3 }, [m([{ op: "rename", path: "plays", to: "count" }])]))
      .toEqual({ ok: true, data: { album, count: 3 } });
    expect(run({ count: 1, plays: 3 }, [m([{ op: "rename", path: "plays", to: "count" }])])).toEqual({ count: 3 });
    expect(run({ a: { x: 1 } }, [m([{ op: "rename", path: "a.x", to: "y" }])])).toEqual({ a: { y: 1 } });
    expect(run({ a: [{ x: 1 }, { z: 2 }] }, [m([{ op: "rename", path: "a.*.x", to: "y" }])])).toEqual({ a: [{ y: 1 }, { z: 2 }] });
    expect(run({ a: 1 }, [m([{ op: "rename", path: "a", to: "a" }])])).toEqual({ a: 1 });
  });

  it("move takes the value out and sets it at the target, creating plain-object parents", () => {
    expect(run({ when: { day: "2026-10-01" } }, [m([{ op: "move", from: "when.day", to: "date" }])]))
      .toEqual({ when: {}, date: "2026-10-01" });
    expect(run({ day: 1 }, [m([{ op: "move", from: "day", to: "when.at.day" }])])).toEqual({ when: { at: { day: 1 } } });
    expect(run({ day: 1, when: 5 }, [m([{ op: "move", from: "day", to: "when.day" }])])).toEqual({ day: 1, when: 5 });
    expect(run({ day: 1, when: [] }, [m([{ op: "move", from: "day", to: "when.day" }])])).toEqual({ day: 1, when: [] });
    expect(run({ a: 1 }, [m([{ op: "move", from: "day", to: "when.day" }])])).toEqual({ a: 1 });
  });

  it("drop deletes the key", () => {
    expect(run({ a: 1, b: 2 }, [m([{ op: "drop", path: "b" }])])).toEqual({ a: 1 });
    expect(run({ a: 1 }, [m([{ op: "drop", path: "b" }])])).toEqual({ a: 1 });
    expect(run({ f: [{ a: 1, b: 2 }, 7] }, [m([{ op: "drop", path: "f.*.b" }])])).toEqual({ f: [{ a: 1 }, 7] });
  });

  it("default sets a value only when the key is absent", () => {
    expect(run({}, [m([{ op: "default", path: "formats", value: [] }])])).toEqual({ formats: [] });
    expect(run({ formats: null }, [m([{ op: "default", path: "formats", value: [] }])])).toEqual({ formats: null });
    expect(run({ a: "x" }, [m([{ op: "default", path: "a.b", value: 1 }])])).toEqual({ a: "x" });
  });

  it("default inserts a copy each time, so outputs and the mapping never share it", () => {
    const mapping = m([{ op: "default", path: "formats", value: [] }]);
    const one = run({}, [mapping]);
    const two = run({}, [mapping]);
    (one.formats as unknown[]).push("leak");
    expect(two).toEqual({ formats: [] });
    expect(mapping.ops[0]).toEqual({ op: "default", path: "formats", value: [] });
    const both = run({ x: [{}, {}] }, [m([{ op: "default", path: "x.*.f", value: { n: [] } }])]);
    const [a, b] = both.x as Array<{ f: { n: unknown[] } }>;
    a!.f.n.push(1);
    expect(b!.f).toEqual({ n: [] });
  });

  it("map_values replaces matching scalars, keeps or drops the rest", () => {
    const fmt = { op: "map_values", path: "formats.*.kind", table: { lp: "vinyl", "compact-disc": "cd" } };
    expect(run({ formats: [{ kind: "lp" }, { kind: "tape" }] }, [m([fmt])]))
      .toEqual({ formats: [{ kind: "vinyl" }, { kind: "tape" }] });
    expect(run({ formats: [{ kind: "lp" }, { kind: "tape" }] }, [m([{ ...fmt, otherwise: "drop" }])]))
      .toEqual({ formats: [{ kind: "vinyl" }, {}] });
    const flags = { op: "map_values", path: "f", table: { "1": "one", true: "yes" } };
    expect(run({ f: 1 }, [m([flags])])).toEqual({ f: "one" });
    expect(run({ f: true }, [m([flags])])).toEqual({ f: "yes" });
    expect(run({ f: { x: 1 } }, [m([{ ...flags, otherwise: "drop" }])])).toEqual({ f: { x: 1 } });
    // `*` last: each element; an unmatched element stays even with otherwise: "drop"
    const tags = { op: "map_values", path: "tags.*", table: { a: "A" }, otherwise: "drop" };
    expect(run({ tags: ["a", "b", 3] }, [m([tags])])).toEqual({ tags: ["A", "b", 3] });
  });

  it("convert_unit scales finite numbers and leaves the rest", () => {
    const r = (from: string, to: string) => m([{ op: "convert_unit", path: "v", from, to }]);
    expect(run({ rating: 4.5 }, [m([{ op: "convert_unit", path: "rating", from: "score-0-5", to: "score-0-10" }])])).toEqual({ rating: 9 });
    expect(run({ d: 1500 }, [m([{ op: "convert_unit", path: "d", from: "ms", to: "s" }])])).toEqual({ d: 1.5 });
    expect(run({ rating: "x" }, [m([{ op: "convert_unit", path: "rating", from: "score-0-5", to: "score-0-10" }])])).toEqual({ rating: "x" });
    expect(run({ v: 1 }, [r("score-0-10", "score-0-1")])).toEqual({ v: 0.1 });
    expect(run({ v: 1 }, [r("score-0-100", "score-0-5")])).toEqual({ v: 0.05 });
    expect(run({ v: 2 }, [r("score-0-10", "score-0-5")])).toEqual({ v: 1 });
    expect(run({ v: 1 }, [r("h", "min")])).toEqual({ v: 60 });
    expect(run({ v: 90 }, [r("s", "min")])).toEqual({ v: 1.5 });
    expect(run({ v: 1 }, [r("score-0-10", "score-0-5")])).toEqual({ v: 0.5 });
    expect(run({ v: 1 }, [r("min", "ms")])).toEqual({ v: 60000 });
    expect(run({ v: 1 / 3 }, [r("s", "s")])).toEqual({ v: 0.333333 });
    expect(run({ v: null }, [r("s", "ms")])).toEqual({ v: null });
    expect(run({ v: 1e308 }, [r("h", "ms")])).toEqual({ v: 1e308 });
    expect(run({ v: [60, "x", 120] }, [m([{ op: "convert_unit", path: "v.*", from: "s", to: "min" }])])).toEqual({ v: [1, "x", 2] });
  });

  it("runs mappings in chain order and ops in list order", () => {
    // plays -> count, then count 0-5 -> 0-10
    expect(run({ plays: 2 }, [m([{ op: "rename", path: "plays", to: "count" }], "x@3", "x@2"),
      m([{ op: "convert_unit", path: "count", from: "score-0-5", to: "score-0-10" }], "x@2", "x@1")])).toEqual({ count: 4 });
    expect(run({ a: 1 }, [m([{ op: "rename", path: "a", to: "b" }, { op: "default", path: "a", value: 0 }])])).toEqual({ b: 1, a: 0 });
  });

  it("never changes its input", () => {
    const input = { plays: 3 };
    applyMappings(input, [m([{ op: "rename", path: "plays", to: "count" }])]);
    expect(input).toEqual({ plays: 3 });
    const nested = { when: { day: "d" }, formats: [{ kind: "lp" }] };
    applyMappings(nested, [m([{ op: "move", from: "when.day", to: "date" }, { op: "map_values", path: "formats.*.kind", table: { lp: "vinyl" } }])]);
    expect(nested).toEqual({ when: { day: "d" }, formats: [{ kind: "lp" }] });
  });

  it("refuses data that is not a plain object", () => {
    expect(applyMappings(null, [])).toEqual({ ok: false, reason: "not an object" });
    expect(applyMappings([1], [])).toEqual({ ok: false, reason: "not an object" });
    expect(applyMappings("x", [])).toEqual({ ok: false, reason: "not an object" });
    expect(applyMappings(new Date(0), [])).toEqual({ ok: false, reason: "not an object" });
    expect(applyMappings({ a: 1 }, [])).toEqual({ ok: true, data: { a: 1 } });
  });

  it("refuses an item it cannot copy instead of throwing", () => {
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 5000; i += 1) deep = { a: deep };
    const chain = [m([{ op: "drop", path: "a" }])];
    expect(() => applyMappings(deep, chain)).not.toThrow();
    expect(applyMappings(deep, chain)).toEqual({ ok: false, reason: "item cannot be copied" });
    expect(applyMappings({ a: 1, f: () => 1 }, chain)).toEqual({ ok: false, reason: "item cannot be copied" });
  });

  it("refuses a hand-built mapping it cannot apply instead of throwing", () => {
    const fnDefault = { from: "listens@2", to: "listens@1", ops: [{ op: "default", path: "b", value: () => 1 }] } as unknown as Mapping;
    const noOps = { from: "listens@2", to: "listens@1", ops: null } as unknown as Mapping;
    const input = { a: 1 };
    for (const bad of [fnDefault, noOps]) {
      expect(() => applyMappings(input, [bad])).not.toThrow();
      expect(applyMappings(input, [bad])).toEqual({ ok: false, reason: "mapping cannot be applied" });
    }
    expect(applyMappings(input, null as never)).toEqual({ ok: false, reason: "mapping cannot be applied" });
    expect(input).toEqual({ a: 1 });
  });

  it("treats a path through a missing or non-object parent as a no-op", () => {
    expect(run({ a: 1 }, [m([{ op: "drop", path: "a.b.c" }])])).toEqual({ a: 1 });
    expect(run({ a: [1, 2] }, [m([{ op: "drop", path: "a.length" }])])).toEqual({ a: [1, 2] });
    expect(run({ a: { b: 1 } }, [m([{ op: "drop", path: "a.*.b" }])])).toEqual({ a: { b: 1 } });
    expect(run({}, [m([{ op: "rename", path: "a", to: "b" }])])).toEqual({});
    expect(run({}, [m([{ op: "map_values", path: "constructor_x", table: { a: 1 }, otherwise: "drop" }])])).toEqual({});
  });

  it("skips ops a hand-built mapping smuggles past the parser", () => {
    const bad = { from: "listens@2", to: "listens@1", ops: [
      { op: "default", path: "__proto__.polluted", value: 1 },
      { op: "rename", path: "a", to: "__proto__" },
      { op: "move", from: "a", to: "constructor.prototype.polluted" },
    ] } as Mapping;
    expect(run({ a: { polluted: 3 } }, [bad])).toEqual({ a: { polluted: 3 } });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("hostile keys (Review Focus 1)", () => {
  it("keeps an own __proto__ key as data and never touches Object.prototype", () => {
    const hostile = JSON.parse('{"__proto__": {"polluted": 1}, "a": 1}');
    const r = applyMappings(hostile, [m([{ op: "rename", path: "a", to: "b" }, { op: "default", path: "c", value: { polluted: 2 } }])]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(r.ok).toBe(true);
    const data = run(hostile, [m([{ op: "rename", path: "a", to: "b" }, { op: "default", path: "c", value: { polluted: 2 } }])]);
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
    expect(Object.hasOwn(data, "__proto__")).toBe(true);
    expect(Object.keys(data)).toEqual(["__proto__", "b", "c"]);
    expect((data as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("looks map_values tables up by own key only", () => {
    const table = JSON.parse('{"__proto__":"x","constructor":"y"}');
    const mapping = m([{ op: "map_values", path: "v.*", table }]);
    const op = mapping.ops[0] as { table: Record<string, unknown> };
    expect(Object.hasOwn(op.table, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(op.table)).toBe(Object.prototype);
    expect(run({ v: ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"] }, [mapping]))
      .toEqual({ v: ["y", "toString", "x", "hasOwnProperty", "valueOf"] });
    const dropping = m([{ op: "map_values", path: "k", table: { a: 1 }, otherwise: "drop" }]);
    expect(run({ k: "toString" }, [dropping])).toEqual({});
    expect(run({ k: "constructor" }, [dropping])).toEqual({});
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.toString).toBe(Object.prototype.toString);
    expect(Object.getOwnPropertyNames(Object.prototype)).not.toContain("x");
    expect(typeof ({} as { constructor: unknown }).constructor).toBe("function");
  });
});

describe("parseMapping", () => {
  const p = (ops: unknown[], from: unknown = "listens@2", to: unknown = "listens@1") => parseMapping({ from, to, ops });

  it("accepts a valid mapping and returns it", () => {
    expect(p([{ op: "drop", path: "a" }])).toEqual({ from: "listens@2", to: "listens@1", ops: [{ op: "drop", path: "a" }] });
    expect(p([{ op: "map_values", path: "f.*", table: {}, otherwise: "keep" }])).not.toBeNull();
    expect(p([{ op: "drop", path: Array(MAX_PATH_DEPTH).fill("a").join(".") }])).not.toBeNull();
    expect(p(Array(MAX_MAPPING_OPS).fill({ op: "drop", path: "a" }))).not.toBeNull();
    expect(p([{ op: "default", path: "a", value: "x".repeat(MAX_DEFAULT_VALUE_BYTES - 2) }])).not.toBeNull();
    expect(p([{ op: "default", path: "a", value: null }])).not.toBeNull();
    const table = Object.fromEntries(Array.from({ length: MAX_MAP_TABLE_ENTRIES }, (_, i) => [`k${i}`, i]));
    expect(p([{ op: "map_values", path: "a", table }])).not.toBeNull();
    expect(p([{ op: "drop", path: "_a.b_1.*.c" }], "myapp.plays@3", "listens@1")).not.toBeNull();
  });

  it("refuses everything the rules do not allow", () => {
    const table201 = Object.fromEntries(Array.from({ length: MAX_MAP_TABLE_ENTRIES + 1 }, (_, i) => [`k${i}`, i]));
    const cases: Array<[string, unknown]> = [
      ["op eval", p([{ op: "eval", path: "a" }])],
      ["extra key", p([{ op: "rename", path: "a", to: "b", expr: "1+1" }])],
      ["__proto__", p([{ op: "drop", path: "__proto__.x" }])],
      ["constructor", p([{ op: "drop", path: "constructor" }])],
      ["prototype", p([{ op: "drop", path: "a.prototype" }])],
      ["empty segment", p([{ op: "drop", path: "a..b" }])],
      ["empty path", p([{ op: "drop", path: "" }])],
      ["upper case", p([{ op: "drop", path: "A" }])],
      ["nine segments", p([{ op: "drop", path: Array(MAX_PATH_DEPTH + 1).fill("a").join(".") }])],
      ["segment of 65", p([{ op: "drop", path: "a".repeat(65) }])],
      ["* in move from", p([{ op: "move", from: "a.*.b", to: "c" }])],
      ["* in move to", p([{ op: "move", from: "a", to: "c.*.b" }])],
      ["* last in rename", p([{ op: "rename", path: "a.*", to: "b" }])],
      ["* last in drop", p([{ op: "drop", path: "a.*" }])],
      ["* last in default", p([{ op: "default", path: "a.*", value: 1 }])],
      ["two *", p([{ op: "map_values", path: "a.*.b.*", table: {} }])],
      ["rename.to *", p([{ op: "rename", path: "a", to: "*" }])],
      ["rename.to two segments", p([{ op: "rename", path: "a", to: "b.c" }])],
      ["rename.to __proto__", p([{ op: "rename", path: "a", to: "__proto__" }])],
      ["rename.to constructor", p([{ op: "rename", path: "a", to: "constructor" }])],
      ["rename without to", p([{ op: "rename", path: "a" }])],
      ["score to ms", p([{ op: "convert_unit", path: "a", from: "score-0-5", to: "ms" }])],
      ["unknown unit", p([{ op: "convert_unit", path: "a", from: "s", to: "days" }])],
      ["no ops", p([])],
      ["51 ops", p(Array(MAX_MAPPING_OPS + 1).fill({ op: "drop", path: "a" }))],
      ["table of 201", p([{ op: "map_values", path: "a", table: table201 }])],
      ["table object value", p([{ op: "map_values", path: "a", table: { a: { b: 1 } } }])],
      ["table array", p([{ op: "map_values", path: "a", table: ["x"] }])],
      ["otherwise other", p([{ op: "map_values", path: "a", table: {}, otherwise: "fail" }])],
      ["default 1025 bytes", p([{ op: "default", path: "a", value: "x".repeat(MAX_DEFAULT_VALUE_BYTES - 1) }])],
      ["default 1025 bytes multibyte", p([{ op: "default", path: "a", value: "é".repeat(512) }])],
      ["default without value", p([{ op: "default", path: "a" }])],
      ["default undefined", p([{ op: "default", path: "a", value: undefined }])],
      ["default function", p([{ op: "default", path: "a", value: () => 1 }])],
      ["default bigint", p([{ op: "default", path: "a", value: 1n }])],
      ["from === to", p([{ op: "drop", path: "a" }], "listens@1", "listens@1")],
      ["from without version", p([{ op: "drop", path: "a" }], "listens", "listens@1")],
      ["to invalid", p([{ op: "drop", path: "a" }], "listens@2", 7)],
      ["path not string", p([{ op: "drop", path: 1 }])],
      ["ops not array", parseMapping({ from: "listens@2", to: "listens@1", ops: {} })],
      ["extra top key", parseMapping({ from: "listens@2", to: "listens@1", ops: [{ op: "drop", path: "a" }], x: 1 })],
      ["null", parseMapping(null)],
      ["string", parseMapping("x")],
    ];
    for (const [name, r] of cases) expect(r, name).toBeNull();
  });

  it("stores copies, so changing the raw input later does not change the mapping", () => {
    const table: Record<string, unknown> = { lp: "vinyl" };
    const value = { n: [1] };
    const parsed = p([{ op: "map_values", path: "a", table }, { op: "default", path: "b", value }]);
    table.lp = "changed";
    value.n.push(2);
    expect(parsed?.ops).toEqual([{ op: "map_values", path: "a", table: { lp: "vinyl" } }, { op: "default", path: "b", value: { n: [1] } }]);
  });

  it("stores a default value as plain JSON data", () => {
    const parsed = p([{ op: "default", path: "a", value: { d: new Date(0), n: [1] } }]);
    expect(parsed?.ops[0]).toEqual({ op: "default", path: "a", value: { d: "1970-01-01T00:00:00.000Z", n: [1] } });
  });
});

describe("acceptAppMappings", () => {
  it("keeps only mappings from the app's own kind to a standard kind or another of its own", () => {
    const ok = { from: "myapp.plays@1", to: "listens@1", ops: [{ op: "drop", path: "a" }] };
    const kept = acceptAppMappings("myapp", [
      ok,
      { ...ok, from: "otherapp.plays@1" },
      { ...ok, from: "listens@1", to: "myapp.plays@1" },
      { ...ok, to: "otherapp.x@1" },
      { from: "myapp.plays@1" },
    ]);
    expect(kept).toEqual([ok]);
    expect(acceptAppMappings("myapp", [{ ...ok, from: "myapp.plays@2", to: "myapp.plays@1" }])).toHaveLength(1);
    expect(acceptAppMappings("myapp", [{ ...ok, from: "myapp2.plays@1" }])).toEqual([]);
    expect(acceptAppMappings("Bad App", [ok])).toEqual([]);
    expect(acceptAppMappings("myapp", [])).toEqual([]);
  });
});
