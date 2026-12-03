import { z } from "zod/v4";
import { isAppId, isKindRef, kindOwner, parseKindRef, type KindRef } from "./kinds.js";
import { MAX_DEFAULT_VALUE_BYTES, MAX_MAPPING_OPS, MAX_MAP_TABLE_ENTRIES, MAX_PATH_DEPTH } from "./limits.js";

/**
 * Mappings: written rules that turn data of one kind version into another.
 *
 * A mapping is data only. It is a list of ops from the fixed MAPPING_OPS list,
 * with no expressions or scripts, nothing that loops and nothing that reaches
 * the network. The one repetition is a `*` path segment, which visits each
 * element of an array in the data; the data's size bounds it, not the mapping.
 *
 * A path is 1 to MAX_PATH_DEPTH dot-separated segments. A segment is a field
 * name (`[a-z_][a-z0-9_]{0,63}`, never `__proto__`, `constructor` or
 * `prototype`) or `*`. A name segment reads only an own field of a plain
 * object, and `*` reads only an array.
 */

/** The ops a mapping may use. Nothing else is accepted. */
export const MAPPING_OPS = ["rename", "move", "drop", "default", "map_values", "convert_unit"] as const;

/** The units `convert_unit` knows, in groups. A conversion stays inside one group. */
export const UNITS = {
  score: ["score-0-1", "score-0-5", "score-0-10", "score-0-100"],
  duration: ["ms", "s", "min", "h"],
} as const;
export type Unit = (typeof UNITS)[keyof typeof UNITS][number];

export type JsonScalar = string | number | boolean | null;

export type MappingOp =
  | { op: "rename"; path: string; to: string }
  | { op: "move"; from: string; to: string }
  | { op: "drop"; path: string }
  | { op: "default"; path: string; value: unknown /* JSON */ }
  | { op: "map_values"; path: string; table: Record<string, JsonScalar>; otherwise?: "keep" | "drop" }
  | { op: "convert_unit"; path: string; from: Unit; to: Unit };

export type Mapping = { from: KindRef; to: KindRef; ops: MappingOp[] };

export type ApplyResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; reason: "not an object" | "item cannot be copied" | "mapping cannot be applied" };

const SEGMENT_RE = /^[a-z_][a-z0-9_]{0,63}$/;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PATH_LENGTH = MAX_PATH_DEPTH * 65 - 1;

/** A field-name segment: never `*`, never a prototype name. */
const isNameSegment = (s: unknown): s is string => typeof s === "string" && SEGMENT_RE.test(s) && !FORBIDDEN.has(s);

/**
 * Split and check a path. `wildcard` says where `*` may appear: "none"
 * (never), "inner" (not as the last segment) or "any". `*` appears at most
 * once. Returns null for anything else.
 */
const parsePath = (path: unknown, wildcard: "none" | "inner" | "any"): string[] | null => {
  if (typeof path !== "string" || path.length > MAX_PATH_LENGTH) return null;
  const segs = path.split(".");
  if (segs.length > MAX_PATH_DEPTH) return null;
  let stars = 0;
  for (const [i, s] of segs.entries()) {
    if (s === "*") {
      stars += 1;
      if (wildcard === "none" || stars > 1 || (wildcard === "inner" && i === segs.length - 1)) return null;
    } else if (!isNameSegment(s)) return null;
  }
  return segs;
};

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const isScalar = (v: unknown): v is JsonScalar =>
  v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

const UNIT_GROUP = new Map<string, keyof typeof UNITS>(
  Object.entries(UNITS).flatMap(([group, units]) => units.map((u) => [u, group as keyof typeof UNITS] as const)),
);
/** Score units by their maximum; duration units in milliseconds. */
const UNIT_SIZE: Record<Unit, number> = {
  "score-0-1": 1, "score-0-5": 5, "score-0-10": 10, "score-0-100": 100,
  ms: 1, s: 1000, min: 60_000, h: 3_600_000,
};

const path = (wildcard: "none" | "inner" | "any") =>
  z.string().refine((p) => parsePath(p, wildcard) !== null, "invalid path");
const unit = z.enum([...UNITS.score, ...UNITS.duration]);

/** A `map_values` table: a plain object of at most MAX_MAP_TABLE_ENTRIES scalars. Stored as a copy, so later changes to the raw input do not reach it. */
const MapTableSchema = z
  .custom<Record<string, JsonScalar>>(
    (t) => isPlainObject(t) && Object.keys(t).length <= MAX_MAP_TABLE_ENTRIES && Object.values(t).every(isScalar),
    "invalid table",
  )
  .transform((t) => Object.fromEntries(Object.entries(t)) as Record<string, JsonScalar>);

