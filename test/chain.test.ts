import { describe, expect, it } from "vitest";
import { MAX_MAPPING_CHAIN, findChain, offerableKinds, parseMapping, type Mapping } from "../src/index.js";

const mk = (from: string, to: string): Mapping => parseMapping({ from, to, ops: [{ op: "drop", path: "x" }] })!;
const A = mk("listens@3", "listens@2");
const B = mk("listens@2", "listens@1");
const D = mk("listens@1", "listens@2");
const ms = [A, B, D];

describe("findChain", () => {
  it("is MAX_MAPPING_CHAIN = 8 steps at most", () => {
    expect(MAX_MAPPING_CHAIN).toBe(8);
  });

  it("finds the shortest chain and terminates on cycles", () => {
    expect(findChain(ms, "listens@1", "listens@1")).toEqual([]);
    expect(findChain(ms, "listens@3", "listens@1")).toEqual([A, B]);
    expect(findChain(ms, "listens@1", "listens@3")).toBeNull(); // terminates despite the B/D cycle
    expect(findChain(ms, "ratings@1", "listens@1")).toBeNull();
    const E = mk("listens@3", "listens@1");
    expect(findChain([A, B, E], "listens@3", "listens@1")).toEqual([E]);
  });

  it("stops at MAX_MAPPING_CHAIN steps", () => {
    const line = Array.from({ length: 9 }, (_, i) => mk(`x@${i + 1}`, `x@${i + 2}`));
    expect(findChain(line, "x@1", "x@9")).toHaveLength(8);
    expect(findChain(line, "x@1", "x@10")).toBeNull();
  });

  it("breaks ties by list order", () => {
    const P = mk("a@1", "b@1");
    const Q = mk("a@1", "c@1");
    const P2 = mk("b@1", "d@1");
    const Q2 = mk("c@1", "d@1");
    expect(findChain([P, Q, P2, Q2], "a@1", "d@1")).toEqual([P, P2]);
    expect(findChain([Q, P, Q2, P2], "a@1", "d@1")).toEqual([Q, Q2]);
    const first = mk("a@1", "b@1");
    const second = mk("a@1", "b@1");
    expect(findChain([first, second], "a@1", "b@1")![0]).toBe(first);
    // The first chain found breadth-first wins: earliest first step, then earliest next step.
    // Here the other chain holds the earliest mapping in the list (b->d), yet it loses.
    const bd = mk("b@1", "d@1");
    const ac = mk("a@1", "c@1");
    const cd = mk("c@1", "d@1");
    const ab = mk("a@1", "b@1");
    expect(findChain([bd, ac, cd, ab], "a@1", "d@1")).toEqual([ac, cd]);
  });

  it("returns a new array the caller may change", () => {
    const chain = findChain(ms, "listens@3", "listens@1")!;
    chain.pop();
    expect(findChain(ms, "listens@3", "listens@1")).toEqual([A, B]);
    expect(ms).toEqual([A, B, D]);
  });
});

describe("offerableKinds", () => {
  it("offers each want with a chain, in wants order, and leaves out the rest", () => {
    expect(offerableKinds(["listens@3", "ratings@1"], ["listens@1", "ratings@1", "collection@1"], ms)).toEqual([
      { want: "listens@1", from: "listens@3", chain: [A, B] },
      { want: "ratings@1", from: "ratings@1", chain: [] },
    ]);
    expect(offerableKinds(["listens@3"], ["listens@1"], [])).toEqual([]);
  });

  it("prefers an exact match, then the shortest chain, then provides order", () => {
    expect(offerableKinds(["listens@3", "listens@1"], ["listens@1"], ms))
      .toEqual([{ want: "listens@1", from: "listens@1", chain: [] }]);
    expect(offerableKinds(["listens@3", "listens@2"], ["listens@1"], ms))
      .toEqual([{ want: "listens@1", from: "listens@2", chain: [B] }]);
    const C = mk("listens@4", "listens@1");
    const E = mk("listens@3", "listens@1");
    expect(offerableKinds(["listens@4", "listens@3"], ["listens@1"], [C, E]))
      .toEqual([{ want: "listens@1", from: "listens@4", chain: [C] }]);
    expect(offerableKinds(["listens@3", "listens@4"], ["listens@1"], [C, E]))
      .toEqual([{ want: "listens@1", from: "listens@3", chain: [E] }]);
  });
});
