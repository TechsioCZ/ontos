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
import { coreSearchStableDigest } from '@app/core-runtime/search/structured/contracts';
import { Array as EffectArray, Clock, DateTime, Duration, Effect, Option, Order, Ref, Schema } from 'effect';

import { contentRowKey, groupNextVersion, groupRowOutcome, logSkipped } from './build.ts';
import type { GroupLease, GroupOwnerRow } from './build.ts';
import { contentDocumentKey, contentDocumentOf } from './documents.ts';
import { groupUnavailable, isCategoryGroup, pageChoiceOfRow } from './units.ts';
import type { ContentReadScope, GroupChangeCoverage, GroupUnitRow } from './units.ts';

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
  /** Whether keys can change at an unchanged position (Catalog's effective edges): then the instant also counts. */
  readonly edgeKeys: boolean;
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
/** The unit furthest behind first, so a turn the budget cuts short resumes with the units it did not reach. */
const behind = Order.combine(Order.mapInput(Order.BigInt, position), Order.mapInput(Order.Number, coveredAt));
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
  // A unit that already covers the answer applies no key again; it only covers the newer instant.
  const covered = BigInt(change.position) === from && (!change.edgeKeys || coveredAt(row) >= change.coveredAtMs);
  const keys = covered ? [] : change.keysOf(row.languageTag);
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

/** A failed unit or group pass is logged and left as it is; the next turn retries it from what it covers. */
const failedCatchUp = (scope: { readonly group: string; readonly unitId?: string }) => (error: GroupFailure) =>
  Effect.logWarning('commerce-search.group-catch-up-failed').pipe(
    Effect.annotateLogs({ ...scope, kind: error._tag, reason: error.reason }),
  );

/** A failure of a group's catch-up, never owner text. */
interface GroupFailure {
  readonly _tag: string;
  readonly reason: string;
}

/**
 * A unit's covered change. One Core refuses rebuilds that unit alone; any other failure of one unit is logged and
 * leaves the other units of the pass to go on.
 */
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
    Effect.matchEffect({
      onFailure: failedCatchUp({ group: row.groupKind, unitId: row.unitId }),
      onSuccess: () => Effect.void,
    }),
  );

/** Whether the group budget of the turn is spent; once spent it stays spent for the rest of the pass. */
const spent = Effect.fnUntraced(function* spent(cut: Ref.Ref<boolean>, deadlineMs: number) {
  const over = (yield* Ref.get(cut)) || (yield* Clock.currentTimeMillis) >= deadlineMs;
  yield* Ref.set(cut, over);
  return over;
});

interface Pass {
  readonly change: OwnerChange;
  readonly cut: Ref.Ref<boolean>;
  readonly deadlineMs: number;
  readonly readKeyed: KeyedRead;
}

/** The units of one language: one keyed owner read of the changed keys, then each unit's covered change in budget. */
const applyLanguage = Effect.fnUntraced(function* applyLanguage(
  ports: GroupCatchUpPorts,
  pass: Pass,
  units: readonly GroupUnitRow[],
) {
  const [first] = units;
  if (first === undefined || (yield* spent(pass.cut, pass.deadlineMs))) {
    return;
  }
  const keys = pass.change.keysOf(first.languageTag);
  const rows = keys.length === 0 ? [] : yield* pass.readKeyed(first.languageTag, keys);
  yield* Effect.forEach(
    units,
    (row) =>
      spent(pass.cut, pass.deadlineMs).pipe(
        Effect.flatMap((over) => (over ? Effect.void : applyOrRebuild(ports, row, pass.change, rows))),
      ),
    { concurrency: 1, discard: true },
  );
});

/**
 * Apply one owner answer to its units, one language's keyed read at a time, within the group budget: the language
 * and the unit furthest behind first, and nothing more once the budget is spent. Answers whether it was cut short.
 */
const applyChange = Effect.fnUntraced(function* applyChange(
  ports: GroupCatchUpPorts,
  pass: Omit<Pass, 'cut'>,
  units: readonly GroupUnitRow[],
) {
  const cut = yield* Ref.make(false);
  const ordered = units.toSorted(behind);
  const languages = [...new Set(ordered.map(({ languageTag }) => languageTag))];
  yield* Effect.forEach(
    languages,
    (languageTag) =>
      applyLanguage(
        ports,
        { ...pass, cut },
        ordered.filter((row) => row.languageTag === languageTag),
      ),
    { concurrency: 1, discard: true },
  );
  return yield* Ref.get(cut);
});

