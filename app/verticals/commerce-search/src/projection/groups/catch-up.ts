import { PUBLIC_CATEGORY_DOCUMENT_KEY_LIMIT } from '@app/catalog-selection-contracts/public-category-documents';
import { PUBLISHED_SEARCH_KEY_LIMIT } from '@app/content-contracts/published-search-documents';
import type {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStoreService,
  CoreSearchProjectionUnavailable,
  CoreSearchProjectionUnit,
  CoreSearchStructuredBinding,
  OutboxWorkerHandlerContext,
} from '@app/core-runtime';
import { CoreSearchCoveredChangeSchema } from '@app/core-runtime/search/catch-up/contracts';
import type { CoreSearchCatchUpStoreService } from '@app/core-runtime/search/catch-up/contracts';
import { Array as EffectArray, Clock, DateTime, Duration, Effect, Option, Order, Schema } from 'effect';

import { groupNextVersion, groupRowOutcome, logSkipped } from './build.ts';
import type { GroupLease, GroupOwnerRow } from './build.ts';
import { groupUnavailable, isCategoryGroup } from './units.ts';
import type { GroupChangeCoverage, GroupUnitRow } from './units.ts';

/*
 * Catch-up of the serving group units, in the runner's catch-up slot after the Product lanes (D26 design section 4).
 * Once per seller turn: one change read per owner from the oldest position any unit covers, one keyed document read
 * per language for the changed keys, then one Core covered change per unit (upsert what the owner returns, delete
 * what it no longer returns). Every unit then covers the answer's position and instant, also when nothing in it
 * changed. Each covered change writes at the unit's next own version (`groupNextVersion`) under the fence Core holds
 * now, with a change key unique to that fence, so an effective edge with no new owner position and the first change
 * after a rebuild are keyed changes, not rebuilds; the runner lease orders all writes of a unit. More keys than
 * one covered change holds, a history the owner cannot follow, a new Catalog incarnation or a change Core refuses all
 * mean a rebuild of the unit: the unit keeps serving its generation until the rebuild activates, inside the
 * storefront's 5-minute staleness bound.
 */

type Unavailable = InstanceType<typeof CoreSearchProjectionUnavailable>;
type Units = readonly [GroupUnitRow, ...GroupUnitRow[]];

/** How long a unit may stay behind its owner before the storefront answer fails closed: the Products' bound. */
export const GROUP_CATCH_UP_BOUND = Duration.minutes(5);

/** The Core catch-up store of one group unit, bound to that unit's registration. */
export interface GroupCatchUpStore {
  readonly binding: CoreSearchStructuredBinding;
  readonly catchUp: Pick<CoreSearchCatchUpStoreService, 'applyCoveredChange'>;
  readonly projection: Pick<CoreSearchProjectionStoreService, 'readGenerationForWorker'>;
  readonly unit: CoreSearchProjectionUnit;
}

export interface GroupCatchUpPorts {
  readonly context: OutboxWorkerHandlerContext;
  readonly leased: GroupLease;
  readonly storeFor: (row: GroupUnitRow) => Effect.Effect<GroupCatchUpStore, Unavailable>;
}

/** The owner answer one catch-up applies to the units it names. */
interface OwnerChange {
  readonly coveredAtMs: number;
  /** Changed owner keys per language tag; Catalog's keys hold for every language. */
  readonly keysOf: (languageTag: string) => readonly string[];
  readonly nextEdgeMs: Option.Option<number>;
  readonly position: string;
}

type KeyedRead = (languageTag: string, keys: readonly string[]) => Effect.Effect<readonly GroupOwnerRow[], Unavailable>;

/**
 * Whether a unit still answers at `nowMs`: its oldest unapplied owner change (Catalog impact or Content change, from
 * the owner's keyed check) and a next effective edge it has reached are both at most 5 minutes old. The storefront's
 * fence check applies it to every unit it reads; beyond the bound the answer fails closed.
 */
