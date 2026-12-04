import type { ActionServiceFactory, ScopedRoutineInvoker } from '@app/core-runtime';
import { CoreSearchTenantIdSchema } from '@app/core-runtime/search/structured/contracts';
import { Array as Arr, DateTime, Effect, Option, Schema } from 'effect';

import {
  ValidateSearchConfigurationResultSchema,
  ValidationVerdictSchema,
} from '../../../shared/actions/validate-search-configuration.ts';
import { LexiconSectionSchema } from '../../../shared/configuration/lexicon.ts';
import { MerchandisingRulesSchema } from '../../../shared/configuration/merchandising.ts';
import { optionsLayerKey } from '../../../shared/configuration/policy.ts';
import type { ConfigurationTarget } from '../../../shared/configuration/policy.ts';
import {
  ValidationProblemCodeSchema,
  ValidationWarningCodeSchema,
} from '../../../shared/configuration/validation-codes.ts';
import type { CommerceSearchCapabilityStates } from '../../capabilities/registry.ts';
import type { LexiconBoundsSchema } from '../lexicon/validate.ts';
import { makeConfigurationRepository } from '../persistence/configuration-persistence.ts';
import type { RecordValidationInput } from '../persistence/configuration-persistence.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../policy/defaults.ts';
import { activateConfiguration } from './activate.ts';
import type { ActivateConfigurationInput, CandidateAssessment, ConfigurationCandidate } from './activate.ts';
import { assessConfigurationReadiness } from './assessment.ts';
import type { AssessConfigurationReadinessInput } from './assessment.ts';
import { ReadinessBasisSchema } from './contracts.ts';
import { ConfigurationPersistenceUnavailable, InvalidConfigurationWrite } from './errors.ts';
import { ConfigurationJsonSchema, fingerprintConfigurationSection } from './fingerprint.ts';
import { configurationLaneSlices, readConfigurationLaneInventory, requestConfigurationLane } from './lane-routines.ts';
import type { ConfigurationLaneSlice } from './lane-routines.ts';
import { isTargetLayer, saveSectionDraft } from './save.ts';
import type { ConfigurationCommandRecords, ConfigurationCommandSections, SaveSectionDraftInput } from './save.ts';

const STOREFRONT = 'STOREFRONT';
const parseOptions = { onExcessProperty: 'error' } as const;

type ScopeEvidence = AssessConfigurationReadinessInput['scopes'][number];
type SliceEvidence = ScopeEvidence['slices'][number];

/** Owner facts of one (Storefront, language) scope, gathered by the caller before the transaction. */
export interface ConfigurationScopeFacts {
  readonly analyzer: ScopeEvidence['analyzer'];
  /** Absent means the Catalog uses are not granted; it is never synthesized. */
  readonly catalog?: NonNullable<ScopeEvidence['catalog']>;
  readonly morphologyIdentity?: NonNullable<ScopeEvidence['morphologyIdentity']>;
  readonly profileAnalyzer: ScopeEvidence['profileAnalyzer'];
  readonly sliceLayout: (sliceId: string) => Pick<SliceEvidence, 'metricBindings' | 'metrics'>;
}

/** Values only: calling them performs no I/O, so no remote call runs inside the configuration transaction. */
export interface ConfigurationAssessmentInputs {
  readonly allocateLaneId: Effect.Effect<string>;
  readonly capabilities: CommerceSearchCapabilityStates;
  readonly lexiconBounds: typeof LexiconBoundsSchema.Encoded;
  readonly scopeFacts: (scope: {
    readonly languageTag: string;
    readonly storefrontAppId: string;
  }) => Option.Option<ConfigurationScopeFacts>;
}

export const configurationStorageCodecs = {
  basis: ReadinessBasisSchema,
  lexicon: LexiconSectionSchema,
  merchandisingRules: MerchandisingRulesSchema,
  problem: ValidationProblemCodeSchema,
  warning: ValidationWarningCodeSchema,
};

/** Only what the commands use of the Action's transaction: its routine invoker and its Tenant. */
export interface ConfigurationCommandContext {
  readonly records: ConfigurationCommandRecords;
  readonly routines: ScopedRoutineInvoker;
  readonly tenantId: string;
}

const unavailable = (cause: unknown) => new ConfigurationPersistenceUnavailable({ cause });
const invalid = (reason: string) => new InvalidConfigurationWrite({ reason });
const emptySection = { layers: [], schemaVersion: 1 } as const;
const admitJson = Schema.decodeUnknownEffect(ConfigurationJsonSchema);
const decodeTenantId = Schema.decodeUnknownEffect(CoreSearchTenantIdSchema);
const decodeVerdict = Schema.decodeUnknownEffect(ValidationVerdictSchema, parseOptions);
const decodeResult = Schema.decodeUnknownEffect(ValidateSearchConfigurationResultSchema, parseOptions);

