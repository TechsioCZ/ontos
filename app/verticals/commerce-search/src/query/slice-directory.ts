import { readNow } from './read-clock.ts';
import { SliceMetricLayoutSchema } from '../configuration/lifecycle/lane-routines.ts';
import type { DiscoveryContext } from './context.ts';
import { GuestStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { GuestStorefrontDiscoveryContext } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { CoreSearchProjectionStore } from '@app/core-runtime';
import type { CoreSearchProjectionUnavailable, OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { coreSearchGenerationCurrentSql } from '@app/core-runtime/search/structured/live';
import { CoreSearchStructuredProfileSchema } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchPublicGenerationPin } from '@app/core-runtime/search/structured/live';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { alias } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Option, Predicate, Redacted, Result, Schema } from 'effect';
import { ASSORTMENT_DECISION_SET_GENERATION_FUNCTION } from '@app/assortment-contracts/storefront-search-read-functions';
import { CATALOG_GUEST_SEARCH_FENCE_FUNCTION } from '@app/catalog-selection-contracts/guest-search-fence';
import {
  CUSTOMER_CONTEXT_GUEST_ADMISSION_GENERATION_FUNCTION,
  MARKET_CATALOG_COMPLETENESS_GENERATION_FUNCTION,
} from '@app/commerce-customer-context-contracts/storefront-search-read-functions';
import { STOREFRONT_REGISTRY_GENERATION_FUNCTION } from '@app/storefront-registry-contracts/storefront-search-read-functions';
import { configurationHeads, discoveryGroupUnits, discoverySlices, sliceLanes } from '../database/schema.ts';
import { discoveryGenerationReadRegistration, discoveryProjectionUnit } from '../projection/run/registration.ts';
import { ContentPageChoiceSchema } from '../projection/groups/page-choice.ts';
import { GroupUnitIdSchema } from '../projection/groups/units.ts';
import type { DiscoveryGroupKind } from '../projection/groups/units.ts';
import { logProductSearchFailure, storefrontEdgeRelay } from '../services/guest-admission.ts';
import { QueryUnavailable } from './outcome.ts';

type LaneRow = typeof sliceLanes.$inferSelect;
const DiscoveryGroupPointerSchema = Schema.Struct({
  /** A Content unit's page choice: the channel and registration whose pages it holds; none for a Category unit. */
  pageChoice: Schema.OptionFromNullOr(ContentPageChoiceSchema),
  profile: CoreSearchStructuredProfileSchema,
  profileFingerprint: Schema.String,
  unitId: GroupUnitIdSchema,
});
/** One serving group unit a slice points at: its id, the profile it was built under and its shape. */
export type DiscoveryGroupPointer = typeof DiscoveryGroupPointerSchema.Type;
/** The serving group units of a slice; a group without a serving unit has no entry. */
export type DiscoveryGroupPointers = Readonly<Partial<Record<DiscoveryGroupKind, DiscoveryGroupPointer>>>;
const decodeGroupPointer = Schema.decodeUnknownOption(DiscoveryGroupPointerSchema);
interface DirectoryEntry {
  readonly configurationGeneration: number;
  readonly groupUnits?: DiscoveryGroupPointers;
  readonly lane: LaneRow | null;
  readonly marketId: string;
  readonly sliceState: string;
}

type ServedTuple = Pick<
  GuestStorefrontDiscoveryContext,
  'languageTag' | 'marketId' | 'sellingLegalEntityId' | 'storefrontAppId' | 'tenantId'
>;

/**
 * The audience and dimensions a request is served under: exactly the natural key of its discovery slice. The public
 * Guest on B2C names no company; a business buyer is served only its own company's slice on B2B.
 */
export type DiscoveryGuest = ServedTuple &
  (
    | { readonly channel: GuestStorefrontDiscoveryContext['channel']; readonly counterpartyId?: undefined }
    | { readonly channel: 'B2B'; readonly counterpartyId: string }
  );