export const groupUnitWithinBound = (
  unit: { readonly nextEdgeMs: Option.Option<number> },
  oldestUnappliedAtMs: Option.Option<number>,
  nowMs: number,
): boolean => {
  const reachedEdge = unit.nextEdgeMs.pipe(Option.filter((edge) => edge <= nowMs));
  const bound = Duration.toMillis(GROUP_CATCH_UP_BOUND);
  return [...Option.toArray(oldestUnappliedAtMs), ...Option.toArray(reachedEdge)].every(
    (since) => nowMs - since <= bound,
  );
};

const position = (row: GroupUnitRow) => BigInt(Option.getOrElse(row.coveredPosition, () => '0'));
const coveredAt = (row: GroupUnitRow) => Number(Option.getOrElse(row.coveredAtMs, () => '0'));
/** The least value `of` takes over the units. */
const oldest = <Value>(rows: Units, of: (row: GroupUnitRow) => Value, order: Order.Order<Value>): Value =>
  rows.map(of).toSorted(order)[0] ?? of(rows[0]);

/** A unit whose history cannot be followed is rebuilt; it keeps serving until the rebuild activates. */
const rebuild = (ports: GroupCatchUpPorts, rows: readonly GroupUnitRow[], reason: string) =>
  Effect.forEach(
    rows,
    (row) =>
      Effect.logWarning('commerce-search.group-unit-rebuild').pipe(
        Effect.annotateLogs({ group: row.groupKind, reason, unitId: row.unitId }),
        Effect.andThen(ports.leased(({ state }) => state.recordBuild(row.unitId, Option.some({})))),
      ),
    { concurrency: 1, discard: true },
  );

const decodeCoveredChange = Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema);

/** One unit's covered change: the keyed rows the owner returned for its language, at the answer's position. */
const applyUnitChange = Effect.fn('CommerceSearch.applyGroupUnitChange')(function* applyUnitChange(
  ports: GroupCatchUpPorts,
  row: GroupUnitRow,
  change: OwnerChange,
  rows: readonly GroupOwnerRow[],
) {
  const from = position(row);
  if (BigInt(change.position) < from) {
    return yield* Effect.void;
  }
  const keys = change.keysOf(row.languageTag);
  const coverage = {
    coreActiveRevision: Option.getOrElse(row.coreActiveRevision, () => '0'),
    coreInvalidationRevision: Option.getOrElse(row.coreInvalidationRevision, () => '0'),
    coveredAtMs: change.coveredAtMs,
    coveredPosition: change.position,
    nextEdgeMs: change.nextEdgeMs,
  };
  if (keys.length === 0) {
    return yield* ports.leased(({ state }) => state.recordCatchUp(row.unitId, coverage, 0));
  }
  const store = yield* ports.storeFor(row);
  const fence = yield* store.projection.readGenerationForWorker(store.unit, ports.context);
  const version = groupNextVersion(fence);
  const outcomes = rows.map((raw) => groupRowOutcome(row, store.binding, version, raw));
  yield* logSkipped(row, outcomes);
  const upserts = outcomes.flatMap((outcome) => (outcome.kind === 'document' ? [outcome.document] : []));
  const kept = new Set<string>(upserts.map(({ ref }) => ref.resourceId));
  const { projection, ...ref } = store.unit;
  const proof: GroupChangeCoverage = {
    fromPosition: from.toString(),
    keys: [...keys],
    kind: 'GROUP_CHANGE',
    toPosition: change.position,
    unitId: row.unitId,
  };
  const command = yield* decodeCoveredChange({
    // Core advances the invalidation revision with every covered change, so the key names exactly this change.
    changeKey: `group:${row.unitId}:${fence.invalidationRevision}`,
    coverage: proof,
    expectedActiveRevision: fence.activeRevision,
    expectedInvalidationRevision: fence.invalidationRevision,
    mutations: [
      ...upserts.map((document) => ({ document, kind: 'upsert', projection })),
      ...keys.flatMap((resourceId) =>
        kept.has(resourceId)
          ? []
          : [{ kind: 'delete', projection, projectionVersion: version, ref: { ...ref, resourceId } }],
      ),
    ],
  }).pipe(Effect.mapError((cause) => groupUnavailable('The group change is outside the Core contract', cause)));
  const state = yield* store.catchUp.applyCoveredChange(command, ports.context);
  const skipped = outcomes.filter(({ kind }) => kind === 'skipped').length;
  const applied = {
    ...coverage,
    coreActiveRevision: state.activeRevision,
    coreInvalidationRevision: state.invalidationRevision,
  };
  return yield* ports.leased(({ state: units }) => units.recordCatchUp(row.unitId, applied, skipped));
});