const nonTargetLayers = (
  section: { readonly layers: readonly Parameters<typeof optionsLayerKey>[0][] },
  target: ConfigurationTarget,
) =>
  Object.fromEntries(
    section.layers.flatMap((layer) => (isTargetLayer(layer, target) ? [] : [[optionsLayerKey(layer), layer]])),
  );

const nonTargetFingerprint = (sections: ConfigurationCommandSections | undefined, target: ConfigurationTarget) =>
  admitJson({
    lexicon: nonTargetLayers(sections?.lexicon ?? emptySection, target),
    merchandising: nonTargetLayers(sections?.merchandising ?? emptySection, target),
    options: nonTargetLayers(sections?.options ?? emptySection, target),
  }).pipe(Effect.flatMap(fingerprintConfigurationSection), Effect.mapError(unavailable));

/**
 * A validation may only record readiness for the transition it can authorize: everything outside the
 * target equals the active configuration, so a Storefront draft never carries a pending Tenant change.
 */
const verifyEligibility = Effect.fnUntraced(function* verifyEligibility(
  records: ConfigurationCommandRecords,
  { revision, sections, target }: ConfigurationCandidate,
) {
  const active = yield* records.loadActive();
  const [activeRevision, activeSections] =
    active === undefined
      ? [undefined, undefined]
      : yield* Effect.all([records.loadRevision(active.revisionId), records.loadSections(active.revisionId)], {
          concurrency: 1,
        });
  const activePin = activeRevision?.businessDefaultsVersion ?? BUSINESS_DEFAULTS_VERSION;
  const unchanged =
    (yield* nonTargetFingerprint(sections, target)) === (yield* nonTargetFingerprint(activeSections, target)) &&
    (target.kind !== STOREFRONT || revision.businessDefaultsVersion === activePin);
  return unchanged ? undefined : yield* invalid('Validation candidate changes non-target configuration');
});

const retirementRevision = (rows: readonly { readonly recordedAt: Date }[]) => {
  const instants = rows.map(({ recordedAt }) => DateTime.fromDateUnsafe(recordedAt));
  const latest = Arr.isArrayNonEmpty(instants) ? DateTime.formatIso(Arr.max(instants, DateTime.Order)) : '-';
  return `${rows.length}:${latest}`;
};

const scopeKey = ({ languageTag, storefrontAppId }: ConfigurationLaneSlice) => `${storefrontAppId} ${languageTag}`;

const sliceEvidence =
  (sliceLayout: ConfigurationScopeFacts['sliceLayout']) =>
  ({ lanes, servingLaneId, sliceId, state }: ConfigurationLaneSlice): SliceEvidence => ({
    ...sliceLayout(sliceId),
    currentLanes: lanes.flatMap(({ state: laneState, ...lane }) =>
      laneState === 'REQUESTED' ? [] : [{ ...lane, state: laneState }],
    ),
    servingLaneId: Option.getOrNull(servingLaneId),
    sliceId,
    state,
  });

const layerRules = (sections: ConfigurationCommandSections, target: ConfigurationTarget) =>
  sections.merchandising.layers.find((layer) => optionsLayerKey(layer) === optionsLayerKey(target))?.rules ?? [];

/** One evidence entry per (Storefront, language) of the inventory, with that scope's owner facts. */
const scopeEvidence = (
  slices: readonly ConfigurationLaneSlice[],
  sections: ConfigurationCommandSections,
  inputs: ConfigurationAssessmentInputs,
) =>
  Effect.forEach(
    [...new Set(slices.map(scopeKey))],
    (key) => {
      const scopeSlices = slices.filter((slice) => scopeKey(slice) === key);
      const [first] = scopeSlices;
      const facts =
        first === undefined
          ? Option.none()
          : inputs.scopeFacts({ languageTag: first.languageTag, storefrontAppId: first.storefrontAppId });
      if (first === undefined || Option.isNone(facts)) {
        return Effect.fail(unavailable('Missing owner facts for a configuration scope'));
      }
      const { sliceLayout, ...owner } = facts.value;
      return Effect.succeed({
        ...owner,
        merchandisingRules: [
          ...layerRules(sections, { kind: 'TENANT' }),
          ...layerRules(sections, { kind: STOREFRONT, storefrontAppId: first.storefrontAppId }),
        ],
        scope: { languageTag: first.languageTag, storefrontAppId: first.storefrontAppId },
        slices: scopeSlices.map(sliceEvidence(sliceLayout)),
      } satisfies ScopeEvidence);
    },
    { concurrency: 1 },
  );

/**
 * Assess one candidate over the Tenant's share-locked lane inventory and the recorded retirements.
 * Shared by validation and by the re-assessment inside activation; it requests no lane itself.
 */
