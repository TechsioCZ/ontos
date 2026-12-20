import type { ActionServiceFactory, ScopedRoutineInvoker } from '@app/core-runtime';
import { CoreSearchTenantIdSchema } from '@app/core-runtime/search/structured/contracts';
import { Array as Arr, DateTime, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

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
import { CommerceSearchCapabilities } from '../../capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../../shared/configuration/capabilities.ts';
import type { LexiconBoundsSchema } from '../lexicon/validate.ts';
import { makeConfigurationRepository } from '../persistence/configuration-persistence.ts';
import type { RecordValidationInput } from '../persistence/configuration-persistence.ts';
import { BusinessDefaultsCatalog } from '../policy/defaults.ts';
import { activateConfiguration } from './activate.ts';
import type { ActivateConfigurationInput, CandidateAssessment, ConfigurationCandidate } from './activate.ts';
import { collectConfigurationAssessmentInputs } from './assessment-inputs.ts';
import { assessConfigurationReadiness } from './assessment.ts';
import { activationAuditEvidence, draftAuditEvidence } from './audit-evidence.ts';
import type { AssessConfigurationReadinessInput } from './assessment.ts';
import { GROUP_GENERATION_REQUIRED, PROFILE_GENERATION_REQUIRED, ReadinessBasisSchema } from './contracts.ts';
import { ConfigurationPersistenceUnavailable, InvalidConfigurationWrite } from './errors.ts';
import { ConfigurationJsonSchema, fingerprintConfigurationSection } from './fingerprint.ts';
import {
  configurationLaneSlices,
  readConfigurationGroupUnits,
  readConfigurationLaneInventory,
  readConfigurationLaneSnapshot,
  requestConfigurationGroupUnit,
  requestConfigurationLane,
} from './lane-routines.ts';
import type {
  ConfigurationLaneInventoryReader,
  ConfigurationLaneSlice,
  SliceGroupUnitEvidence,
} from './lane-routines.ts';
import { isTargetLayer, saveSectionDraft } from './save.ts';
import type { ConfigurationCommandRecords, ConfigurationCommandSections, SaveSectionDraftInput } from './save.ts';

const STOREFRONT = 'STOREFRONT';
const parseOptions = { onExcessProperty: 'error' } as const;

type ScopeEvidence = AssessConfigurationReadinessInput['scopes'][number];
type SliceEvidence = ScopeEvidence['slices'][number];

/** Owner facts of one (Storefront, language) scope, gathered by the caller from the locked inventory. */
export interface ConfigurationScopeFacts {
  readonly analyzer: ScopeEvidence['analyzer'];
  /** Absent means the Catalog uses are not granted; it is never synthesized. */
  readonly catalog?: NonNullable<ScopeEvidence['catalog']>;
  readonly morphologyIdentity?: NonNullable<ScopeEvidence['morphologyIdentity']>;
  readonly profileAnalyzer: ScopeEvidence['profileAnalyzer'];
  readonly sliceLayout: (sliceId: string) => Pick<SliceEvidence, 'metricBindings' | 'metrics'> | undefined;
}

/** Values only: calling them performs no I/O, so no remote call runs inside the configuration transaction. */
export interface ConfigurationAssessmentFacts {
  readonly capabilities: CommerceSearchCapabilityStates;
  readonly lexiconBounds: typeof LexiconBoundsSchema.Encoded;
  readonly scopeFacts: (scope: {
    readonly languageTag: string;
    readonly storefrontAppId: string;
  }) => Option.Option<ConfigurationScopeFacts>;
}

/** The facts and the allocator of the lanes only a validation requests. */
export interface ConfigurationAssessmentInputs extends ConfigurationAssessmentFacts {
  readonly allocateLaneId: Effect.Effect<string>;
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
 * With `samePin` the revision must also pin the active business defaults, as ACTIVATE requires for every
 * target; a Tenant validation leaves the pin to the operation, since defaults adoption changes it.
 */
const verifyEligibility = Effect.fnUntraced(function* verifyEligibility(
  records: ConfigurationCommandRecords,
  { revision, sections, target }: ConfigurationCandidate,
  samePin: boolean,
) {
  const active = yield* records.loadActive();
  const [activeRevision, activeSections] =
    active === undefined
      ? [undefined, undefined]
      : yield* Effect.all([records.loadRevision(active.revisionId), records.loadSections(active.revisionId)], {
          concurrency: 1,
        });
  const activePin = activeRevision?.businessDefaultsVersion ?? (yield* records.loadHead()).initialDefaultsVersion;
  const unchanged =
    (yield* nonTargetFingerprint(sections, target)) === (yield* nonTargetFingerprint(activeSections, target)) &&
    (!samePin || revision.businessDefaultsVersion === activePin);
  return unchanged ? undefined : yield* invalid('Validation candidate changes non-target configuration');
});

const retirementRevision = (rows: readonly { readonly recordedAt: Date }[]) => {
  const instants = rows.map(({ recordedAt }) => DateTime.fromDateUnsafe(recordedAt));
  const latest = Arr.isArrayNonEmpty(instants) ? DateTime.formatIso(Arr.max(instants, DateTime.Order)) : '-';
  return `${rows.length}:${latest}`;
};

const scopeKey = ({ languageTag, storefrontAppId }: ConfigurationLaneSlice) => `${storefrontAppId} ${languageTag}`;

type SliceGroupUnits = (sliceId: string) => SliceGroupUnitEvidence;

const sliceEvidence = (
  sliceLayout: ConfigurationScopeFacts['sliceLayout'],
  groupUnits: SliceGroupUnits,
  { lanes, servingLaneId, sliceId, state }: ConfigurationLaneSlice,
) => {
  const layout = sliceLayout(sliceId);
  return layout === undefined
    ? Effect.fail(unavailable('Missing layout for a configuration slice'))
    : Effect.succeed({
        ...layout,
        currentLanes: lanes.flatMap(({ state: laneState, ...lane }) =>
          laneState === 'REQUESTED' ? [] : [{ ...lane, state: laneState }],
        ),
        groupUnits: groupUnits(sliceId).units,
        pageChoice: groupUnits(sliceId).pageChoice,
        servingLaneId: Option.getOrNull(servingLaneId),
        sliceId,
        state,
      } satisfies SliceEvidence);
};

const layerRules = (sections: ConfigurationCommandSections, target: ConfigurationTarget) =>
  sections.merchandising.layers.find((layer) => optionsLayerKey(layer) === optionsLayerKey(target))?.rules ?? [];

/** One evidence entry per (Storefront, language) of the inventory, with that scope's owner facts. */
const scopeEvidence = (
  slices: readonly ConfigurationLaneSlice[],
  groupUnits: SliceGroupUnits,
  sections: ConfigurationCommandSections,
  inputs: ConfigurationAssessmentFacts,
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
      return Effect.gen(function* materializeScopeEvidence() {
        return {
          ...owner,
          merchandisingRules: [
            ...layerRules(sections, { kind: 'TENANT' }),
            ...layerRules(sections, { kind: STOREFRONT, storefrontAppId: first.storefrontAppId }),
          ],
          scope: { languageTag: first.languageTag, storefrontAppId: first.storefrontAppId },
          slices: yield* Effect.forEach(scopeSlices, (slice) => sliceEvidence(sliceLayout, groupUnits, slice), {
            concurrency: 1,
          }),
        } satisfies ScopeEvidence;
      });
    },
    { concurrency: 1 },
  );

type AssessmentInputSource<Inputs extends ConfigurationAssessmentFacts, R> = (
  inventory: readonly ConfigurationLaneSlice[],
) => Effect.Effect<Inputs, ConfigurationPersistenceUnavailable, R>;

/**
 * Assess one candidate over the Tenant's lane inventory and the recorded retirements. Validation and the
 * re-assessment inside activation read the share-locked inventory; it requests no lane itself.
 */
const assessCandidate = Effect.fn('CommerceSearch.assessConfigurationCandidate')(function* assessCandidate<
  Inputs extends ConfigurationAssessmentFacts,
  R,
>(
  { records, routines, tenantId }: ConfigurationCommandContext,
  { revision, sections, target }: ConfigurationCandidate,
  collect: AssessmentInputSource<Inputs, R>,
  readInventory: ConfigurationLaneInventoryReader,
) {
  const businessDefaults = BusinessDefaultsCatalog.documents.get(revision.businessDefaultsVersion);
  if (businessDefaults === undefined) {
    return yield* invalid('Unsupported business defaults version');
  }
  const retirements = yield* records.loadRetirements();
  const inventory = configurationLaneSlices(yield* readInventory(routines).pipe(Effect.mapError(unavailable)));
  // In order, in the configuration transaction: the units are read after the slices the inventory read (validation and
  // activation share-lock them; the readiness read's snapshot and this read lock nothing).
  const [groupUnits, inputs] = yield* Effect.all(
    [readConfigurationGroupUnits(routines).pipe(Effect.mapError(unavailable)), collect(inventory)],
    { concurrency: 1 },
  );
  const assessment = yield* assessConfigurationReadiness({
    capabilities: inputs.capabilities,
    lexiconBounds: inputs.lexiconBounds,
    lexiconSection: sections.lexicon,
    policy: { businessDefaults, revisionId: revision.revisionId, section: sections.options },
    retiredRuleIds: retirements.map(({ ruleId }) => ruleId),
    retirementRevision: retirementRevision(retirements),
    scopes: yield* scopeEvidence(inventory, groupUnits, sections, inputs),
    target,
    tenantId: yield* decodeTenantId(tenantId).pipe(Effect.mapError(unavailable)),
  });
  const { basis, groupRequests, laneRequests, outcome, problems, targetRetirementIds, warnings } = assessment;
  const verdict = yield* decodeVerdict({ outcome, problems, warnings }).pipe(Effect.mapError(unavailable));
  return {
    assessment: {
      basis,
      groupRequests,
      inventory,
      laneRequests,
      targetRetirementIds,
      verdict,
    } satisfies CandidateAssessment,
    inputs,
  };
});

/**
 * Whether ACTIVATE may take a candidate now, by the eligibility and the assessment a validation records plus
 * the defaults pin ACTIVATE requires. It records nothing, requests no lane and locks no row: the inventory is
 * one unlocked snapshot, so the verdict is advice that activation re-checks under its own locks.
 */
export const assessActivationReadiness = Effect.fn('CommerceSearch.assessActivationReadiness')(
  function* assessActivationReadiness<R>(
    context: ConfigurationCommandContext,
    candidate: ConfigurationCandidate,
    collect: AssessmentInputSource<ConfigurationAssessmentFacts, R>,
  ) {
    yield* verifyEligibility(context.records, candidate, true);
    const {
      assessment: { basis, verdict },
    } = yield* assessCandidate(context, candidate, collect, readConfigurationLaneSnapshot);
    return { basis, verdict };
  },
);

const recordAssessment = Effect.fn('CommerceSearch.assessValidationCandidate')(function* recordAssessment<R>(
  context: ConfigurationCommandContext,
  candidate: ConfigurationCandidate,
  collect: AssessmentInputSource<ConfigurationAssessmentInputs, R>,
) {
  yield* verifyEligibility(context.records, candidate, candidate.target.kind === STOREFRONT);
  const {
    assessment: { basis, groupRequests, laneRequests, verdict },
    inputs: { allocateLaneId },
  } = yield* assessCandidate(context, candidate, collect, readConfigurationLaneInventory);
  // Only projection preparation can resolve a missing profile or group unit. Never enqueue work for a rejected policy.
  if (
    verdict.problems.some((problem) => problem !== PROFILE_GENERATION_REQUIRED && problem !== GROUP_GENERATION_REQUIRED)
  ) {
    return { ...verdict, basis };
  }
  yield* Effect.forEach(
    laneRequests,
    (request) =>
      allocateLaneId.pipe(
        Effect.flatMap((laneId) => requestConfigurationLane(context.routines, { ...request, laneId })),
        Effect.mapError(unavailable),
      ),
    { concurrency: 1, discard: true },
  );
  // Also READY: the units of a validated candidate are held, so the runner keeps them until it is activated.
  yield* Effect.forEach(
    groupRequests,
    ({ sliceId, unit }) =>
      allocateLaneId.pipe(
        Effect.flatMap((unitId) =>
          requestConfigurationGroupUnit(context.routines, {
            analyzerIdentity: unit.analyzerIdentity,
            group: unit.group,
            profile: unit.profile,
            profileFingerprint: unit.profileFingerprint,
            sliceId,
            unitId,
          }),
        ),
        Effect.mapError(unavailable),
      ),
    { concurrency: 1, discard: true },
  );
  return { ...verdict, basis };
});

const validateCandidate = Effect.fn('CommerceSearch.validateConfigurationRevision')(function* validateCandidate<R>(
  context: ConfigurationCommandContext,
  input: RecordValidationInput,
  collect: AssessmentInputSource<ConfigurationAssessmentInputs, R>,
) {
  const { records } = context;
  const recorded = yield* records.recordValidation(input, (revision, target) =>
    records
      .loadSections(revision.revisionId)
      .pipe(Effect.flatMap((sections) => recordAssessment(context, { revision, sections, target }, collect))),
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
) => validateCandidate(context, input, () => Effect.succeed(inputs));

type AssessmentFailure = Effect.Error<ReturnType<typeof assessCandidate>>;

/** The three configuration commands of one Tenant-wide Action transaction. */
export interface ConfigurationCommands {
  readonly activateConfiguration: (
    input: ActivateConfigurationInput,
    inputs: ConfigurationAssessmentInputs,
  ) => ReturnType<typeof activateConfiguration<AssessmentFailure>>;
  readonly activateWithLocalAssessment: (
    input: ActivateConfigurationInput,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof activateConfiguration<AssessmentFailure>>>,
    Effect.Error<ReturnType<typeof activateConfiguration<AssessmentFailure>>>,
    CommerceSearchCapabilities | SecureRandom.SecureRandom
  >;
  /** The audit evidence of an activation this transaction wrote (#1599). */
  readonly activationAuditEvidence: (activationId: string) => ReturnType<typeof activationAuditEvidence>;
  /** The audit evidence of a draft revision this transaction wrote (#1599). */
  readonly draftAuditEvidence: (revisionId: string) => ReturnType<typeof draftAuditEvidence>;
  readonly saveSectionDraft: (input: SaveSectionDraftInput) => ReturnType<typeof saveSectionDraft>;
  readonly validateRevision: (
    input: RecordValidationInput,
    inputs: ConfigurationAssessmentInputs,
  ) => ReturnType<typeof validateRevision>;
  readonly validateWithLocalAssessment: (
    input: RecordValidationInput,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof validateRevision>>,
    Effect.Error<ReturnType<typeof validateRevision>>,
    CommerceSearchCapabilities | SecureRandom.SecureRandom
  >;
}

export const configurationCommandsForContext = (context: ConfigurationCommandContext): ConfigurationCommands => {
  const { records, routines, tenantId } = context;
  const activate = (
    input: ActivateConfigurationInput,
    collect: AssessmentInputSource<ConfigurationAssessmentFacts, never>,
  ) =>
    activateConfiguration(
      {
        assess: (candidate) =>
          assessCandidate(context, candidate, collect, readConfigurationLaneInventory).pipe(
            Effect.map(({ assessment }) => assessment),
          ),
        records,
        routines,
      },
      input,
    );
  return {
    activateConfiguration: (input, inputs) => activate(input, () => Effect.succeed(inputs)),
    activateWithLocalAssessment: Effect.fn('CommerceSearch.activateWithLocalAssessment')(
      function* activateWithLocalAssessment(input) {
        const registry = yield* CommerceSearchCapabilities;
        const random = yield* SecureRandom.SecureRandom;
        return yield* activate(input, (inventory) =>
          collectConfigurationAssessmentInputs(tenantId, inventory, registry, random.uuidV4()),
        );
      },
    ),
    activationAuditEvidence: (activationId) => activationAuditEvidence(records, activationId),
    draftAuditEvidence: (revisionId) => draftAuditEvidence(records, revisionId),
    saveSectionDraft: (input) => saveSectionDraft(records, input),
    validateRevision: (input, inputs) => validateRevision(context, input, inputs),
    validateWithLocalAssessment: Effect.fn('CommerceSearch.validateWithLocalAssessment')(
      function* validateWithLocalAssessment(input) {
        const registry = yield* CommerceSearchCapabilities;
        const random = yield* SecureRandom.SecureRandom;
        return yield* validateCandidate(context, input, (inventory) =>
          collectConfigurationAssessmentInputs(tenantId, inventory, registry, random.uuidV4()),
        );
      },
    ),
  };
};

/**
 * The Action service factory of the configuration commands: the repository is bound to the production
 * codecs over the Action's own Tenant-wide transaction; assessment is deferred until a new invocation.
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
    return configurationCommandsForContext(context);
  });