/** A unit's covered change; one Core refuses rebuilds that unit alone. */
const applyOrRebuild = (
  ports: GroupCatchUpPorts,
  row: GroupUnitRow,
  change: OwnerChange,
  rows: readonly GroupOwnerRow[],
) =>
  applyUnitChange(ports, row, change, rows).pipe(
    Effect.catchTag('CoreSearchProjectionInvalid', (failure: CoreSearchProjectionInvalid) =>
      rebuild(ports, [row], failure.reason),
    ),
  );

/** The units of one language: one keyed owner read of the changed keys, then each unit's covered change. */
const applyLanguage = Effect.fnUntraced(function* applyLanguage(
  ports: GroupCatchUpPorts,
  units: readonly GroupUnitRow[],
  change: OwnerChange,
  readKeyed: KeyedRead,
  languageTag: string,
) {
  const keys = change.keysOf(languageTag);
  const rows = keys.length === 0 ? [] : yield* readKeyed(languageTag, keys);
  yield* Effect.forEach(
    units.filter((row) => row.languageTag === languageTag),
    (row) => applyOrRebuild(ports, row, change, rows),
    { concurrency: 1, discard: true },
  );
});

/** Apply one owner answer to its units, one language's keyed read at a time. */
const applyChange = (
  ports: GroupCatchUpPorts,
  units: readonly GroupUnitRow[],
  change: OwnerChange,
  readKeyed: KeyedRead,
) =>
  Effect.forEach(
    [...new Set(units.map(({ languageTag }) => languageTag))],
    (languageTag) => applyLanguage(ports, units, change, readKeyed, languageTag),
    { concurrency: 1, discard: true },
  );

/** The Category units from the oldest covered epoch and edge instant: one change read, one keyed read per language. */
const catchUpCategories = Effect.fn('CommerceSearch.catchUpCategoryUnits')(function* catchUpCategories(
  ports: GroupCatchUpPorts,
  units: Units,
) {
  const from = oldest(units, position, Order.BigInt);
  const edgesAfterMs = oldest(units, coveredAt, Order.Number);
  const changes = yield* ports.leased(({ owners }) =>
    owners.categoryChanges(from.toString(), Option.some(edgesAfterMs), PUBLIC_CATEGORY_DOCUMENT_KEY_LIMIT),
  );
  if (changes.restart || changes.categoryIds.length > PUBLIC_CATEGORY_DOCUMENT_KEY_LIMIT) {
    yield* rebuild(ports, units, changes.restart ? 'OWNER_RESTART' : 'TOO_MANY_KEYS');
    return { more: false, nextEdgeMs: Option.none<number>() };
  }
  const moved = new Set(
    units.flatMap((row) => (Option.contains(row.incarnation, changes.incarnation) ? [] : [row.unitId])),
  );
  yield* rebuild(
    ports,
    units.filter((row) => moved.has(row.unitId)),
    'OWNER_INCARNATION',
  );
  const nextEdgeMs = changes.nextEdge.pipe(Option.map(DateTime.toEpochMillis));
  const readKeyed: KeyedRead = (languageTag, keys) =>
    ports.leased(({ owners }) =>
      owners.categoryDocuments(
        languageTag,
        { after: Option.none(), ids: Option.some(keys) },
        PUBLIC_CATEGORY_DOCUMENT_KEY_LIMIT,
      ),
    );
  yield* applyChange(
    ports,
    units.filter((row) => !moved.has(row.unitId)),
    {
      coveredAtMs: DateTime.toEpochMillis(changes.edgesAt),
      keysOf: () => changes.categoryIds,
      nextEdgeMs,
      position: changes.watermark,
    },
    readKeyed,
  );
  return { more: changes.more, nextEdgeMs };
});

