import type { KindRef } from "./kinds.js";
import { MAX_MAPPING_CHAIN } from "./limits.js";
import type { Mapping } from "./mapping.js";

/**
 * Chains of mappings: how a receiver gets from the kind version a provider
 * sends to the one it reads. The receiver converts; a pair with no chain is
 * not offered.
 */

/**
 * The shortest chain of mappings from `from` to `to`, or null when there is
 * none within MAX_MAPPING_CHAIN steps. `[]` when `from === to`. Breadth-first:
 * each kind is visited once, so cycles end, and edges are tried in list order.
 * Of two chains of the same length, the first one found breadth-first wins:
 * the one whose first step comes earlier in `mappings`, then, if the first
 * steps are the same, whose second step comes earlier, and so on.
 */
export const findChain = (mappings: readonly Mapping[], from: KindRef, to: KindRef): Mapping[] | null => {
  if (from === to) return [];
  const reachedBy = new Map<KindRef, { prev: KindRef; mapping: Mapping } | null>([[from, null]]);
  let frontier: KindRef[] = [from];
  for (let depth = 0; depth < MAX_MAPPING_CHAIN && frontier.length > 0; depth += 1) {
    const next: KindRef[] = [];
    for (const node of frontier) {
      for (const mapping of mappings) {
        if (mapping.from !== node || reachedBy.has(mapping.to)) continue;
        reachedBy.set(mapping.to, { prev: node, mapping });
        if (mapping.to === to) {
          const chain: Mapping[] = [];
          for (let step = reachedBy.get(to); step; step = reachedBy.get(step.prev)) chain.unshift(step.mapping);
          return chain;
        }
        next.push(mapping.to);
      }
    }
    frontier = next;
  }
  return null;
};

/** A wanted kind version, the provided one it is read from, and the chain between them. */
export type Offer = { want: KindRef; from: KindRef; chain: Mapping[] };

/**
 * What a receiver can be offered, in `wants` order. For each want, the
 * provided kind with the shortest chain: an exact match first, ties in
 * `provides` order. A want with no chain from any provided kind is left out:
 * that pair is not offered.
 */
export const offerableKinds = (
  provides: readonly KindRef[],
  wants: readonly KindRef[],
  mappings: readonly Mapping[],
): Offer[] => {
  const offers: Offer[] = [];
  for (const want of wants) {
    let best: Offer | null = null;
    for (const from of provides) {
      const chain = findChain(mappings, from, want);
      if (chain && (!best || chain.length < best.chain.length)) best = { want, from, chain };
    }
    if (best) offers.push(best);
  }
  return offers;
};