/** A `default` value: present and JSON of at most MAX_DEFAULT_VALUE_BYTES UTF-8 bytes. Stored as its JSON round trip. */
const DefaultValueSchema = z.unknown().transform((v, ctx) => {
  let json: string | undefined;
  try {
    json = JSON.stringify(v);
  } catch {
    json = undefined;
  }
  if (typeof json !== "string" || new TextEncoder().encode(json).length > MAX_DEFAULT_VALUE_BYTES) {
    ctx.addIssue({ code: "custom", message: "invalid default value" });
    return z.NEVER;
  }
  return JSON.parse(json) as unknown;
});

const MappingOpSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("rename"), path: path("inner"), to: z.string().refine(isNameSegment, "invalid name") }),
  z.strictObject({ op: z.literal("move"), from: path("none"), to: path("none") }),
  z.strictObject({ op: z.literal("drop"), path: path("inner") }),
  z.strictObject({ op: z.literal("default"), path: path("inner"), value: DefaultValueSchema }),
  z.strictObject({
    op: z.literal("map_values"), path: path("any"), table: MapTableSchema, otherwise: z.enum(["keep", "drop"]).optional(),
  }),
  z.strictObject({ op: z.literal("convert_unit"), path: path("any"), from: unit, to: unit })
    .refine((o) => UNIT_GROUP.get(o.from) === UNIT_GROUP.get(o.to), "units from different groups"),
]);

const kindRefSchema = z.string().refine(isKindRef, "invalid kind reference");

/** A mapping from one kind version to another. Use `parseMapping` to read one. */
export const MappingSchema = z
  .strictObject({ from: kindRefSchema, to: kindRefSchema, ops: z.array(MappingOpSchema).min(1).max(MAX_MAPPING_OPS) })
  .refine((m) => m.from !== m.to, "from and to are the same");

/** Read a mapping, or null when it breaks any rule. */
export const parseMapping = (raw: unknown): Mapping | null => {
  const r = MappingSchema.safeParse(raw);
  return r.success ? (r.data as Mapping) : null;
};

/**
 * Keep the mappings an app may publish for itself: `from` is one of the app's
 * own kinds, and `to` is a standard kind or another of the app's own kinds.
 * Anything else, or anything `parseMapping` refuses, is dropped.
 */
export const acceptAppMappings = (appId: string, raw: readonly unknown[]): Mapping[] => {
  if (!isAppId(appId)) return [];
  const kept: Mapping[] = [];
  for (const r of raw) {
    const mapping = parseMapping(r);
    if (!mapping) continue;
    const from = parseKindRef(mapping.from)!.kind;
    const toOwner = kindOwner(parseKindRef(mapping.to)!.kind);
    if (kindOwner(from) === appId && (toOwner === null || toOwner === appId)) kept.push(mapping);
  }
  return kept;
};

type Visit = (holder: Record<string, unknown>, key: string, element: boolean) => void;

/**
 * Call `visit` for each place the path names. A name segment steps into an own
 * field of a plain object; `*` steps into each element of an array. Anything
 * else on the way ends that branch quietly.
 */
const forEachSlot = (node: unknown, segs: readonly string[], i: number, visit: Visit): void => {
  const seg = segs[i]!;
  const last = i === segs.length - 1;
  if (seg === "*") {
    if (!Array.isArray(node)) return;
    for (let j = 0; j < node.length; j += 1) {
      if (last) visit(node as unknown as Record<string, unknown>, String(j), true);
      else forEachSlot(node[j], segs, i + 1, visit);
    }
    return;
  }
  if (!isPlainObject(node)) return;
  if (last) visit(node, seg, false);
  else if (Object.hasOwn(node, seg)) forEachSlot(node[seg], segs, i + 1, visit);
};

/** The plain object that holds a `*`-free path's last segment, or null. */
const parentOf = (root: Record<string, unknown>, segs: readonly string[]): Record<string, unknown> | null => {
  let node = root;
  for (const seg of segs.slice(0, -1)) {
    const next = Object.hasOwn(node, seg) ? node[seg] : undefined;
    if (!isPlainObject(next)) return null;
    node = next;
  }
  return node;
};

/**
 * Whether a value can be set at `segs`: every existing parent is a plain
 * object (missing ones would be created). `removed` is a slot treated as
 * already gone.
 */