/**
 * The key of the public Guest lane, whose market may be open: before admission names the storefront's default market,
 * only the one live slice of the storefront, channel and language identifies a lane. It names no company, so it never
 * resolves a company's lane.
 */
export type GuestLaneKey = Omit<ServedTuple, 'marketId'> & {
  readonly channel: GuestStorefrontDiscoveryContext['channel'];
  readonly counterpartyId?: undefined;
  readonly marketId?: ServedTuple['marketId'];
};

/**
 * The key of exactly one company's lane: the B2B tuple, its Market and the one Counterparty its index is sealed for. It
 * resolves only that company's slice, never the Guest slice and never another company's. Only a fresh Customer
 * Context admission of a buyer acting for that company builds one.
 */
export type CompanyLaneKey = ServedTuple & {
  readonly channel: 'B2B';
  readonly counterpartyId: string;
};

export type DiscoveryLaneKey = CompanyLaneKey | GuestLaneKey;

const guestSubjectClass: GuestStorefrontDiscoveryContext['subject']['kind'] = 'GUEST';
const companySubjectClass = 'COUNTERPARTY';

/** The slices of exactly the key's audience: the Guest slice, or the one company's slice. */
const sameAudience = (key: Pick<DiscoveryLaneKey, 'counterpartyId'>) =>
  key.counterpartyId === undefined
    ? and(eq(discoverySlices.subjectClass, guestSubjectClass), isNull(discoverySlices.counterpartyId))
    : and(
        eq(discoverySlices.subjectClass, companySubjectClass),
        eq(discoverySlices.counterpartyId, key.counterpartyId.toLowerCase()),
      );
const decodeMarketId = Schema.decodeUnknownOption(GuestStorefrontDiscoveryContextSchema.fields.marketId);

export type ServingLane = Omit<
  LaneRow,
  'coreActiveRevision' | 'coreInvalidationRevision' | 'releaseDeadline' | 'validFrom' | 'validUntil'
> & {
  readonly coreActiveRevision: string;
  readonly coreInvalidationRevision: string;
  readonly releaseDeadline: DateTime.Utc | null;
  readonly validFrom: DateTime.Utc;
  readonly validUntil: DateTime.Utc;
};

const serving = 'SERVING';
const retired = 'RETIRED';
export type BoundLaneState = typeof serving | 'VERIFIED';
interface LaneSelection {
  readonly expectedState: BoundLaneState;
  readonly laneId: string;
}

export interface SliceDirectory {
  /** The one slice of the key; none when no slice or (for an open market) more than one live slice matches. */
  readonly lookup: (
    key: DiscoveryLaneKey,
    selection?: LaneSelection,
  ) => Effect.Effect<Option.Option<DirectoryEntry>, EffectDrizzleQueryError>;
}

export const queryUnavailable = (
  scope: OperationalScope,
  stage: Parameters<typeof logProductSearchFailure>[1],
  cause?: unknown,
) => {
  const error = new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
  return logProductSearchFailure(scope, stage).pipe(
    Effect.andThen(
      Effect.fail(cause === undefined ? error : Object.defineProperty(error, 'cause', { value: Redacted.make(cause) })),
    ),
  );
};

const pageDecodeFailure = Schema.is(Schema.Struct({ cause: Schema.Struct({ kind: Schema.Literal('PageDecode') }) }));
const pageDatabaseFailure = Schema.is(
  Schema.Struct({ cause: Schema.Struct({ kind: Schema.Literal('PageDatabase') }) }),
);

export const corePageUnavailable = (
  scope: OperationalScope,
  error: InstanceType<typeof CoreSearchProjectionUnavailable>,
) => {
  if (pageDecodeFailure(error)) {
    return queryUnavailable(scope, 'CorePageDecode', error);
  }
  return queryUnavailable(scope, pageDatabaseFailure(error) ? 'CorePageDatabase' : 'CorePageUnavailable', error);
};

