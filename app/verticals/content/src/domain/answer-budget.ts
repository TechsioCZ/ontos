/**
 * The leading entries whose stored text fits the budget, each shared part counted once. The first entry is always
 * held, so a traversal moves on whatever its size. `partsOf` names what an entry is read from, with its stored bytes.
 */
export const takeWithinBudget = <Entry>(
  entries: readonly Entry[],
  partsOf: (entry: Entry) => readonly (readonly [string, number])[],
  budget: number,
): readonly Entry[] => {
  const counted = new Set<string>();
  const taken: Entry[] = [];
  let total = 0;
  for (const entry of entries) {
    for (const [part, bytes] of partsOf(entry)) {
      if (!counted.has(part)) {
        counted.add(part);
        total += bytes;
      }
    }
    if (taken.length > 0 && total > budget) {
      break;
    }
    taken.push(entry);
  }
  return taken;
};
