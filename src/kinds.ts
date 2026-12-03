import { MAX_KIND_REF_LENGTH, MAX_KIND_VERSION } from "./limits.js";

/**
 * Kind names and `kind@n` references.
 *
 * A kind is a named data shape. A standard kind is one name part (`listens`);
 * an app kind is `<app-id>.<name>` (`discogs-bridge.wantlist`), two name parts
 * and exactly one dot. A version is an integer from 1 to MAX_KIND_VERSION with
 * no leading zero, so two references are the same exactly when their strings
 * are equal.
 */

/** A valid `kind@n` reference. Make one with `kindRef`, check one with `isKindRef`. */
export type KindRef = string;

const PART = "[a-z][a-z0-9-]{0,63}";
const NAME = `${PART}(?:\\.${PART})?`;
const PART_RE = new RegExp(`^${PART}$`);
const NAME_RE = new RegExp(`^${NAME}$`);
const REF_RE = new RegExp(`^(${NAME})@([1-9][0-9]{0,3})$`);

/** One name part: a valid app id (and a valid standard kind name). False for anything that is not a string. */
export const isAppId = (s: unknown): boolean => typeof s === "string" && PART_RE.test(s);

/** A standard kind name or an app kind name. False for anything that is not a string. */
export const isKindName = (s: unknown): boolean => typeof s === "string" && NAME_RE.test(s);

/** An app kind name: `<app-id>.<name>`. */
export const isAppKind = (name: unknown): boolean => isKindName(name) && (name as string).includes(".");

/** The app id that owns an app kind, or null for a standard kind (or a name that is not a kind). */
export const kindOwner = (name: unknown): string | null => {
  if (!isAppKind(name)) return null;
  const s = name as string;
  return s.slice(0, s.indexOf("."));
};

const isKindVersion = (n: number): boolean => Number.isInteger(n) && n >= 1 && n <= MAX_KIND_VERSION;

/** Write `kind@version`. Throws TypeError on a bad kind name (a non-string included) or version. */
export const kindRef = (kind: string, version: number): KindRef => {
  if (!isKindName(kind)) throw new TypeError("invalid kind name");
  if (!isKindVersion(version)) throw new TypeError("invalid kind version");
  return `${kind}@${version}`;
};

/** Read a `kind@n` reference, or null for anything else. */
export const parseKindRef = (s: unknown): { kind: string; version: number } | null => {
  if (typeof s !== "string" || s.length > MAX_KIND_REF_LENGTH) return null;
  const m = REF_RE.exec(s);
  return m ? { kind: m[1]!, version: Number(m[2]) } : null;
};

/** True for a valid `kind@n` reference. */
export const isKindRef = (s: unknown): s is KindRef => parseKindRef(s) !== null;