export const makeSliceDirectory = (tx: Pick<ScopedTransactionExecutor, 'scope' | 'select'>): SliceDirectory => ({
  lookup: (key, selection) => {
    if (tx.scope.tenantId !== key.tenantId || tx.scope.legalEntityId !== key.sellingLegalEntityId) {
      return Effect.succeed(Option.none());
    }
    const categoryUnits = alias(discoveryGroupUnits, 'category_unit');
    const contentUnits = alias(discoveryGroupUnits, 'content_unit');
    return (
      tx
        // Both pointers move in the same activation; read them in one statement snapshot.
        .select({
          categoryUnit: {
            pageChoice: sql<null>`null`,
            profile: categoryUnits.profile,
            profileFingerprint: categoryUnits.profileFingerprint,
            unitId: categoryUnits.unitId,
          },
          configurationGeneration: sql<number>`coalesce(${configurationHeads.activeGeneration}, 0)`,
          contentUnit: {
            pageChoice: sql<unknown>`case when ${contentUnits.channel} is not null then jsonb_build_object('channel', ${contentUnits.channel}, 'storefrontApplicationId', ${contentUnits.storefrontApplicationId}) end`,
            profile: contentUnits.profile,
            profileFingerprint: contentUnits.profileFingerprint,
            unitId: contentUnits.unitId,
          },
          lane: sliceLanes,
          marketId: discoverySlices.marketId,
          sliceState: discoverySlices.state,
        })
        .from(discoverySlices)
        .leftJoin(
          sliceLanes,
          and(
            eq(sliceLanes.tenantId, discoverySlices.tenantId),
            eq(sliceLanes.sliceId, discoverySlices.sliceId),
            selection === undefined ? undefined : eq(sliceLanes.laneId, selection.laneId),
            selection?.expectedState === 'VERIFIED' ? undefined : eq(sliceLanes.laneId, discoverySlices.servingLaneId),
            ne(discoverySlices.state, retired),
          ),
        )
        .leftJoin(
          categoryUnits,
          and(
            eq(categoryUnits.tenantId, discoverySlices.tenantId),
            eq(categoryUnits.unitId, discoverySlices.categoryUnitId),
            eq(categoryUnits.state, serving),
          ),
        )
        .leftJoin(
          contentUnits,
          and(
            eq(contentUnits.tenantId, discoverySlices.tenantId),
            eq(contentUnits.unitId, discoverySlices.contentUnitId),
            eq(contentUnits.state, serving),
            eq(contentUnits.groupKind, 'CONTENT'),
            eq(contentUnits.sellingLegalEntityId, discoverySlices.sellingLegalEntityId),
            eq(contentUnits.storefrontAppId, discoverySlices.storefrontAppId),
            eq(contentUnits.languageTag, discoverySlices.languageTag),
            eq(contentUnits.channel, discoverySlices.channel),
            sql`${contentUnits.storefrontApplicationId}::text = lower(${discoverySlices.plannedFrom}->>'storefrontApplicationId')`,
          ),
        )
        .leftJoin(configurationHeads, eq(configurationHeads.tenantId, discoverySlices.tenantId))
        .where(
          and(
            eq(discoverySlices.tenantId, key.tenantId),
            eq(discoverySlices.sellingLegalEntityId, key.sellingLegalEntityId),
            eq(discoverySlices.storefrontAppId, key.storefrontAppId),
            key.marketId === undefined
              ? ne(discoverySlices.state, retired)
              : eq(discoverySlices.marketId, key.marketId),
            eq(discoverySlices.channel, key.channel),
            eq(discoverySlices.languageTag, key.languageTag),
            sameAudience(key),
          ),
        )
        .limit(2)
        .pipe(
          Effect.map((entries) => {
            if (entries.length !== 1) {
              return Option.none();
            }
            const [row] = entries;
            if (row === undefined) {
              return Option.none();
            }
            const groupUnits: Partial<Record<DiscoveryGroupKind, DiscoveryGroupPointer>> = {};
            const category = decodeGroupPointer(row.categoryUnit);
            if (Option.isSome(category)) {
              groupUnits.CATEGORIES = category.value;
            }
            const content = decodeGroupPointer(row.contentUnit);
            if (Option.isSome(content)) {
              groupUnits.CONTENT = content.value;
            }
            return Option.some({
              configurationGeneration: row.configurationGeneration,
              groupUnits,
              lane: row.lane,
              marketId: row.marketId,
              sliceState: row.sliceState,
            });
          }),
        )
    );
  },
});

