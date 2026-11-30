import { Option, Schema } from 'effect';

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

const encodedJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown));
const utf8 = new TextEncoder();

/** The bytes a value takes in an answer; one that has no JSON form never fits. */
export const answeredBytes = <Value>(value: Value): number =>
  Option.match(encodedJson(value), {
    onNone: () => Number.POSITIVE_INFINITY,
    onSome: (json) => utf8.encode(json).length,
  });

/**
 * The leading entries whose answer fits the budget. Each is charged everything it states, also what an earlier entry
 * states too: the budget over stored text bounds what is loaded, this one what is sent. The first entry is always held.
 */
export const takeAnsweredWithinBudget = <Entry>(entries: readonly Entry[], budget: number): readonly Entry[] =>
  takeWithinBudget(
    entries.map((entry, index) => ({ entry, index })),
    ({ entry, index }) => [[`${index}`, answeredBytes(entry)]],
    budget,
  ).map(({ entry }) => entry);
