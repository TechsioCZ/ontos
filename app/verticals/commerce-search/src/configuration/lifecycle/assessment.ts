import type { MorphologyIdentity } from '@app/core-runtime/search/lexical/contracts';
import { compareCoreSearchText, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Effect, Schema } from 'effect';
import type { Option } from 'effect';

import type { ConfigurationScope, ConfigurationTarget } from '../../../shared/configuration/policy.ts';
import {
  CATALOG_USE_NOT_GRANTED,
  INVALID_LEXICON,
  INVALID_MERCHANDISING,
  INVALID_OPTIONS,
  NO_ACTIVE_SLICE,
} from '../../../shared/configuration/validation-codes.ts';
import { capabilitiesRevisionOf } from '../../capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../../shared/configuration/capabilities.ts';
import { validateCapabilityRequirements } from '../../capabilities/validation.ts';
import { groupUnitsOfOptions } from '../../projection/groups/units.ts';
import type { DesiredGroupUnit } from '../../projection/groups/units.ts';
import type { ContentPageChoice } from '../../projection/groups/page-choice.ts';
import type { DiscoveryMetricBindings } from '../../query/order.ts';
import { LEXICON_PARSE_OPTIONS, LexiconSectionSchema, resolveEffectiveLexicon } from '../lexicon/rules.ts';
import type { LexiconLayer } from '../lexicon/rules.ts';
import { validateLexiconRules } from '../lexicon/validate.ts';
import type { LexiconBoundsSchema } from '../lexicon/validate.ts';
import { validateMerchandising } from '../merchandising/rules.ts';
import {
  EffectivePolicyInvalid,
  effectiveCapabilityRequirements,
  resolveEffectivePolicy,
} from '../policy/effective.ts';
import type { CatalogUseRequirement, EffectivePolicy, ResolveEffectivePolicyInput } from '../policy/effective.ts';
import { discoveryFieldRole, discoveryProfileFingerprint } from '../policy/profile.ts';
import type { DiscoveryProfileInput } from '../policy/profile.ts';
import {
  ACTIVE,
  BLOCKED,
  DRAFT,
  GROUP_GENERATION_REQUIRED,
  HISTORY,
  PROFILE_GENERATION_REQUIRED,
  READY,
  ReadinessSliceStateSchema,
  VALIDATED,
} from './contracts.ts';
import type {
  ReadinessAnalyzerSchema,
  ReadinessBasis,
  ReadinessLaneIdSchema,
  ReadinessSliceIdSchema,
  ReadinessProblemCode,
  ReadinessWarningCode,
  BUILDING,
  PLANNED,
} from './contracts.ts';
import type { ConfigurationGroupUnit } from './lane-routines.ts';

const RETIRED = 'RETIRED';
const PRODUCTS = 'PRODUCTS';
const RETIRE = 'RETIRE';
const VERIFIED = 'VERIFIED';
const SERVING = 'SERVING';

type SliceId = typeof ReadinessSliceIdSchema.Type;
type LaneId = typeof ReadinessLaneIdSchema.Type;
type AttributeRoleBindings = Readonly<Record<string, string>>;
interface Lane {
  readonly attributeRoleBindings: AttributeRoleBindings | null;
  readonly laneId: LaneId;
  readonly profileFingerprint: string;
  readonly state: typeof VERIFIED | typeof SERVING;
}
interface Slice {
  /** Only lanes whose seals the caller has verified against current owner evidence. */
  readonly currentLanes: readonly Lane[];
  /** The live group units of the slice's seller, storefront and language. */
  readonly groupUnits: readonly ConfigurationGroupUnit[];
  readonly metricBindings: DiscoveryMetricBindings;
  readonly metrics: DiscoveryProfileInput['metrics'];
  /** The slice's Content page choice: its channel and the registration its owner basis names, once recorded. */
  readonly pageChoice: Option.Option<ContentPageChoice>;
  readonly servingLaneId: LaneId | null;
  readonly sliceId: SliceId;
  readonly state: typeof ACTIVE | typeof BUILDING | typeof PLANNED | typeof RETIRED;
}
interface ScopeEvidence {
  readonly analyzer: typeof ReadinessAnalyzerSchema.Type;
  readonly catalog?: {
    readonly grants: readonly Pick<CatalogUseRequirement, 'key' | 'use'>[];
    readonly protectedIdentityTerms: readonly string[];
    readonly revision: string;
  };
  readonly merchandisingRules: unknown;
  readonly morphologyIdentity?: MorphologyIdentity;
  readonly profileAnalyzer: DiscoveryProfileInput['analyzer'];
  readonly scope: Omit<ConfigurationScope, 'tenantId'>;
  readonly slices: readonly Slice[];
}
export interface ProfileLaneRequest {
  readonly attributeRoleBindings: AttributeRoleBindings;
  readonly profileFingerprint: string;
  readonly sliceId: SliceId;
}
/** A group unit the candidate needs for the seller, storefront and language of a slice: requested or held. */
export interface GroupUnitRequest {
  readonly sliceId: SliceId;
  readonly unit: DesiredGroupUnit;
}
const unitKeys = { CATEGORIES: 'categoryUnitId', CONTENT: 'contentUnitId' } as const;