const OwnerGenerationsSchema = Schema.Struct({
  guest: Schema.String,
  markets: Schema.String,
  registry: Schema.String,
});
/** The three owner generations a Guest admission depends on, as each owner's published function states them. */
export type OwnerGenerations = typeof OwnerGenerationsSchema.Type;
const decodeGenerations = Schema.decodeUnknownOption(OwnerGenerationsSchema);

const generationColumns = {
  guest: sql<string>`${sql.raw(CUSTOMER_CONTEXT_GUEST_ADMISSION_GENERATION_FUNCTION)}()::text`,
  markets: sql<string>`${sql.raw(MARKET_CATALOG_COMPLETENESS_GENERATION_FUNCTION)}()::text`,
  registry: sql<string>`${sql.raw(STOREFRONT_REGISTRY_GENERATION_FUNCTION)}()::text`,
};

/** What the one storefront fence statement observed at one instant. */
export interface StorefrontFenceObservation {
  /** The value of Catalog's `guest_search_fence_v2` for the page; decoded and decided by the caller. */
  readonly catalog: unknown;
  readonly entry: Option.Option<DirectoryEntry>;
  readonly generations: Option.Option<OwnerGenerations>;
  /** Assortment's committed decision-set generation; none for a Tenant without a fence. */
  readonly policyEpoch: Option.Option<string>;
}

/**
 * The storefront fast path's reads in a Search transaction, all through owner-published SQL functions (DATABASE_TRUST_
 * BOUNDARIES "Owner-published read functions"); each owner function takes the Tenant and seller from the installed
 * scope.
 */
export interface StorefrontFenceReads {
  /** The owner generations a Guest admission depends on, in one statement. */
  readonly generations: () => Effect.Effect<Option.Option<OwnerGenerations>, EffectDrizzleQueryError>;
  /**
   * ONE statement: the serving lane `laneId` of the key's slice with its staged successor and the configuration head,
   * Catalog's Guest fence for the page's Products after `sourceEpoch`, Assortment's decision-set generation and the
   * three admission generations.
   */
  readonly observe: (
    key: DiscoveryGuest,
    laneId: string,
    catalog: { readonly productIds: readonly string[]; readonly sourceEpoch: string },
    core: CoreSearchPublicGenerationPin,
  ) => Effect.Effect<StorefrontFenceObservation, EffectDrizzleQueryError>;
}