/** The Category units from the oldest covered epoch and edge instant: one change read, one keyed read per language. */
const catchUpCategories = Effect.fn('CommerceSearch.catchUpCategoryUnits')(function* catchUpCategories(
  ports: GroupCatchUpPorts,
  units: Units,
  deadlineMs: number,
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
  const cut = yield* applyChange(
    ports,
    {
      change: {
        coveredAtMs: DateTime.toEpochMillis(changes.edgesAt),
        edgeKeys: true,
        keysOf: () => changes.categoryIds,
        nextEdgeMs,
        position: changes.watermark,
      },
      deadlineMs,
      readKeyed,
    },
    units.filter((row) => !moved.has(row.unitId)),
  );
  return { more: changes.more || cut, nextEdgeMs };
});

/** The use keys a set of Content document keys names, each once. */
const useKeysOf = (keys: readonly string[]) => [
  ...new Set(keys.flatMap((key) => Option.toArray(contentDocumentOf(key)).map(({ useKey }) => useKey))),
];

/** The rows of exactly the changed pages: a keyed re-read answers every target of a use it names. */
const changedRows = (rows: readonly GroupOwnerRow[], changed: ReadonlySet<string>) =>
  rows.filter((raw) => Option.exists(contentRowKey(raw), (key) => changed.has(key)));

/** The keyed read of one page choice's changed pages, in one language. */
const readChangedPages =
  (ports: GroupCatchUpPorts, scope: ContentReadScope): KeyedRead =>
  (languageTag, keys) =>
    ports
      .leased(({ owners }) =>
        owners.contentDocuments(
          scope,
          languageTag,
          { after: Option.none(), ids: Option.some(useKeysOf(keys)) },
          PUBLISHED_SEARCH_KEY_LIMIT,
        ),
      )
      .pipe(Effect.map((rows) => changedRows(rows, new Set(keys))));

/**
 * The Content units of one page choice from the oldest change position they cover: one change read of the pages that
 * storefront shows, one keyed read per language of the uses it names, then each unit's covered change of exactly the
 * changed pages (a use's other targets are not touched).
 */
const catchUpPageChoice = Effect.fn('CommerceSearch.catchUpContentPageChoice')(function* catchUpPageChoice(
  ports: GroupCatchUpPorts,
  scope: ContentReadScope,
  units: Units,
  deadlineMs: number,
) {
  const from = oldest(units, position, Order.BigInt);
  // Taken before the owner read: the instant a unit covers is never later than the answer it applies.
  const coveredAtMs = yield* Clock.currentTimeMillis;
  const changes = yield* ports.leased(({ owners }) =>
    owners.contentChanges(scope, from.toString(), PUBLISHED_SEARCH_KEY_LIMIT),
  );
  if (changes.restart) {
    yield* rebuild(ports, units, 'OWNER_RESTART');
    return { more: false };
  }
  const keysOf = (languageTag: string) =>
    changes.uses.flatMap(({ language, publicationScope, useKey }) =>
      language === languageTag ? [contentDocumentKey(publicationScope, useKey)] : [],
    );
  const crowded = new Set(
    units.flatMap((row) => (keysOf(row.languageTag).length > PUBLISHED_SEARCH_KEY_LIMIT ? [row.unitId] : [])),
  );
  yield* rebuild(
    ports,
    units.filter((row) => crowded.has(row.unitId)),
    'TOO_MANY_KEYS',
  );
  const readKeyed = readChangedPages(ports, scope);
  const cut = yield* applyChange(
    ports,
    {
      change: { coveredAtMs, edgeKeys: false, keysOf, nextEdgeMs: Option.none(), position: changes.watermark },
      deadlineMs,
      readKeyed,
    },
    units.filter((row) => !crowded.has(row.unitId)),
  );
  return { more: changes.more || cut };
});

/** The serving Content units by the page choice each reads; a unit of no page choice reads nothing. */
const byPageChoice = (units: readonly GroupUnitRow[]) => {
  const choices = new Map<string, { readonly scope: ContentReadScope; readonly units: GroupUnitRow[] }>();
  for (const row of units) {
    for (const choice of Option.toArray(pageChoiceOfRow(row))) {
      const key = coreSearchStableDigest([row.storefrontAppId, choice.channel, choice.storefrontApplicationId]);
      const entry = choices.get(key) ?? { scope: { ...choice, storefrontAppId: row.storefrontAppId }, units: [] };
      choices.set(key, entry);
      entry.units.push(row);
    }
  }
  return [...choices.values()].flatMap(({ scope, units: rows }) => {
    const [first, ...rest] = rows;
    return first === undefined ? [] : [{ scope, units: [first, ...rest] as const }];
  });
};