const assessCandidate = Effect.fn('CommerceSearch.assessConfigurationCandidate')(function* assessCandidate(
  { records, routines, tenantId }: ConfigurationCommandContext,
  { revision, sections, target }: ConfigurationCandidate,
  inputs: ConfigurationAssessmentInputs,
) {
  if (revision.businessDefaultsVersion !== BUSINESS_DEFAULTS_VERSION) {
    return yield* invalid('Unsupported business defaults version');
  }
  const retirements = yield* records.loadRetirements();
  const inventory = configurationLaneSlices(
    yield* readConfigurationLaneInventory(routines).pipe(Effect.mapError(unavailable)),
  );
  const assessment = yield* assessConfigurationReadiness({
    capabilities: inputs.capabilities,
    lexiconBounds: inputs.lexiconBounds,
    lexiconSection: sections.lexicon,
    policy: { businessDefaults: discoveryDefaultsV1, revisionId: revision.revisionId, section: sections.options },
    retiredRuleIds: retirements.map(({ ruleId }) => ruleId),
    retirementRevision: retirementRevision(retirements),
    scopes: yield* scopeEvidence(inventory, sections, inputs),
    target,
    tenantId: yield* decodeTenantId(tenantId).pipe(Effect.mapError(unavailable)),
  });
  const { basis, laneRequests, outcome, problems, targetRetirementIds, warnings } = assessment;
  const verdict = yield* decodeVerdict({ outcome, problems, warnings }).pipe(Effect.mapError(unavailable));
  return { basis, inventory, laneRequests, targetRetirementIds, verdict } satisfies CandidateAssessment;
});

const recordAssessment = Effect.fn('CommerceSearch.assessValidationCandidate')(function* recordAssessment(
  context: ConfigurationCommandContext,
  candidate: ConfigurationCandidate,
  inputs: ConfigurationAssessmentInputs,
) {
  yield* verifyEligibility(context.records, candidate);
  const { basis, laneRequests, verdict } = yield* assessCandidate(context, candidate, inputs);
  yield* Effect.forEach(
    laneRequests,
    (request) =>
      inputs.allocateLaneId.pipe(
        Effect.flatMap((laneId) => requestConfigurationLane(context.routines, { ...request, laneId })),
        Effect.mapError(unavailable),
      ),
    { concurrency: 1, discard: true },
  );
  return { ...verdict, basis };
});

const validateCandidate = Effect.fn('CommerceSearch.validateConfigurationRevision')(function* validateCandidate(
  context: ConfigurationCommandContext,
  input: RecordValidationInput,
  inputs: ConfigurationAssessmentInputs,
) {
  const { records } = context;
  const recorded = yield* records.recordValidation(input, (revision, target) =>
    records
      .loadSections(revision.revisionId)
      .pipe(Effect.flatMap((sections) => recordAssessment(context, { revision, sections, target }, inputs))),
  );
  const { observedGeneration, outcome, problems, revisionId, validationId, warnings } = recorded;
  return yield* decodeResult({ observedGeneration, outcome, problems, revisionId, validationId, warnings }).pipe(
    Effect.mapError(unavailable),
  );
});

/**
 * Validate an existing revision for a target. Everything runs inside the repository's assessment
 * callback, so a replayed invocation returns its recorded verdict before any eligibility read,
 * assessment or lane request; the result is always projected from the recorded row.
 */
export const validateRevision = (
  context: ConfigurationCommandContext,
  input: RecordValidationInput,
  inputs: ConfigurationAssessmentInputs,
) => validateCandidate(context, input, inputs);

type AssessmentFailure = Effect.Error<ReturnType<typeof assessCandidate>>;

/** The three configuration commands of one Tenant-wide Action transaction. */
export interface ConfigurationCommands {
  readonly activateConfiguration: (
    input: ActivateConfigurationInput,
    inputs: ConfigurationAssessmentInputs,
  ) => ReturnType<typeof activateConfiguration<AssessmentFailure>>;
  readonly saveSectionDraft: (input: SaveSectionDraftInput) => ReturnType<typeof saveSectionDraft>;
  readonly validateRevision: (
    input: RecordValidationInput,
    inputs: ConfigurationAssessmentInputs,
  ) => ReturnType<typeof validateRevision>;
}

/**
 * The Action service factory of the configuration commands: the repository is bound to the production
 * codecs over the Action's own Tenant-wide transaction; owner facts are supplied per command as values.
 */
export const makeConfigurationCommands: ActionServiceFactory<ConfigurationCommands> = (transaction, scope) =>
  Effect.sync(() => {
    const records = makeConfigurationRepository(transaction, {
      codecs: configurationStorageCodecs,
      principalId: scope.principalId,
    });
    const context: ConfigurationCommandContext = {
      records,
      routines: transaction,
      tenantId: transaction.scope.tenantId,
    };
    return {
      activateConfiguration: (input, inputs) =>
        activateConfiguration(
          { assess: (candidate) => assessCandidate(context, candidate, inputs), records, routines: transaction },
          input,
        ),
      saveSectionDraft: (input) => saveSectionDraft(records, input),
      validateRevision: (input, inputs) => validateRevision(context, input, inputs),
    };
  });