export const makeStorefrontFenceReads = (
  tx: Pick<ScopedTransactionExecutor, 'scope' | 'select'>,
): StorefrontFenceReads => ({
  generations: () =>
    tx
      .select(generationColumns)
      .from(sql`(select 1) as owner_instant`)
      .pipe(Effect.map((rows) => (rows.length === 1 ? decodeGenerations(rows[0]) : Option.none()))),
  observe: (key, laneId, { productIds, sourceEpoch }, core) =>
    tx
      .select({
        ...generationColumns,
        catalog: sql<unknown>`${sql.raw(CATALOG_GUEST_SEARCH_FENCE_FUNCTION)}(${sourceEpoch}::bigint, ${sql.param(
          productIds,
        )}::uuid[])`,
        configurationGeneration: sql<number>`coalesce(${configurationHeads.activeGeneration}, 0)`,
        lane: sliceLanes,
        marketId: discoverySlices.marketId,
        policyEpoch: sql<string | null>`${sql.raw(ASSORTMENT_DECISION_SET_GENERATION_FUNCTION)}()`,
        sliceState: discoverySlices.state,
      })
      .from(sql`(select 1) as fence_instant`)
      .leftJoin(
        discoverySlices,
        and(
          eq(discoverySlices.tenantId, key.tenantId),
          eq(discoverySlices.sellingLegalEntityId, key.sellingLegalEntityId),
          eq(discoverySlices.storefrontAppId, key.storefrontAppId),
          eq(discoverySlices.marketId, key.marketId),
          eq(discoverySlices.channel, key.channel),
          eq(discoverySlices.languageTag, key.languageTag),
          eq(discoverySlices.subjectClass, guestSubjectClass),
        ),
      )
      .leftJoin(
        sliceLanes,
        and(
          eq(sliceLanes.tenantId, discoverySlices.tenantId),
          eq(sliceLanes.sliceId, discoverySlices.sliceId),
          eq(sliceLanes.laneId, laneId),
          coreSearchGenerationCurrentSql({ ...core, registrations: [discoveryGenerationReadRegistration], tx }),
          eq(sliceLanes.laneId, discoverySlices.servingLaneId),
          ne(discoverySlices.state, retired),
        ),
      )
      .leftJoin(configurationHeads, eq(configurationHeads.tenantId, discoverySlices.tenantId))
      .limit(2)
      .pipe(
        Effect.map((rows) => {
          const [row] = rows;
          if (row === undefined || rows.length !== 1) {
            return { catalog: null, entry: Option.none(), generations: Option.none(), policyEpoch: Option.none() };
          }
          const {
            catalog,
            configurationGeneration,
            guest,
            lane,
            marketId,
            markets,
            policyEpoch,
            registry,
            sliceState,
          } = row;
          return {
            catalog,
            entry:
              marketId === null || sliceState === null || tx.scope.tenantId !== key.tenantId
                ? Option.none()
                : Option.some({ configurationGeneration, lane, marketId, sliceState }),
            generations: decodeGenerations({ guest, markets, registry }),
            policyEpoch: Option.fromNullishOr(policyEpoch),
          };
        }),
      ),
});

const decodeInterval = Schema.decodeUnknownOption(
  Schema.Struct({
    releaseDeadline: Schema.OptionFromNullOr(Schema.DateTimeUtcFromDate),
    validFrom: Schema.DateTimeUtcFromDate,
    validUntil: Schema.DateTimeUtcFromDate,
  }),
);

const revision = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d{0,18})$/u));
const decodeSuccessor = Schema.decodeUnknownOption(
  Schema.Struct({
    analyzerIdentity: Schema.String,
    catalogBasis: Schema.Json,
    classificationBasis: Schema.String,
    coreActiveRevision: revision,
    coreInvalidationRevision: revision,
    coverageDigest: Schema.String,
    coverageSetId: Schema.String.pipe(Schema.brand('LaneSuccessorCoverageSetId')),
    generationKey: Schema.String.pipe(Schema.brand('LaneSuccessorGenerationKey')),
    policyEpoch: Schema.String,
    releaseDeadline: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
    sealRevision: revision,
    sliceBasisKey: Schema.String.pipe(Schema.brand('LaneSuccessorSliceBasisKey')),
    validFrom: Schema.DateTimeUtcFromString,
    validUntil: Schema.DateTimeUtcFromString,
  }),
);