/**
 * The serving group units a slice points at under the candidate, one per group the candidate answers for the slice's
 * storefront and language; a group whose unit of the candidate's profile does not serve yet is missing (D26 section
 * 4: a configuration is ready for a storefront only once its group units serve).
 */
const sliceGroupUnits = (wanted: readonly DesiredGroupUnit[], slice: Slice | undefined) => {
  const served: Partial<Record<(typeof unitKeys)[keyof typeof unitKeys], ConfigurationGroupUnit['unitId']>> = {};
  const missing: DesiredGroupUnit[] = [];
  for (const unit of wanted) {
    const serving = slice?.groupUnits.find(
      (candidate) =>
        candidate.group === unit.group &&
        candidate.profileFingerprint === unit.profileFingerprint &&
        candidate.state === SERVING,
    );
    if (serving === undefined) {
      missing.push(unit);
    } else {
      served[unitKeys[unit.group]] = serving.unitId;
    }
  }
  return { missing, served };
};
const bySliceId = (left: Slice, right: Slice): number => compareCoreSearchText(left.sliceId, right.sliceId);
const liveSlices = (slices: readonly Slice[]) =>
  slices
    .flatMap(({ state, ...slice }) => (Schema.is(ReadinessSliceStateSchema)(state) ? [{ ...slice, state }] : []))
    .toSorted(bySliceId);

/** A short role's Core fingerprint never substitutes for the full, tenant-local definition UUID. */
export const requiredProfileLanes = Effect.fn('CommerceSearch.requiredProfileLanes')(function* requiredProfileLanes({
  options,
  scope,
}: {
  readonly options: DiscoveryProfileInput['options'];
  readonly scope: ScopeEvidence;
}) {
  const [language] = scope.scope.languageTag.split('-');
  const { morphologyIdentity, profileAnalyzer } = scope;
  if (
    (language !== 'cs' && language !== 'en') ||
    (language === 'cs' &&
      options.morphologyEnabled &&
      (morphologyIdentity === undefined ||
        profileAnalyzer.kind !== 'morphology' ||
        coreSearchStableJson(profileAnalyzer.identity) !== coreSearchStableJson(morphologyIdentity)))
  ) {
    return yield* new EffectivePolicyInvalid({ reason: 'INVALID_EFFECTIVE_OPTIONS' });
  }
  const slices = liveSlices(scope.slices);
  // An explicit price order of a priced Retail answer is ordered by that customer's released prices. Only a default
  // price order serves every question, Guests included, and so needs the shared price metric of each lane.
  const needsPrice = options.defaultSort === 'PRICE_ASC' || options.defaultSort === 'PRICE_DESC';
  if (
    needsPrice &&
    slices.some(({ metricBindings: { price }, metrics }) => price === undefined || !metrics.includes(price))
  ) {
    return yield* new EffectivePolicyInvalid({ reason: 'INVALID_EFFECTIVE_OPTIONS' });
  }
  const attributeRoleBindings = Object.fromEntries(
    options.fields.flatMap(({ enabled, key }) =>
      enabled && key.kind === 'ATTRIBUTE' ? [[discoveryFieldRole(key), key.definitionRef.resourceId]] : [],
    ),
  );
  const bindings = coreSearchStableJson(attributeRoleBindings);
  return yield* Effect.forEach(
    slices,
    (slice) =>
      discoveryProfileFingerprint({
        analyzer: scope.profileAnalyzer,
        group: PRODUCTS,
        language,
        metrics: slice.metrics,
        options,
      }).pipe(
        Effect.map((profileFingerprint) => {
          const [lane] = slice.currentLanes
            .filter(
              (candidate) =>
                (candidate.state === VERIFIED || candidate.laneId === slice.servingLaneId) &&
                candidate.profileFingerprint === profileFingerprint &&
                candidate.attributeRoleBindings !== null &&
                coreSearchStableJson(candidate.attributeRoleBindings) === bindings,
            )
            .toSorted(
              (left, right) =>
                Number(right.laneId === slice.servingLaneId) - Number(left.laneId === slice.servingLaneId) ||
                compareCoreSearchText(left.laneId, right.laneId),
            );
          const basis = {
            ...(lane === undefined
              ? { request: { attributeRoleBindings, profileFingerprint, sliceId: slice.sliceId } }
              : { lane: { laneId: lane.laneId } }),
            profileFingerprint,
            sliceId: slice.sliceId,
            state: slice.state,
          } as const;
          // The profile identifies the list of metric keys, not which key the price sort reads.
          return needsPrice && slice.metricBindings.price !== undefined
            ? { ...basis, priceMetric: slice.metricBindings.price }
            : basis;
        }),
      ),
    { concurrency: 1 },
  );
});