const canPlace = (root: Record<string, unknown>, segs: readonly string[], removed: [object, string]): boolean => {
  let node = root;
  for (const seg of segs.slice(0, -1)) {
    if ((node === removed[0] && seg === removed[1]) || !Object.hasOwn(node, seg)) return true;
    const next = node[seg];
    if (!isPlainObject(next)) return false;
    node = next;
  }
  return true;
};

const placeParent = (root: Record<string, unknown>, segs: readonly string[]): Record<string, unknown> => {
  let node = root;
  for (const seg of segs.slice(0, -1)) {
    if (!Object.hasOwn(node, seg)) node[seg] = {};
    node = node[seg] as Record<string, unknown>;
  }
  return node;
};

const convert = (x: number, from: Unit, to: Unit): number => {
  const y = UNIT_GROUP.get(from) === "score" ? (x * UNIT_SIZE[to]) / UNIT_SIZE[from] : (x * UNIT_SIZE[from]) / UNIT_SIZE[to];
  const r = Math.round(y * 1e6) / 1e6;
  return Number.isFinite(r) ? r : Number.isFinite(y) ? y : x;
};

/** Apply one op in place. An op that fails its own rules is skipped, so a hand-built mapping cannot reach the prototype. */
const applyOp = (data: Record<string, unknown>, op: MappingOp): void => {
  switch (op.op) {
    case "rename": {
      const segs = parsePath(op.path, "inner");
      if (!segs || !isNameSegment(op.to)) return;
      forEachSlot(data, segs, 0, (h, k) => {
        if (k === op.to || !Object.hasOwn(h, k)) return;
        const v = h[k];
        delete h[k];
        h[op.to] = v;
      });
      return;
    }
    case "move": {
      const from = parsePath(op.from, "none");
      const to = parsePath(op.to, "none");
      if (!from || !to) return;
      const holder = parentOf(data, from);
      const key = from[from.length - 1]!;
      if (!holder || !Object.hasOwn(holder, key) || !canPlace(data, to, [holder, key])) return;
      const v = holder[key];
      delete holder[key];
      placeParent(data, to)[to[to.length - 1]!] = v;
      return;
    }
    case "drop": {
      const segs = parsePath(op.path, "inner");
      if (segs) forEachSlot(data, segs, 0, (h, k) => { delete h[k]; });
      return;
    }
    case "default": {
      const segs = parsePath(op.path, "inner");
      if (!segs || op.value === undefined) return;
      forEachSlot(data, segs, 0, (h, k) => {
        if (!Object.hasOwn(h, k)) h[k] = structuredClone(op.value);
      });
      return;
    }
    case "map_values": {
      const segs = parsePath(op.path, "any");
      if (!segs) return;
      forEachSlot(data, segs, 0, (h, k, element) => {
        if (!Object.hasOwn(h, k)) return;
        const v = h[k];
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") return;
        const key = String(v);
        if (Object.hasOwn(op.table, key)) h[k] = op.table[key];
        else if (op.otherwise === "drop" && !element) delete h[k];
      });
      return;
    }
    case "convert_unit": {
      const segs = parsePath(op.path, "any");
      if (!segs || !UNIT_GROUP.has(op.from) || UNIT_GROUP.get(op.from) !== UNIT_GROUP.get(op.to)) return;
      forEachSlot(data, segs, 0, (h, k) => {
        const v = Object.hasOwn(h, k) ? h[k] : undefined;
        if (typeof v === "number" && Number.isFinite(v)) h[k] = convert(v, op.from, op.to);
      });
      return;
    }
    default:
      return;
  }
};

/**
 * Run a chain of mappings over one item's data. Works on a copy: the input is
 * never changed. Mappings run in chain order and ops in list order. A path
 * that does not reach anything is a no-op, never an error. Data that is not a
 * plain object, or that cannot be copied (nested too deep, or holding a
 * function), gives `{ ok: false }` with a fixed reason, and so does a
 * hand-built mapping that cannot be applied; it never throws.
 */
export const applyMappings = (data: unknown, chain: readonly Mapping[]): ApplyResult => {
  if (!isPlainObject(data)) return { ok: false, reason: "not an object" };
  let out: Record<string, unknown>;
  try {
    out = structuredClone(data);
  } catch {
    // Too deep to copy (RangeError) or not copyable (DataCloneError): refuse the item, never throw.
    return { ok: false, reason: "item cannot be copied" };
  }
  try {
    for (const mapping of chain) for (const op of mapping.ops) applyOp(out, op);
  } catch {
    // Only a hand-built mapping gets here (a `default` value that cannot be copied, `ops` that is
    // not a list): parsed mappings cannot. Refuse the item, never throw.
    return { ok: false, reason: "mapping cannot be applied" };
  }
  return { ok: true, data: out };
};