/** The previous staging record survives sealing. Decode it only if it can still be the next publication. */
const stagedSuccessor = (lane: LaneRow) => {
  const raw = lane.successor;
  const expectedSealRevision = (lane.sealRevision + 1n).toString();
  if (!Predicate.hasProperty(raw, 'sealRevision') || raw.sealRevision !== expectedSealRevision) {
    return Option.none();
  }
  const successor = Option.getOrUndefined(decodeSuccessor(raw));
  if (successor === undefined || successor.sealRevision !== expectedSealRevision) {
    return Option.none();
  }
  return Option.some({
    generationKey: successor.generationKey,
    lane: {
      ...lane,
      analyzerIdentity: successor.analyzerIdentity,
      catalogBasis: successor.catalogBasis,
      classificationBasis: successor.classificationBasis,
      coreActiveRevision: BigInt(successor.coreActiveRevision),
      coreInvalidationRevision: BigInt(successor.coreInvalidationRevision),
      coverageDigest: successor.coverageDigest,
      coverageSetId: successor.coverageSetId,
      policyEpoch: successor.policyEpoch,
      releaseDeadline: Option.match(successor.releaseDeadline, {
        onNone: () => null,
        onSome: (deadline) => DateTime.toDateUtc(deadline),
      }),
      sealRevision: BigInt(successor.sealRevision),
      sliceBasisKey: successor.sliceBasisKey,
      validFrom: DateTime.toDateUtc(successor.validFrom),
      validUntil: DateTime.toDateUtc(successor.validUntil),
    } satisfies LaneRow,
  });
};

/**
 * The lane a Core page of `revisions` was read from: the sealed lane, or its staged successor when Core already
 * holds the successor's revisions (the runner commits Core before it seals). Pure: the page's own basis stands in
 * for Core's generation read.
 */
export const laneAtRevisions = (
  lane: LaneRow,
  revisions: { readonly activeRevision: string; readonly invalidationRevision: string },
): LaneRow => {
  if (String(lane.coreActiveRevision) === revisions.activeRevision) {
    return lane;
  }
  const next = Option.getOrUndefined(stagedSuccessor(lane))?.lane;
  return next !== undefined &&
    String(next.coreActiveRevision) === revisions.activeRevision &&
    String(next.coreInvalidationRevision) === revisions.invalidationRevision
    ? next
    : lane;
};

/**
 * The publication of the lane at Core's current generation. The runner stages the seal it publishes next before
 * the Core commit and seals right after it; between the two, Core already holds the successor's generation and
 * revisions, so the lane serves the staged successor. Before the commit, after the seal, or when the successor names
 * other revisions, the sealed publication stands.
 */
const publishedLane = Effect.fnUntraced(function* publishedLane(lane: LaneRow, scope: OperationalScope) {
  const successor = Option.getOrUndefined(stagedSuccessor(lane));
  if (successor === undefined) {
    return lane;
  }
  const store = yield* Effect.serviceOption(CoreSearchProjectionStore);
  if (Option.isNone(store)) {
    return lane;
  }
  const generation = yield* discoveryProjectionUnit(lane).pipe(
    Effect.flatMap((unit) => store.value.readGeneration(unit, scope)),
    Effect.option,
  );
  if (
    Option.isNone(generation) ||
    !generation.value.coverageVerified ||
    generation.value.activeGenerationKey !== successor.generationKey ||
    generation.value.activeRevision !== String(successor.lane.coreActiveRevision) ||
    generation.value.invalidationRevision !== String(successor.lane.coreInvalidationRevision)
  ) {
    return lane;
  }
  return successor.lane;
});

/** The lane the selection names (by default the serving lane) of the key's own Tenant. */
const isSelectedLane = (lane: LaneRow, key: DiscoveryLaneKey, selection: LaneSelection | undefined): boolean =>
  lane.tenantId === key.tenantId &&
  lane.state === (selection?.expectedState ?? serving) &&
  (selection === undefined || lane.laneId === selection.laneId);

/** The audience of the slice the key resolved: the public Guest, or exactly the key's one company. */
const servedAudience = (key: DiscoveryLaneKey, marketId: ServedTuple['marketId']): DiscoveryGuest => {
  const tuple = {
    languageTag: key.languageTag,
    marketId,
    sellingLegalEntityId: key.sellingLegalEntityId,
    storefrontAppId: key.storefrontAppId,
    tenantId: key.tenantId,
  };
  return key.counterpartyId === undefined
    ? { ...tuple, channel: key.channel }
    : { ...tuple, channel: key.channel, counterpartyId: key.counterpartyId };
};