export interface AssessConfigurationReadinessInput {
  readonly capabilities: CommerceSearchCapabilityStates;
  readonly lexiconBounds: typeof LexiconBoundsSchema.Encoded;
  readonly lexiconSection: unknown;
  readonly policy: Omit<ResolveEffectivePolicyInput, 'scope'>;
  readonly retiredRuleIds: readonly string[];
  readonly retirementRevision: string;
  /** Complete fenced scope inventory for this tenant, not a caller-declared subset. */
  readonly scopes: readonly ScopeEvidence[];
  readonly target: ConfigurationTarget;
  readonly tenantId: ConfigurationScope['tenantId'];
}
const belongsToTarget = (layer: LexiconLayer, target: ConfigurationTarget): boolean =>
  target.kind === 'TENANT'
    ? !('storefrontAppId' in layer)
    : 'storefrontAppId' in layer && layer.storefrontAppId === target.storefrontAppId;

/**
 * A matching physical profile does not authorize Catalog uses or prove a capability is installed. A revision to
 * activate is also refused for the shapes no revision may newly go live with; the active revision is judged only on
 * what serving it needs, so a shape refused later never takes down what already serves.
 */
export const effectivePolicyProblems = Effect.fnUntraced(function* effectivePolicyProblems(
  policy: EffectivePolicy,
  capabilities: CommerceSearchCapabilityStates,
  catalog: ScopeEvidence['catalog'],
  purpose: 'ACTIVATE' | 'SERVE',
) {
  const requirements = yield* effectiveCapabilityRequirements(policy);
  const installation = validateCapabilityRequirements(capabilities, requirements.requirements);
  const problems: ReadinessProblemCode[] = [
    ...requirements.problems,
    ...(purpose === 'ACTIVATE' ? requirements.activationProblems : []),
    ...(installation.outcome === BLOCKED ? installation.problems : []),
  ].map(({ code }) => code);
  // The storefront executor is lexical only. Installing individual adapters does not install a semantic read path.
  if (policy.options.semanticEnabled) {
    problems.push('CAPABILITY_NOT_INSTALLED');
  }
  if (
    requirements.catalogUses.some(
      ({ key, use }) =>
        catalog?.grants.some(
          (grant) => grant.use === use && coreSearchStableJson(grant.key) === coreSearchStableJson(key),
        ) !== true,
    )
  ) {
    problems.push(CATALOG_USE_NOT_GRANTED);
  }
  return problems;
});