/** One page choice's catch-up while the budget lasts; its failure is logged and leaves the others to go on. */
const catchUpChoiceInTurn = Effect.fnUntraced(function* catchUpChoiceInTurn(
  ports: GroupCatchUpPorts,
  choice: { readonly scope: ContentReadScope; readonly units: Units },
  deadlineMs: number,
) {
  if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
    return { more: true };
  }
  return yield* catchUpPageChoice(ports, choice.scope, choice.units, deadlineMs).pipe(
    Effect.catch((error) => failedCatchUp({ group: 'CONTENT' })(error).pipe(Effect.as({ more: false }))),
  );
});

/** The Content units, one page choice after another within the budget. */
const catchUpContent = Effect.fn('CommerceSearch.catchUpContentUnits')(function* catchUpContent(
  ports: GroupCatchUpPorts,
  units: Units,
  deadlineMs: number,
) {
  const outcomes = yield* Effect.forEach(
    byPageChoice(units),
    (choice) => catchUpChoiceInTurn(ports, choice, deadlineMs),
    { concurrency: 1 },
  );
  return { more: outcomes.some(({ more }) => more) };
});

/** The outcome of one group's pass: more is due soon, and the next Catalog edge to wake for. */
interface PassOutcome {
  readonly more: boolean;
  readonly nextEdgeMs: Option.Option<number>;
}
const idle: PassOutcome = { more: false, nextEdgeMs: Option.none() };

/** One group's pass within the budget; a failure of it is logged and leaves the other group to go on. */
const groupPass = Effect.fn('CommerceSearch.groupCatchUpPass')(function* groupPass(
  pass: {
    readonly deadlineMs: number;
    readonly group: string;
    readonly run: (nonEmpty: Units) => Effect.Effect<PassOutcome, GroupFailure>;
  },
  units: readonly GroupUnitRow[],
) {
  if (!EffectArray.isReadonlyArrayNonEmpty(units)) {
    return idle;
  }
  if ((yield* Clock.currentTimeMillis) >= pass.deadlineMs) {
    return { ...idle, more: true };
  }
  return yield* pass
    .run(units)
    .pipe(Effect.catch((error) => failedCatchUp({ group: pass.group })(error).pipe(Effect.as(idle))));
});

/**
 * One catch-up turn of the seller's serving group units within the group budget (`deadlineMs`, before the slot's
 * own): the group whose oldest unit is further behind first, each unit furthest behind first, so a turn the budget
 * cuts short resumes where it stopped. Categories and Content fail apart: an owner or Core outage of one group leaves
 * the other to go on. `pending` when an owner has more history than one read covered or the budget ran out first;
 * `wakeAtMs` is the next Catalog effective edge, so the runner applies it at the turn after it.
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
  const passOf = (
    units: readonly GroupUnitRow[],
    group: string,
    run: (nonEmpty: Units) => Effect.Effect<PassOutcome, GroupFailure>,
  ) => groupPass({ deadlineMs: input.deadlineMs, group, run }, units);
  const passes = [
    {
      oldestAtMs: Math.min(...categories.map(coveredAt)),
      run: passOf(categories, 'CATEGORIES', (units) => catchUpCategories(ports, units, input.deadlineMs)),
    },
    {
      oldestAtMs: Math.min(...content.map(coveredAt)),
      run: passOf(content, 'CONTENT', (units) =>
        catchUpContent(ports, units, input.deadlineMs).pipe(Effect.map(({ more }) => ({ ...idle, more }))),
      ),
    },
  ].toSorted((left, right) => left.oldestAtMs - right.oldestAtMs);
  const outcomes = yield* Effect.forEach(passes, ({ run }) => run, { concurrency: 1 });
  const pending = outcomes.some(({ more }) => more);
  const [wakeAtMs] = outcomes.flatMap(({ nextEdgeMs }) => Option.toArray(nextEdgeMs)).toSorted((a, b) => a - b);
  return wakeAtMs === undefined ? { pending } : { pending, wakeAtMs };
});