const NotServingStageSchema = Schema.Literals(['SliceMissing', 'LaneNotServing', 'LaneExpired']);
type NotServingStage = typeof NotServingStageSchema.Type;

/** The slice entry's lane as published at `published` (the lane row or its staged successor), checked at `now`. */
export const decodeServingEntry = (
  entry: Option.Option<DirectoryEntry>,
  key: DiscoveryLaneKey,
  now: DateTime.Utc,
  published: (lane: LaneRow) => LaneRow,
  selection?: LaneSelection,
): Result.Result<
  {
    readonly configurationGeneration: number;
    readonly groupUnits?: DiscoveryGroupPointers;
    readonly guest: DiscoveryGuest;
    readonly lane: ServingLane;
  },
  NotServingStage
> => {
  if (Option.isNone(entry)) {
    return Result.fail('SliceMissing');
  }
  const { configurationGeneration, sliceState } = entry.value;
  const marketId = key.marketId ?? Option.getOrUndefined(decodeMarketId(entry.value.marketId));
  if (
    marketId === undefined ||
    sliceState === retired ||
    entry.value.lane === null ||
    !isSelectedLane(entry.value.lane, key, selection)
  ) {
    return Result.fail('LaneNotServing');
  }
  const lane = published(entry.value.lane);
  const { coreActiveRevision, coreInvalidationRevision } = lane;
  if (
    !Schema.is(Schema.BigInt)(coreActiveRevision) ||
    coreActiveRevision < 0n ||
    !Schema.is(Schema.BigInt)(coreInvalidationRevision) ||
    coreInvalidationRevision < 0n
  ) {
    return Result.fail('LaneNotServing');
  }
  const interval = decodeInterval(lane);
  if (Option.isNone(interval)) {
    return Result.fail('LaneNotServing');
  }
  const { validFrom, validUntil } = interval.value;
  const releaseDeadline = Option.getOrNull(interval.value.releaseDeadline);
  if (
    DateTime.Order(now, validFrom) < 0 ||
    DateTime.Order(now, validUntil) >= 0 ||
    (releaseDeadline !== null && DateTime.Order(now, releaseDeadline) >= 0)
  ) {
    return Result.fail('LaneExpired');
  }
  const accepted = {
    configurationGeneration,
    guest: servedAudience(key, marketId),
    lane: {
      ...lane,
      coreActiveRevision: coreActiveRevision.toString(),
      coreInvalidationRevision: coreInvalidationRevision.toString(),
      releaseDeadline,
      validFrom,
      validUntil,
    } satisfies ServingLane,
  };
  return Result.succeed(
    entry.value.groupUnits === undefined ? accepted : { ...accepted, groupUnits: entry.value.groupUnits },
  );
};

const readLane = Effect.fn('CommerceSearch.readLane')(function* readLane(
  key: DiscoveryLaneKey,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
  selection?: LaneSelection,
) {
  const entry = yield* directory
    .lookup(key, selection)
    .pipe(Effect.catch((error) => queryUnavailable(scope, 'QueryProjectionUnavailable', error)));
  const published =
    Option.isSome(entry) && entry.value.lane !== null ? yield* publishedLane(entry.value.lane, scope) : undefined;
  const decoded = decodeServingEntry(entry, key, now, (lane) => published ?? lane, selection);
  return Result.isSuccess(decoded) ? decoded.success : yield* queryUnavailable(scope, decoded.failure);
});

export const readServingLane = (
  key: DiscoveryLaneKey,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
) => readLane(key, directory, scope, now);

export const readBoundLane = (
  guest: DiscoveryGuest,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
  laneId: string,
  expectedState: BoundLaneState,
) => readLane(guest, directory, scope, now, { expectedState, laneId });