const assessScope = Effect.fn('CommerceSearch.assessScope')(function* assessScope(
  input: AssessConfigurationReadinessInput,
  evidence: ScopeEvidence,
  lexicon: typeof LexiconSectionSchema.Type | null,
  problems: Set<ReadinessProblemCode>,
  requests: { readonly groups: GroupUnitRequest[]; readonly lanes: ProfileLaneRequest[] },
) {
  const scope = { ...evidence.scope, tenantId: input.tenantId };
  if (!evidence.slices.some(({ state }) => state === ACTIVE)) {
    problems.add(NO_ACTIVE_SLICE);
  }
  if (lexicon !== null) {
    yield* resolveEffectiveLexicon({
      layers: lexicon.layers,
      retiredRuleIds: input.retiredRuleIds,
      scope,
    }).pipe(
      Effect.flatMap((rules) => {
        if (rules.length === 0) {
          return Effect.void;
        }
        return Effect.gen(function* checkLexiconRules() {
          if (evidence.catalog === undefined) {
            problems.add(CATALOG_USE_NOT_GRANTED);
          }
          // Without catalog evidence this checks only rule structure; success cannot clear the owner-evidence block.
          yield* validateLexiconRules({
            bounds: input.lexiconBounds,
            protectedIdentityTerms: evidence.catalog?.protectedIdentityTerms ?? [],
            rules,
          });
        });
      }),
      Effect.catchTag('LexiconInvalid', () =>
        Effect.sync(() => {
          problems.add(INVALID_LEXICON);
        }),
      ),
    );
  }
  yield* validateMerchandising({ rules: evidence.merchandisingRules, tenantId: input.tenantId }).pipe(
    Effect.catchTag('MerchandisingRejected', () =>
      Effect.sync(() => {
        problems.add(INVALID_MERCHANDISING);
      }),
    ),
  );
  const policy = yield* resolveEffectivePolicy({ ...input.policy, scope }).pipe(
    Effect.catchTag('EffectivePolicyInvalid', () => Effect.succeed(null)),
  );
  const slices = liveSlices(evidence.slices).map(({ sliceId, state }) => ({ sliceId, state }));
  const scopeBasis = {
    analyzer: evidence.analyzer,
    languageTag: scope.languageTag,
    storefrontAppId: scope.storefrontAppId,
  };
  const basis =
    evidence.catalog === undefined ? scopeBasis : { ...scopeBasis, catalogRevision: evidence.catalog.revision };
  if (policy === null) {
    problems.add(INVALID_OPTIONS);
    return { ...basis, slices };
  }
  const policyProblems = yield* effectivePolicyProblems(policy, input.capabilities, evidence.catalog, 'ACTIVATE');
  for (const code of policyProblems) {
    problems.add(code);
  }
  const lanes = yield* requiredProfileLanes({ options: policy.options, scope: evidence }).pipe(
    Effect.catchTag('EffectivePolicyInvalid', () => Effect.succeed(null)),
  );
  // A policy that cannot go live (an unmatchable group, a missing capability) needs no group unit. Each slice needs the
  // Content unit of its own page choice; a slice whose registration is not recorded yet has none to wait for.
  const wantedOf = (slice: Slice | undefined) =>
    policyProblems.length > 0 || slice === undefined
      ? Effect.succeed([])
      : groupUnitsOfOptions({
          analyzer: evidence.profileAnalyzer,
          installed: input.capabilities,
          options: policy.options,
          pageChoice: slice.pageChoice,
          scope: evidence.scope,
        });
  const evidenceOf = (sliceId: string) => evidence.slices.find((candidate) => candidate.sliceId === sliceId);
  const wantedBySlice = yield* Effect.forEach(lanes ?? [], ({ sliceId }) => wantedOf(evidenceOf(sliceId)), {
    concurrency: 1,
  }).pipe(Effect.catchTag('CoreSearchProjectionUnavailable', () => Effect.succeed(null)));
  if (lanes === null || wantedBySlice === null) {
    problems.add(INVALID_OPTIONS);
    return { ...basis, slices };
  }
  return {
    ...basis,
    slices: lanes.map(({ sliceId, ...lane }, index) => {
      const wanted = wantedBySlice[index] ?? [];
      const units = sliceGroupUnits(wanted, evidenceOf(sliceId));
      if (units.missing.length > 0) {
        problems.add(GROUP_GENERATION_REQUIRED);
      }
      // Every unit the candidate needs is requested or held, serving or not, so the runner keeps it until activation.
      requests.groups.push(...wanted.map((unit) => ({ sliceId, unit })));
      if ('request' in lane) {
        const { request, ...slice } = lane;
        problems.add(PROFILE_GENERATION_REQUIRED);
        requests.lanes.push(request);
        return { ...slice, ...units.served, sliceId };
      }
      return { ...lane, ...units.served, sliceId };
    }),
  };
});

