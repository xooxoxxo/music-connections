import { describe, expect, it } from "vitest";
import {
  CAPABILITIES, MAX_KIND_REF_LENGTH, MAX_KIND_VERSION, isAppId, isAppKind, isKindName, isKindRef, kindOwner, kindRef, parseKindRef,
} from "../src/index.js";

describe("parseKindRef", () => {
  it("reads a standard and an app kind reference", () => {
    expect(parseKindRef("listens@2")).toEqual({ kind: "listens", version: 2 });
    expect(parseKindRef("discogs-bridge.wantlist@1")).toEqual({ kind: "discogs-bridge.wantlist", version: 1 });
    expect(parseKindRef(`listens@${MAX_KIND_VERSION}`)).toEqual({ kind: "listens", version: MAX_KIND_VERSION });
  });

  it("refuses anything that is not exactly kind@n", () => {
    for (const bad of ["listens", "listens@0", "listens@01", "listens@10000", "listens@1.5", "listens@-1",
      "Listens@1", "lis tens@1", "a.b.c@1", ".x@1", "x.@1", "__proto__@1", `${"x".repeat(65)}@1`, 7, null])
      expect(parseKindRef(bad), String(bad)).toBeNull();
    for (const bad of [undefined, {}, ["listens@1"], "", "@1", "listens@", "listens@1@1", "listens@1\n", " listens@1", "listens@ 1"])
      expect(parseKindRef(bad), JSON.stringify(bad)).toBeNull();
  });

  it("accepts the longest app kind and refuses anything over MAX_KIND_REF_LENGTH unread", () => {
    const longest = `${"a".repeat(64)}.${"b".repeat(64)}@${MAX_KIND_VERSION}`;
    expect(longest.length).toBeLessThanOrEqual(MAX_KIND_REF_LENGTH);
    expect(parseKindRef(longest)).not.toBeNull();
    expect(parseKindRef(`listens@1${" ".repeat(MAX_KIND_REF_LENGTH)}`)).toBeNull();
  });
});

describe("kindRef and isKindRef", () => {
  it("writes kind@n and round-trips through parseKindRef", () => {
    expect(kindRef("listens", 1)).toBe("listens@1");
    expect(kindRef("discogs-bridge.wantlist", 12)).toBe("discogs-bridge.wantlist@12");
    expect(parseKindRef(kindRef("ratings", 9999))).toEqual({ kind: "ratings", version: 9999 });
  });

  it("throws TypeError on a bad name or version", () => {
    expect(() => kindRef("listens", 0)).toThrow(TypeError);
    expect(() => kindRef("a.b.c", 1)).toThrow(TypeError);
    for (const v of [-1, 1.5, 10000, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => kindRef("listens", v), String(v)).toThrow(TypeError);
    for (const k of ["", "Listens", "x.", ".x", "__proto__"]) expect(() => kindRef(k, 1), k).toThrow(TypeError);
    for (const k of [null, undefined, 7, ["listens"]]) expect(() => kindRef(k as never, 1), String(k)).toThrow(new TypeError("invalid kind name"));
  });

  it("isKindRef agrees with parseKindRef", () => {
    expect(isKindRef("listens@1")).toBe(true);
    expect(isKindRef("discogs-bridge.wantlist@3")).toBe(true);
    for (const bad of ["listens", "listens@01", 7, null, undefined]) expect(isKindRef(bad), String(bad)).toBe(false);
  });
});

describe("kind names", () => {
  it("refuses values that are not strings, never coercing them", () => {
    for (const bad of [null, undefined, 7, {}, ["listens"], { toString: () => "listens" }]) {
      expect(isAppId(bad), String(bad)).toBe(false);
      expect(isKindName(bad), String(bad)).toBe(false);
      expect(isAppKind(bad), String(bad)).toBe(false);
      expect(kindOwner(bad), String(bad)).toBeNull();
    }
  });

  it("app kinds have an owner, standard kinds do not", () => {
    expect(isAppKind("discogs-bridge.wantlist")).toBe(true);
    expect(isAppKind("listens")).toBe(false);
    expect(isAppKind("a.b.c")).toBe(false);
    expect(kindOwner("discogs-bridge.wantlist")).toBe("discogs-bridge");
    expect(kindOwner("listens")).toBeNull();
    expect(kindOwner("a.b.c")).toBeNull();
    expect(kindOwner("Bad.name")).toBeNull();
  });

  it("an app id is one name part", () => {
    expect(isAppId("discogs-bridge")).toBe(true);
    expect(isAppId("Discogs")).toBe(false);
    expect(isAppId("discogs.bridge")).toBe(false);
    expect(isAppId("1app")).toBe(false);
    expect(isAppId("x".repeat(64))).toBe(true);
    expect(isAppId("x".repeat(65))).toBe(false);
  });

  it("every capability is a standard kind name", () => {
    for (const c of CAPABILITIES) expect(isKindName(c)).toBe(true);
    for (const c of CAPABILITIES) expect(isAppKind(c)).toBe(false);
    expect(isKindName("discogs-bridge.wantlist")).toBe(true);
    for (const bad of ["", "a.b.c", "x.", ".x", "Listens", "__proto__", "constructor "]) expect(isKindName(bad), bad).toBe(false);
  });
});