const decodeMetricLayout = Schema.decodeUnknownOption(SliceMetricLayoutSchema, { onExcessProperty: 'error' });

/** Read the planned layout and verified alternatives only while the admitted serving pointer still holds. */
export const readPreviewProfile = Effect.fnUntraced(function* readPreviewProfile(
  tx: Pick<ScopedTransactionExecutor, 'scope' | 'select'>,
  scope: OperationalScope,
  { guest, lane }: DiscoveryContext,
) {
  if (
    tx.scope.tenantId !== guest.tenantId ||
    tx.scope.legalEntityId !== guest.sellingLegalEntityId ||
    scope.tenantId !== guest.tenantId ||
    scope.legalEntityId !== guest.sellingLegalEntityId ||
    storefrontEdgeRelay(scope)?.storefrontAppId !== guest.storefrontAppId ||
    lane.tenantId !== guest.tenantId ||
    lane.state !== serving
  ) {
    return yield* queryUnavailable(scope, 'QueryProjectionUnavailable');
  }
  const rows = yield* tx
    .select({
      candidate: {
        attributeRoleBindings: sliceLanes.attributeRoleBindings,
        laneId: sliceLanes.laneId,
        profileFingerprint: sliceLanes.profileFingerprint,
        releaseDeadline: sliceLanes.releaseDeadline,
        sliceId: sliceLanes.sliceId,
        state: sliceLanes.state,
        tenantId: sliceLanes.tenantId,
        validFrom: sliceLanes.validFrom,
        validUntil: sliceLanes.validUntil,
      },
      layout: sql<unknown>`${discoverySlices.plannedFrom} -> 'metricLayout'`,
    })
    .from(discoverySlices)
    .leftJoin(
      sliceLanes,
      and(
        eq(sliceLanes.tenantId, discoverySlices.tenantId),
        eq(sliceLanes.sliceId, discoverySlices.sliceId),
        eq(sliceLanes.state, 'VERIFIED'),
      ),
    )
    .where(
      and(
        eq(discoverySlices.tenantId, guest.tenantId),
        eq(discoverySlices.sliceId, lane.sliceId),
        eq(discoverySlices.servingLaneId, lane.laneId),
        ne(discoverySlices.state, retired),
        eq(discoverySlices.sellingLegalEntityId, guest.sellingLegalEntityId),
        eq(discoverySlices.storefrontAppId, guest.storefrontAppId),
        eq(discoverySlices.marketId, guest.marketId),
        eq(discoverySlices.languageTag, guest.languageTag),
        eq(discoverySlices.channel, guest.channel),
        sameAudience(guest),
      ),
    )
    .pipe(Effect.catch((error) => queryUnavailable(scope, 'QueryProjectionUnavailable', error)));
  const layout = decodeMetricLayout(rows[0]?.layout);
  if (Option.isNone(layout)) {
    return yield* queryUnavailable(scope, 'QueryProjectionUnavailable');
  }
  const now = yield* readNow;
  const candidates = rows.flatMap(({ candidate }) => {
    if (candidate === null) {
      return [];
    }
    const interval = decodeInterval(candidate);
    if (Option.isNone(interval)) {
      return [];
    }
    const { attributeRoleBindings, laneId, profileFingerprint, sliceId, state, tenantId } = candidate;
    const { releaseDeadline, validFrom, validUntil } = interval.value;
    if (
      DateTime.Order(now, validFrom) < 0 ||
      DateTime.Order(now, validUntil) >= 0 ||
      (Option.isSome(releaseDeadline) && DateTime.Order(now, releaseDeadline.value) >= 0)
    ) {
      return [];
    }
    return [
      {
        attributeRoleBindings,
        laneId,
        profileFingerprint,
        releaseDeadline: Option.getOrNull(releaseDeadline),
        sliceId,
        state,
        tenantId,
        validFrom,
        validUntil,
      },
    ];
  });
  return { candidates, metrics: layout.value.metrics };
});