/** The Content units from the oldest covered change position: one change read, one keyed read per language. */
const catchUpContent = Effect.fn('CommerceSearch.catchUpContentUnits')(function* catchUpContent(
  ports: GroupCatchUpPorts,
  units: Units,
) {
  const from = oldest(units, position, Order.BigInt);
  // Taken before the owner read: the instant a unit covers is never later than the answer it applies.
  const coveredAtMs = yield* Clock.currentTimeMillis;
  const changes = yield* ports.leased(({ owners }) =>
    owners.contentChanges(from.toString(), PUBLISHED_SEARCH_KEY_LIMIT),
  );
  if (changes.restart) {
    yield* rebuild(ports, units, 'OWNER_RESTART');
    return { more: false };
  }
  const keysOf = (languageTag: string) =>
    changes.uses.flatMap(({ language, useKey }) => (language === languageTag ? [useKey] : []));
  const crowded = new Set(
    units.flatMap((row) => (keysOf(row.languageTag).length > PUBLISHED_SEARCH_KEY_LIMIT ? [row.unitId] : [])),
  );
  yield* rebuild(
    ports,
    units.filter((row) => crowded.has(row.unitId)),
    'TOO_MANY_KEYS',
  );
  const readKeyed: KeyedRead = (languageTag, keys) =>
    ports.leased(({ owners }) =>
      owners.contentDocuments(
        languageTag,
        { after: Option.none(), ids: Option.some(keys) },
        PUBLISHED_SEARCH_KEY_LIMIT,
      ),
    );
  yield* applyChange(
    ports,
    units.filter((row) => !crowded.has(row.unitId)),
    { coveredAtMs, keysOf, nextEdgeMs: Option.none(), position: changes.watermark },
    readKeyed,
  );
  return { more: changes.more };
});

/**
 * One catch-up turn of the seller's serving group units, Categories then Content, until the slot's deadline. `pending`
 * when an owner has more history than one read covered, or the deadline came first; `wakeAtMs` is the next Catalog
 * effective edge, so the runner applies it at the turn after it.
 */
export const catchUpGroupUnits = Effect.fn('CommerceSearch.catchUpGroupUnits')(function* catchUpGroupUnits(
  ports: GroupCatchUpPorts,
  input: { readonly deadlineMs: number },
) {
  const serving = (yield* ports.leased(({ state }) => state.readUnits())).filter(
    (row) => row.state === 'SERVING' && Option.isNone(row.build),
  );
  const categories = serving.filter(({ groupKind }) => isCategoryGroup(groupKind));
  const content = serving.filter(({ groupKind }) => !isCategoryGroup(groupKind));
  const category = EffectArray.isReadonlyArrayNonEmpty(categories)
    ? yield* catchUpCategories(ports, categories)
    : { more: false, nextEdgeMs: Option.none<number>() };
  const late = (yield* Clock.currentTimeMillis) >= input.deadlineMs;
  const pages =
    EffectArray.isReadonlyArrayNonEmpty(content) && !late
      ? yield* catchUpContent(ports, content)
      : { more: late && content.length > 0 };
  const pending = category.more || pages.more;
  return Option.match(category.nextEdgeMs, {
    onNone: () => ({ pending }),
    onSome: (wakeAtMs) => ({ pending, wakeAtMs }),
  });
});
