import { GuestCoverageSetIdSchema, GuestCoverageSliceSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchAttributeDefinitionRefSchema } from '@app/catalog-selection-contracts/catalog-search-member';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import type {
  CoreSearchProjectionRegistration,
  CoreSearchProjectionUnit,
  CoreSearchStructuredProfile,
} from '@app/core-runtime';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalScope } from '@app/core-runtime/search/lexical/contracts';
import {
  coreSearchStableDigest,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { DateTime, Effect, Option, Schema } from 'effect';

import type { CommerceSearchCapabilities } from '../../capabilities/registry.ts';
import { FacetMappingOptionsSchema, facetMappingBinding } from '../../facets/evidence.ts';
import { BusinessDefaultsCatalog } from '../../configuration/policy/defaults.ts';
import { resolveEffectivePolicy } from '../../configuration/policy/effective.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../configuration/policy/profile.ts';
import { validateMerchandising } from '../../configuration/merchandising/rules.ts';
import type { MerchandisingRule } from '../../../shared/configuration/merchandising.ts';
import { MerchandisingSectionSchema } from '../../../shared/configuration/merchandising.ts';
import { OptionsSectionSchema } from '../../configuration/policy/schema.ts';
import type { SearchOptions } from '../../configuration/policy/schema.ts';
import type { ClaimedDiscoveryRun } from '../run/rebuild.ts';
import { DiscoveryLaneIdSchema, DiscoverySliceBasisKeySchema } from '../run/run-state.ts';
import { coverageSliceOf } from '../slice/coverage.ts';
import type { DiscoveryCoverageSlice } from '../slice/coverage.ts';
import { DiscoverySliceCounterpartyIdSchema } from '../slice/identity.ts';

const strict = { onExcessProperty: 'error' } as const;
const unavailable = (reason: string, cause?: unknown) =>
  new CoreSearchProjectionUnavailable({ cause, code: 'core_search_projection_unavailable', reason });

/** The run ID of a claim; it is also the Assortment build ID of the run. */
export const DiscoveryRunIdSchema = Schema.String.pipe(Schema.brand('ProjectionRunId'));
export const DiscoveryGenerationKeySchema = Schema.String.pipe(Schema.brand('DiscoveryGenerationKey'));
export const DiscoverySliceIdSchema = Schema.String.pipe(Schema.brand('DiscoverySliceId'));
const ConfigurationRevisionIdSchema = Schema.String.pipe(Schema.brand('ConfigurationRevisionId'));
const { marketId: MarketIdSchema, storefrontAppId: StorefrontAppIdSchema } = GuestCoverageSliceSchema.fields;

const LaneWorkRunSchema = Schema.Struct({
  generationKey: DiscoveryGenerationKeySchema,
  rebuildVersion: Schema.String,
  runId: DiscoveryRunIdSchema,
});
export type LaneWorkRun = typeof LaneWorkRunSchema.Type;

const LaneWorkLaneSchema = Schema.Struct({
  attributeRoleBindings: Schema.Record(Schema.String, Schema.String),
  catalogBasis: Schema.OptionFromNullOr(CatalogSearchBasisSchema),
  coreActiveRevision: Schema.OptionFromNullOr(Schema.String),
  coreInvalidationRevision: Schema.OptionFromNullOr(Schema.String),
  coverageDigest: Schema.OptionFromNullOr(Schema.String),
  coverageSetId: Schema.OptionFromNullOr(GuestCoverageSetIdSchema),
  laneId: DiscoveryLaneIdSchema,
  profileFingerprint: Schema.String,
  run: Schema.OptionFromNullOr(LaneWorkRunSchema),
  sealRevision: Schema.String,
  sliceBasisKey: Schema.OptionFromNullOr(DiscoverySliceBasisKeySchema),
  state: Schema.Literals(['REQUESTED', 'VERIFIED', 'SERVING']),
  validFromMs: Schema.OptionFromNullOr(Schema.String),
  validUntilMs: Schema.OptionFromNullOr(Schema.String),
});
export type LaneWorkLane = typeof LaneWorkLaneSchema.Type;

const LaneWorkSliceSchema = Schema.Struct({
  channel: Schema.Literals(['B2C', 'B2B']),
  /** The one company a B2B slice is sealed for; none for the Guest slice. */
  counterpartyId: Schema.OptionFromNullOr(DiscoverySliceCounterpartyIdSchema),
  lanes: Schema.Array(LaneWorkLaneSchema),
  languageTag: Schema.String,
  marketId: MarketIdSchema,
  servingLaneId: Schema.OptionFromNullOr(DiscoveryLaneIdSchema),
  sliceId: DiscoverySliceIdSchema,
  state: Schema.Literals(['PLANNED', 'BUILDING', 'ACTIVE']),
  storefrontAppId: StorefrontAppIdSchema,
  /** The Storefront Registry registration the slice's owner basis names; none until the runner recorded one. */
  storefrontApplicationId: Schema.OptionFromNullOr(Schema.String),
});
export type LaneWorkSlice = typeof LaneWorkSliceSchema.Type;

/** The seller's lane work as `readLaneWork` returns it under the held runner row. */
export const LaneWorkSchema = Schema.Struct({
  activeGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  configuration: Schema.OptionFromNullOr(
    Schema.Struct({
      businessDefaultsVersion: Schema.String,
      merchandising: Schema.toEncoded(MerchandisingSectionSchema),
      options: Schema.toEncoded(OptionsSectionSchema),
      revisionId: ConfigurationRevisionIdSchema,
    }),
  ),
  initialDefaultsVersion: Schema.OptionFromNullOr(Schema.String),
  slices: Schema.Array(LaneWorkSliceSchema),
});
export type LaneWork = typeof LaneWorkSchema.Type;

export const decodeLaneWork = (work: Schema.Json) =>
  Schema.decodeUnknownEffect(
    LaneWorkSchema,
    strict,
  )(work).pipe(Effect.mapError((cause) => unavailable('Discovery lane work is outside its contract', cause)));

const emptyOptionsSection = { layers: [], schemaVersion: 1 } as const;

/** The active options of the Tenant, the pinned defaults before the first activation; as the query reads them. */
export const effectiveOptions = Effect.fn('CommerceSearch.laneEffectiveOptions')(function* effectiveOptions(
  work: LaneWork,
  scope: { readonly languageTag: string; readonly storefrontAppId: string; readonly tenantId: string },
) {
  const configuration = Option.getOrUndefined(work.configuration);
  if (work.activeGeneration > 0 && configuration === undefined) {
    return yield* unavailable('The active search configuration revision is missing');
  }
  const businessDefaults = BusinessDefaultsCatalog.documents.get(
    configuration?.businessDefaultsVersion ??
      Option.getOrElse(work.initialDefaultsVersion, () => BusinessDefaultsCatalog.currentVersion),
  );
  if (businessDefaults === undefined) {
    return yield* unavailable('The active search configuration pins unknown business defaults');
  }
  const active = work.activeGeneration === 0 ? undefined : configuration;
  const policy = yield* resolveEffectivePolicy({
    businessDefaults,
    revisionId: active?.revisionId ?? businessDefaults.version,
    scope,
    section: active?.options ?? emptyOptionsSection,
  }).pipe(Effect.mapError((cause) => unavailable('The effective search options are invalid', cause)));
  return policy.options;
});

const isBuiltInFacetEnabled = (options: SearchOptions, kind: 'BRAND' | 'CATEGORY' | 'VARIANT_AXES') =>
  options.facetSelections.some((selection) => selection.enabled && selection.key.kind === kind);

export const facetOptionsOf = (options: SearchOptions) =>
  Schema.decodeUnknownEffect(
    FacetMappingOptionsSchema,
    strict,
  )({
    attributes: options.facetSelections.flatMap(({ enabled, key }) =>
      enabled && 'definitionRef' in key && key.kind === 'DESCRIPTIVE_ATTRIBUTE'
        ? [{ definitionRef: key.definitionRef, kind: 'attribute' }]
        : [],
    ),
    axes: options.facetSelections.flatMap(({ enabled, key }) =>
      'definitionRef' in key && key.kind === 'VARIANT_AXIS' ? [{ definitionRef: key.definitionRef, enabled }] : [],
    ),
    brand: isBuiltInFacetEnabled(options, 'BRAND'),
    categories: isBuiltInFacetEnabled(options, 'CATEGORY'),
    variantAxes: isBuiltInFacetEnabled(options, 'VARIANT_AXES'),
  }).pipe(Effect.mapError((cause) => unavailable('The facet options cannot map discovery documents', cause)));

/** The document layout is independent of the lexical profile; upgrading it must not block ordinary reads. */
export const laneFacetBinding = (work: LaneWork, slice: LaneWorkSlice, tenantId: string) =>
  effectiveOptions(work, { languageTag: slice.languageTag, storefrontAppId: slice.storefrontAppId, tenantId }).pipe(
    Effect.flatMap(facetOptionsOf),
    Effect.map(facetMappingBinding),
  );

const enabledAttributeFields = (options: SearchOptions) =>
  options.fields.flatMap(({ enabled, key }) => (enabled && key.kind === 'ATTRIBUTE' ? [key] : []));

type Structured = NonNullable<CoreSearchProjectionRegistration['structured']>;

/** Everything a lane of one slice indexes under the Tenant's active configuration, before a lane is chosen. */
export interface LaneDescriptor {
  readonly analyzerIdentity: string;
  readonly attributeRoleBindings: Readonly<Record<string, string>>;
  readonly configurationGeneration: number;
  readonly document: Omit<ClaimedDiscoveryRun['document'], 'binding'>;
  readonly profileFingerprint: string;
  /** The Assortment coverage slice the lane is sealed for: the Guest slice or exactly one company's. */
  readonly slice: DiscoveryCoverageSlice;
  /** The registration's structured declaration, bound to exactly this lane's projection unit. */
  readonly structuredFor: (laneId: string) => Structured;
}

const boundTo =
  <A>(tenantId: string, laneId: string, value: A) =>
  (unit: CoreSearchProjectionUnit) =>
    unit.tenantId === tenantId && unit.projection.sliceKey === laneId ? value : undefined;

/** The structured declaration of exactly one lane: its profile and lexical scope, bound to its projection unit. */
export const laneStructured = (
  { laneId, tenantId }: { readonly laneId: string; readonly tenantId: string },
  profile: CoreSearchStructuredProfile,
  lexicalScope: LexicalScope,
): Structured => ({
  lexicalScope: boundTo(tenantId, laneId, lexicalScope),
  profile: boundTo(tenantId, laneId, profile),
});

/** The lexical scope of a storefront's discovery lanes in one language. */
export const discoveryLexicalScope = (input: {
  readonly language: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}) =>
  Schema.decodeUnknownEffect(
    LexicalScopeSchema,
    strict,
  )({
    actualLanguage: input.language,
    consumer: 'commerce-search',
    storefrontId: input.storefrontAppId,
    tenantId: input.tenantId,
  });

/** Future schedule edges of rules that can apply to one lane's storefront and exact language. */
const merchandisingReleaseHorizons = ({
  languageTag,
  now,
  rules,
}: {
  readonly languageTag: string;
  readonly now: number;
  readonly rules: readonly MerchandisingRule[];
}): readonly DateTime.Utc[] => {
  const edges = new Set<number>();
  for (const rule of rules) {
    if (rule.condition !== undefined && rule.condition.languageTag !== languageTag) {
      continue;
    }
    for (const edge of [rule.startsAt, rule.endsAt]) {
      if (edge !== undefined && edge > now) {
        edges.add(edge);
      }
    }
  }
  return [...edges].toSorted((left, right) => left - right).map((edge) => DateTime.makeUnsafe(edge));
};

/**
 * The release horizons of one active lane configuration: future merchandising schedule edges applicable to the
 * lane's storefront and language. Absence of an active configuration means no rules; a missing or invalid active
 * configuration is unavailable, never an empty horizon.
 */
export const laneMerchandisingHorizons = Effect.fn('CommerceSearch.laneMerchandisingHorizons')(function* horizons({
  now,
  slice,
  tenantId,
  work,
}: {
  readonly now: number;
  readonly slice: Pick<DiscoveryCoverageSlice, 'languageTag' | 'storefrontAppId'>;
  readonly tenantId: string;
  readonly work: LaneWork;
}) {
  if (work.activeGeneration === 0) {
    return [];
  }
  const configuration = Option.getOrUndefined(work.configuration);
  if (configuration === undefined) {
    return yield* unavailable('The active search configuration revision is missing');
  }
  const rules = configuration.merchandising.layers.flatMap((layer) =>
    layer.kind === 'TENANT' || layer.storefrontAppId === slice.storefrontAppId ? layer.rules : [],
  );
  const validated = yield* validateMerchandising({ rules, tenantId }).pipe(
    Effect.mapError((cause) => unavailable('The active merchandising configuration is invalid', cause)),
  );
  return merchandisingReleaseHorizons({ languageTag: slice.languageTag, now, rules: validated.rules });
});

/**
 * Derive the index-time descriptor of a slice exactly as the storefront query validates it: the same profile
 * builder, analyzer evidence, metric layout (none is installed) and attribute role bindings.
 */
export const resolveLaneDescriptor = Effect.fn('CommerceSearch.resolveLaneDescriptor')(function* resolve(
  capabilities: CommerceSearchCapabilities['Service'],
  target: { readonly slice: LaneWorkSlice; readonly tenantId: string; readonly work: LaneWork },
) {
  const { slice, tenantId, work } = target;
  const scope = { languageTag: slice.languageTag, storefrontAppId: slice.storefrontAppId, tenantId };
  const options = yield* effectiveOptions(work, scope);
  const analyzer = Option.getOrUndefined(capabilities.scopeEvidence(scope))?.profileAnalyzer;
  const [language] = slice.languageTag.split('-');
  if (analyzer === undefined || (language !== 'cs' && language !== 'en')) {
    return yield* unavailable('The slice language has no discovery analyzer');
  }
  const [profile, lexicalScope] = yield* Effect.all(
    [
      discoveryStructuredProfile({
        analyzer,
        group: 'PRODUCTS',
        language,
        metrics: [],
        options,
      }).pipe(Effect.mapError((cause) => unavailable('The discovery profile is invalid', cause))),
      discoveryLexicalScope({ language, storefrontAppId: slice.storefrontAppId, tenantId }).pipe(
        Effect.mapError((cause) => unavailable('The discovery lexical scope is invalid', cause)),
      ),
    ],
    { concurrency: 2 },
  );
  const attributes = enabledAttributeFields(options);
  const lexicalAttributeRefs = yield* Schema.decodeUnknownEffect(
    Schema.Array(CatalogSearchAttributeDefinitionRefSchema),
    strict,
  )(attributes.map(({ definitionRef }) => definitionRef)).pipe(
    Effect.mapError((cause) => unavailable('The attribute fields cannot be indexed', cause)),
  );
  const coverageSlice = yield* coverageSliceOf({
    ...slice,
    counterpartyId: Option.getOrNull(slice.counterpartyId),
  }).pipe(Effect.mapError((cause) => unavailable('The stored slice is not a coverage slice', cause)));
  if (coverageSlice.channel !== slice.channel) {
    return yield* unavailable('The stored slice names a company on another channel');
  }
  const facetOptions = yield* facetOptionsOf(options);
  const facetDictionaryBinding = facetMappingBinding(facetOptions);
  return {
    analyzerIdentity: analyzer.kind === 'morphology' ? coreSearchStableDigest(analyzer.identity) : analyzer.kind,
    attributeRoleBindings: Object.fromEntries(
      attributes.map((key) => [discoveryFieldRole(key), key.definitionRef.resourceId]),
    ),
    configurationGeneration: work.activeGeneration,
    document: { facetOptions, lexicalAttributeRefs },
    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
    slice: coverageSlice,
    structuredFor: (laneId) => ({
      ...laneStructured({ laneId, tenantId }, profile, lexicalScope),
      facetDictionaryBinding,
    }),
  } satisfies LaneDescriptor;
});
