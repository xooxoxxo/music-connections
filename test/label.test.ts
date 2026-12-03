import { describe, it, expect } from "vitest";
import { buildFeedPage, pageKind, FeedPageSchema, CAPABILITY_DATA, MAX_KIND_REF_LENGTH } from "../src/index.js";

const row = (n: number) => ({ id: `id${n}`, key: `k${n}`, op: "upsert" as const, changed_at: `2026-10-15T10:00:0${n}.000Z`, data: { n } });

describe("buildFeedPage kind label", () => {
  it("carries the label only when given", () => {
    expect(buildFeedPage([row(1)], 10, "", "listens@2").kind).toBe("listens@2");
    expect(buildFeedPage([row(1)], 10)).not.toHaveProperty("kind");
  });
  it("throws TypeError on a label that is not kind@n", () => {
    for (const bad of ["not a label", "", "listens", "listens@01", 7, null])
      expect(() => buildFeedPage([row(1)], 10, "", bad as never), String(bad)).toThrow(new TypeError("invalid kind label"));
  });
});

describe("pageKind", () => {
  it("reads no label as version 1 of the requested capability", () => {
    expect(pageKind({}, "listens")).toBe("listens@1");
  });
  it("returns a valid label as given, even for another kind", () => {
    expect(pageKind({ kind: "listens@2" }, "listens")).toBe("listens@2");
    expect(pageKind({ kind: "myapp.plays@1" }, "listens")).toBe("myapp.plays@1");
  });
  it("returns null for anything else", () => {
    expect(pageKind({ kind: "garbage" }, "listens")).toBeNull();
    expect(pageKind({ kind: 7 }, "listens")).toBeNull();
    expect(pageKind({ kind: null }, "listens")).toBeNull();
    expect(pageKind({ kind: "listens@01" }, "listens")).toBeNull();
    expect(pageKind({ kind: `a@1${"0".repeat(MAX_KIND_REF_LENGTH)}` }, "listens")).toBeNull();
  });
});

describe("FeedPageSchema kind field", () => {
  it("keeps the label", () => {
    expect(FeedPageSchema(CAPABILITY_DATA.ratings).parse({ items: [], next: "", more: false, kind: "ratings@1" }).kind).toBe("ratings@1");
  });
  it("keeps an old-format string label for pageKind to judge", () => {
    expect(FeedPageSchema(CAPABILITY_DATA.ratings).parse({ items: [], next: "", more: false, kind: "garbage" }).kind).toBe("garbage");
  });
  it("leaves kind out when the page has none", () => {
    expect(FeedPageSchema(CAPABILITY_DATA.ratings).parse({ items: [], next: "", more: false })).not.toHaveProperty("kind");
  });
});