export const assessConfigurationReadiness = Effect.fn('CommerceSearch.assessConfigurationReadiness')(
  function* assessConfigurationReadiness(input: AssessConfigurationReadinessInput) {
    const problems = new Set<ReadinessProblemCode>();
    const warnings: readonly ReadinessWarningCode[] = [];
    const affected = input.scopes
      .filter(
        ({ scope, slices }) =>
          (input.target.kind === 'TENANT' || input.target.storefrontAppId === scope.storefrontAppId) &&
          slices.some(({ state }) => state !== RETIRED),
      )
      .toSorted(
        (left, right) =>
          compareCoreSearchText(left.scope.storefrontAppId, right.scope.storefrontAppId) ||
          compareCoreSearchText(left.scope.languageTag, right.scope.languageTag),
      );
    if (affected.length === 0) {
      problems.add(NO_ACTIVE_SLICE);
    }
    const lexicon = yield* Schema.decodeUnknownEffect(
      LexiconSectionSchema,
      LEXICON_PARSE_OPTIONS,
    )(input.lexiconSection).pipe(Effect.catchTag('SchemaError', () => Effect.succeed(null)));
    const recorded = new Set(input.retiredRuleIds);
    const newRetirements = (layer: LexiconLayer) =>
      layer.changes.flatMap((change) =>
        change.kind === RETIRE && !recorded.has(change.ruleId) ? [change.ruleId] : [],
      );
    if (
      lexicon === null ||
      lexicon.layers.some((layer) => !belongsToTarget(layer, input.target) && newRetirements(layer).length > 0)
    ) {
      problems.add(INVALID_LEXICON);
    }
    const groupRequests: GroupUnitRequest[] = [];
    const laneRequests: ProfileLaneRequest[] = [];
    const requests = { groups: groupRequests, lanes: laneRequests };
    const scopes = yield* Effect.forEach(
      affected,
      (evidence) => assessScope(input, evidence, lexicon, problems, requests),
      { concurrency: 1 },
    );
    const [first, ...rest] = [...problems].toSorted(compareCoreSearchText);
    return {
      basis: {
        capabilitiesRevision: capabilitiesRevisionOf(input.capabilities),
        retirementRevision: input.retirementRevision,
        scopes,
      } satisfies ReadinessBasis,
      groupRequests: requests.groups,
      laneRequests: requests.lanes,
      ...(first === undefined
        ? { outcome: READY, problems: [] as const }
        : { outcome: BLOCKED, problems: [first, ...rest] as const }),
      targetRetirementIds:
        first === undefined && lexicon !== null
          ? [
              ...new Set(
                lexicon.layers.flatMap((layer) => (belongsToTarget(layer, input.target) ? newRetirements(layer) : [])),
              ),
            ].toSorted(compareCoreSearchText)
          : [],
      warnings,
    };
  },
);

/** Rows must be scoped to one head; latest validation is selected by the repository. States can coexist. */
export const deriveConfigurationLifecycle = ({
  activations,
  currentBasisFingerprint,
  head,
  latestValidation,
  revision,
}: {
  readonly activations: readonly { readonly generation: number; readonly revisionId: string }[];
  readonly currentBasisFingerprint?: string;
  readonly head: { readonly activeGeneration: number; readonly draftVersion: number };
  readonly latestValidation?: {
    readonly basisFingerprint: string;
    readonly observedGeneration: number;
    readonly outcome: string;
    readonly revisionFingerprint: string;
    readonly revisionId: string;
  };
  readonly revision: { readonly fingerprint: string; readonly revisionId: string; readonly revisionNumber: number };
}) => {
  const validated =
    latestValidation?.revisionId === revision.revisionId &&
    latestValidation.revisionFingerprint === revision.fingerprint;
  return [
    ...(revision.revisionNumber === head.draftVersion ? [DRAFT] : []),
    ...(validated ? [VALIDATED] : []),
    ...(validated &&
    latestValidation.outcome === READY &&
    latestValidation.observedGeneration === head.activeGeneration &&
    latestValidation.basisFingerprint === currentBasisFingerprint
      ? [READY]
      : []),
    ...(activations.some((row) => row.revisionId === revision.revisionId && row.generation === head.activeGeneration)
      ? [ACTIVE]
      : []),
    ...(activations.some((row) => row.revisionId === revision.revisionId && row.generation < head.activeGeneration)
      ? [HISTORY]
      : []),
  ];
};
