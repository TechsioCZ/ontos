import { Array as EffectArray, Effect } from 'effect';

// A full request names hundreds of records inside one HTTP request; eight reads at once keeps it short without
// flooding the gateway and the owner.
const ownerReadConcurrency = 8;

/**
 * Reads one owner fact per record. The answers keep the record order, and a failed request reports the earliest
 * failing record, as reading one at a time does; nothing past that record's group is read.
 */
export const forEachOwnerRead = <Item, Value, Failure, Requirements>(
  items: Iterable<Item>,
  read: (item: Item) => Effect.Effect<Value, Failure, Requirements>,
): Effect.Effect<Value[], Failure, Requirements> =>
  Effect.forEach(
    EffectArray.chunksOf(items, ownerReadConcurrency),
    (group) =>
      Effect.forEach(group, (item) => Effect.result(read(item)), { concurrency: ownerReadConcurrency }).pipe(
        Effect.flatMap((results) => Effect.forEach(results, Effect.fromResult, { concurrency: 1 })),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((groups) => groups.flat()));
