import { encodeCursor } from "./cursor.js";
import { isKindRef, kindRef, parseKindRef, type KindRef } from "./kinds.js";
export type ChangeRow<D> = { id: string; key: string; op: "upsert" | "delete"; changed_at: string; data: D | null };
/**
 * Build one feed page. `kind` labels the page (`<kind>@<version>`); without it
 * the page has no `kind` field. Throws TypeError("invalid kind label") when
 * `kind` is given but is not a valid `kind@n` reference.
 */
export function buildFeedPage<D>(rows: ChangeRow<D>[], limit: number, prev = "", kind?: KindRef) {
  if (kind !== undefined && parseKindRef(kind) === null) throw new TypeError("invalid kind label");
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => ({ key: r.key, op: r.op, updated_at: r.changed_at, data: r.op === "delete" ? null : r.data })),
    next: last ? encodeCursor({ t: last.changed_at, id: last.id }) : prev,
    more: rows.length > limit,
    ...(kind === undefined ? {} : { kind }),
  };
}
/**
 * The kind and version a feed page carries. A page with no label is version 1
 * of the requested capability. A valid label is returned as given, even when
 * it names another kind. Anything else is null. Throws TypeError when there is
 * no label and `requested` is not a kind name.
 */
export function pageKind(page: { kind?: unknown }, requested: string): KindRef | null {
  if (page.kind === undefined) return kindRef(requested, 1);
  return isKindRef(page.kind) ? page.kind : null;
}
