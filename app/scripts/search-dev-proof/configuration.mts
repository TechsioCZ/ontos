import { sellerContext } from './business-authority.mts';
import { Clock, Duration, Effect, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import { StorefrontSearchResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { ActivateStorefrontSearchConfigurationPayloadSchema } from '../../verticals/commerce-search/shared/actions/activate-storefront-search-configuration.ts';
import { SaveStorefrontSearchConfigurationDraftPayloadSchema } from '../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import { ValidateStorefrontSearchConfigurationPayloadSchema } from '../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import { StaffPreviewAuthorizeRequestSchema } from '../../verticals/commerce-search/shared/apis/staff-preview-authorize.ts';
import type {
  ConfigurationRevisionsPage,
  ConfigurationView,
} from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import {
  SearchOptionsPatchSchema,
  SearchOptionsSchema,
  facetSelectionKeyText,
  fieldKeyText,
  optionsLayerKey,
} from '../../verticals/commerce-search/shared/configuration/policy.ts';
import type { SearchOptionsPatch } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import { executeActivateStorefrontSearchConfigurationWithAuthorization } from '../../verticals/commerce-search/src/api/activate-storefront-search-configuration-action-client.ts';
import { executeSaveStorefrontSearchConfigurationDraftWithAuthorization } from '../../verticals/commerce-search/src/api/save-storefront-search-configuration-draft-action-client.ts';
import { executeSearchConfigurationCurrentWithAuthorization } from '../../verticals/commerce-search/src/api/search-configuration-current-client.ts';
import { executeSearchConfigurationRevisionsWithAuthorization } from '../../verticals/commerce-search/src/api/search-configuration-revisions-client.ts';
import { executeStaffPreviewAuthorizeWithAuthorization } from '../../verticals/commerce-search/src/api/staff-preview-authorize-client.ts';
import { executeValidateStorefrontSearchConfigurationWithAuthorization } from '../../verticals/commerce-search/src/api/validate-storefront-search-configuration-action-client.ts';
import {
  ConfigurationJsonSchema,
  fingerprintConfigurationSection,
} from '../../verticals/commerce-search/src/configuration/lifecycle/fingerprint.ts';
import { describeFailure, ownerRefused } from '../search-local/outcomes.mts';
import type { HarnessPhase, HarnessStepError } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { ownerCallContext } from '../search-local/session.mts';
import type { StaffSession } from '../search-local/session.mts';
import { newTally, noResultsWord, readAnswered } from './outcomes.mts';
import type { GuestRead } from './outcomes.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofRecorder, ProofVerdict } from './report.mts';
import { STOREFRONT_LOCALE, idempotencyKey, refusalFields } from './seed.mts';
import { withGuestReader } from './storefront.mts';
import type { PinnedConfig } from './storefront.mts';

/*
 * The configuration lifecycle on the Demo storefront (#1764, #1771, #1772): read the active Storefront configuration,
 * save a draft that turns Category results the other way, validate it, authorize its preview, activate it, see the
 * change in a real Guest search answer, roll back, and see the original answer again. Save, validation and preview
 * must leave the live answer alone. The proof edits only the storefront's own layer, and only after it reproduced
 * the active revision's exact fingerprint from the read; anything else (a pending draft, other layers) leaves the
 * configuration untouched and the lifecycle BLOCKED. Once anything changed, the restore runs whatever happened:
 * it saves the original layer again, validates it and rolls back to the original activation, then checks that the
 * effective options, the revision fingerprint and the live answer are those it found.
 */

const PHASE = 'configuration';
const OWNER_PHASE: HarnessPhase = 'storefront';
const AUDIENCE = 'commerce-search';
const STOREFRONT = 'STOREFRONT' as const;
const POLL_INTERVAL = Duration.seconds(1);

type Revision = Extract<ConfigurationRevisionsPage['items'][number], { readonly kind: 'REVISION' }>['revision'];
type ActiveView = Extract<ConfigurationView, { readonly activationId: string }>;
interface SaveResult {
  readonly draftVersion: number;
  readonly revisionId: string;
}
interface ValidationResult {
  readonly observedGeneration: number;
  readonly outcome: 'BLOCKED' | 'READY';
  readonly problems: readonly string[];
  readonly revisionId: string;
  readonly validationId: string;
}
interface ActivationResult {
  readonly activationId: string;
  readonly generation: number;
  readonly revisionId: string;
}

/** What an owner call may need from the run: HTTP and fresh correlation ids. */
type OwnerCall<A> = Effect.Effect<A, HarnessStepError, HttpClient.HttpClient | SecureRandom.SecureRandom>;

export type ActivateCandidate = typeof ActivateStorefrontSearchConfigurationPayloadSchema.Encoded;
export type PreviewCandidate = typeof StaffPreviewAuthorizeRequestSchema.Encoded;
export type SaveCandidate = typeof SaveStorefrontSearchConfigurationDraftPayloadSchema.Encoded;
export type ValidateCandidate = typeof ValidateStorefrontSearchConfigurationPayloadSchema.Encoded;

/** The Commerce Search owner as the lifecycle uses it: its reads and governed Actions for one storefront. */
export interface ConfigurationOwner {
  readonly activate: (candidate: ActivateCandidate, step: string) => OwnerCall<ActivationResult>;
  /** Whether Search issued a Staff preview authorization for exactly this request. */
  readonly authorizePreview: (candidate: PreviewCandidate) => OwnerCall<boolean>;
  readonly current: OwnerCall<ConfigurationView>;
  readonly revision: (revisionNumber: number) => OwnerCall<Option.Option<Revision>>;
  readonly save: (candidate: SaveCandidate, step: string) => OwnerCall<SaveResult>;
  readonly validate: (candidate: ValidateCandidate, step: string) => OwnerCall<ValidationResult>;
}

/** The state of the Category group in a live Guest full search; `unanswered` when no strict results came back. */
export const CategoryGroupSchema = Schema.Literals(['disabled', 'ready', 'unanswered']);
export type CategoryGroup = typeof CategoryGroupSchema.Type;

const fullAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResponseSchema), {
  onExcessProperty: 'error',
});

/** Asks the live full search until its Category group is in the expected state or the bound passes. */
export const observeCategories = (
  read: GuestRead,
  query: string,
  expected: CategoryGroup,
  timeout: Duration.Duration,
) =>
  Effect.gen(function* observe() {
    const started = yield* Clock.currentTimeMillis;
    const tally = newTally();
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const { answer } = yield* readAnswered(
        read,
        'full',
        { limit: 24, locale: STOREFRONT_LOCALE, query },
        timeout,
        tally,
      );
      const page = answer.status === 200 ? Option.getOrUndefined(fullAnswer(answer.body)) : undefined;
      const state: CategoryGroup = page?.state === 'results' ? page.categories.state : 'unanswered';
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if (state === expected || elapsedMs + Duration.toMillis(POLL_INTERVAL) >= Duration.toMillis(timeout)) {
        return { attempts, elapsedMs, state, unavailable: tally.unavailable + tally.undeclared + tally.lost };
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

const groupOf = (options: ConfigurationView['options']): CategoryGroup =>
  options.fullSearch.categories ? 'ready' : 'disabled';

/**
 * The storefront layer of the active revision, from the effective options and their provenance: only the values that
 * layer itself set. The caller writes it only when it reproduces the revision's fingerprint exactly.
 */
export const storefrontLayer = (view: ActiveView, storefrontAppId: string) => {
  const layerKey = optionsLayerKey({ kind: STOREFRONT, storefrontAppId });
  const activeRevision: string = view.revisionId;
  const owned = (path: string) => {
    const origin = view.provenance[path];
    return origin?.kind === STOREFRONT && origin.layerKey === layerKey && origin.revisionId === activeRevision;
  };
  const leaves = (path: string, value: Readonly<Record<string, boolean | number | string>>) =>
    Object.entries(value).filter(([key]) => owned(`${path}.${key}`));
  const { options } = view;
  const groups = (['autocompleteLimits', 'fullSearch', 'classWeights', 'typoBudgets'] as const).flatMap((group) => {
    const overrides = leaves(group, options[group]);
    return overrides.length === 0 ? [] : [[group, Object.fromEntries(overrides)] as const];
  });
  const fields = options.fields.flatMap(({ key, ...values }) => {
    const overrides = leaves(`fields.${fieldKeyText(key)}`, values);
    return overrides.length === 0 ? [] : [{ key, ...Object.fromEntries(overrides) }];
  });
  const facetSelections = options.facetSelections.flatMap(({ key, ...values }) => {
    const overrides = leaves(`facetSelections.${facetSelectionKeyText(key)}`, values);
    return overrides.length === 0 ? [] : [{ key, ...Object.fromEntries(overrides) }];
  });
  const keyed = Object.entries({ facetSelections, fields }).filter(([, overrides]) => overrides.length > 0);
  const scalars = Object.entries(options).filter(([key]) => owned(key));
  return Schema.decodeUnknownOption(SearchOptionsPatchSchema, { onExcessProperty: 'error' })(
    Object.fromEntries([...scalars, ...groups, ...keyed]),
  );
};

/** The fingerprint a revision with only this storefront layer and empty Lexicon and Merchandising sections has. */
export const layerFingerprint = (
  businessDefaultsVersion: string,
  storefrontAppId: string,
  options: SearchOptionsPatch,
) =>
  Effect.gen(function* fingerprint() {
    const empty = yield* fingerprintConfigurationSection({ layers: [], schemaVersion: 1 });
    const section = yield* Schema.decodeUnknownEffect(ConfigurationJsonSchema)({
      layers: [{ kind: STOREFRONT, options, storefrontAppId }],
      schemaVersion: 1,
    });
    return yield* fingerprintConfigurationSection({
      businessDefaultsVersion,
      lexiconFingerprint: empty,
      merchandisingFingerprint: empty,
      optionsFingerprint: yield* fingerprintConfigurationSection(section),
    });
  }).pipe(Effect.orElseSucceed(() => 'unreproducible'));

const sameOptions = Schema.toEquivalence(SearchOptionsSchema);

/** The one readiness problem the runner resolves by itself: a Category or Content unit that does not serve yet. */
const GROUP_GENERATION_REQUIRED = 'GROUP_GENERATION_REQUIRED';
const awaitsGroupUnits = ({ outcome, problems }: ValidationResult) =>
  outcome === 'BLOCKED' && problems.length > 0 && problems.every((problem) => problem === GROUP_GENERATION_REQUIRED);

export interface PreviewDraft {
  readonly authorize: (candidate: PreviewCandidate, legalEntityId: string) => OwnerCall<Redacted.Redacted>;
  readonly live: readonly string[];
  /** The active revision the draft was saved over: a receipt for the draft must not preview it. */
  readonly liveRevisionId: string;
  readonly proposed: readonly string[];
  readonly revisionId: string;
  readonly sellingLegalEntityId: string;
  readonly storefrontAppId: string;
}
export interface LifecycleInput {
  readonly owner: ConfigurationOwner;
  readonly query: string;
  readonly read: GuestRead;
  readonly storefrontAppId: string;
  readonly tenantId: string;
  readonly timeout: Duration.Duration;
}

const note = (step: string, verdict: ProofVerdict, expected: string, fields: ProofFields = {}) =>
  record(check(PHASE, step, verdict, { expected, fields }));

/** Runs an owner call; a refusal is recorded as the step's FAIL and answers none. */
const attempt = <A,>(step: string, expected: string, call: OwnerCall<A>) =>
  Effect.matchEffect(call, {
    onFailure: (error) => note(step, 'FAIL', expected, refusalFields(error)).pipe(Effect.as(Option.none<A>())),
    onSuccess: (value) => Effect.succeed(Option.some(value)),
  });

type DraftInput = Pick<LifecycleInput, 'owner' | 'storefrontAppId' | 'tenantId' | 'timeout'>;

/**
 * Validates, and validates again while the only blocking reason is a group unit that does not serve yet (the runner
 * builds it), until it serves or the run's timeout passes. A refusal is the step's FAIL and answers none.
 */
const validateWhileUnitsBuild = (
  input: DraftInput,
  verdict: { readonly expected: string; readonly step: string },
  candidate: ValidateCandidate,
  callStep = verdict.step,
) =>
  Effect.gen(function* validateWhileBuilding() {
    const started = yield* Clock.currentTimeMillis;
    for (;;) {
      const validated = yield* attempt(verdict.step, verdict.expected, input.owner.validate(candidate, callStep));
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if (
        Option.isNone(validated) ||
        !awaitsGroupUnits(validated.value) ||
        elapsedMs + Duration.toMillis(POLL_INTERVAL) >= Duration.toMillis(input.timeout)
      ) {
        return validated;
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

/** The group units did not serve within the timeout: not a failure of the lifecycle, the proof could not go on. */
const unitsStillBuilding = (step: string, expected: string, fields: ProofFields = {}) =>
  note(step, 'BLOCKED', expected, {
    ...fields,
    problems: GROUP_GENERATION_REQUIRED,
    reason: 'a Category or Content unit the candidate needs did not serve within the timeout',
  });

/** What the proof found and must leave: the active view, its draft head and its storefront layer. */
interface Baseline {
  readonly head: Revision;
  readonly layer: SearchOptionsPatch;
  readonly view: ActiveView;
}

type DraftScope = Pick<LifecycleInput, 'storefrontAppId' | 'tenantId' | 'timeout'> & {
  readonly owner: ConfigurationOwner & { readonly authorizeBuyer: PreviewDraft['authorize'] };
  readonly sellingLegalEntityId: string;
};
const readBaseline = (input: DraftInput, reverted = false) =>
  Effect.gen(function* baseline() {
    const step = 'read and reproduce the active storefront configuration';
    const expected =
      'an active configuration of this tenant, storefront and language whose draft head is the active revision ' +
      'and whose storefront layer reproduces the revision fingerprint';
    const view = yield* attempt(step, expected, input.owner.current);
    if (Option.isNone(view)) {
      return Option.none<Baseline>();
    }
    const active = view.value;
    if (
      !('activationId' in active) ||
      active.scope.tenantId !== input.tenantId ||
      active.scope.storefrontAppId !== input.storefrontAppId ||
      active.scope.languageTag !== STOREFRONT_LOCALE
    ) {
      yield* note(step, 'FAIL', expected, { active: 'activationId' in active });
      return Option.none<Baseline>();
    }
    const head = yield* attempt(step, expected, input.owner.revision(active.draftVersion));
    if (Option.isNone(head)) {
      return Option.none<Baseline>();
    }
    const fields = { draftVersion: active.draftVersion, generation: active.generation };
    if (Option.isNone(head.value) || (!reverted && head.value.value.revisionId !== active.revisionId)) {
      // Someone's pending draft: replacing it would lose their work. Nothing is changed.
      yield* note(step, 'BLOCKED', expected, { ...fields, pendingDraft: true });
      return Option.none<Baseline>();
    }
    const layer = storefrontLayer(active, input.storefrontAppId);
    const reproduced = Option.isSome(layer)
      ? yield* layerFingerprint(active.businessDefaultsVersion, input.storefrontAppId, layer.value)
      : 'unreproducible';
    if (Option.isNone(layer) || reproduced !== head.value.value.fingerprint) {
      // Other layers or sections, or a value the read cannot attribute: writing the layer back could lose them.
      yield* note(step, 'BLOCKED', expected, { ...fields, reproduced: false });
      return Option.none<Baseline>();
    }
    yield* note(step, 'PASS', expected, { ...fields, categories: groupOf(active.options), reproduced: true });
    return Option.some<Baseline>({ head: head.value.value, layer: layer.value, view: active });
  });

const observed = (
  step: string,
  expected: CategoryGroup,
  outcome: Effect.Success<ReturnType<typeof observeCategories>>,
) =>
  note(
    step,
    outcome.state === expected ? 'PASS' : 'FAIL',
    `the live full search answers Category results ${expected}`,
    {
      attempts: outcome.attempts,
      categories: outcome.state,
      elapsedMs: Math.round(outcome.elapsedMs),
      unavailable: outcome.unavailable,
    },
  );

const layerCandidate = (
  input: DraftInput,
  expectedDraftVersion: number,
  options: SearchOptionsPatch,
): SaveCandidate => ({
  expectedDraftVersion,
  options: [{ kind: STOREFRONT, options, storefrontAppId: input.storefrontAppId }],
  target: { kind: STOREFRONT, storefrontAppId: input.storefrontAppId },
});

export interface ProofWrites {
  activated?: ActivationResult;
  saved?: SaveResult;
}

export const ownedHead = (
  owner: Pick<ConfigurationOwner, 'current' | 'revision'>,
  step: string,
  view: ActiveView,
  writes: ProofWrites,
) =>
  Effect.gen(function* verifyOwnership() {
    const expected = 'the acknowledged draft head and activation have not moved';
    const now = yield* attempt(step, expected, owner.current);
    if (Option.isNone(now)) {
      return Option.none<ActiveView>();
    }
    const current = now.value;
    const active = writes.activated ?? view;
    const sameActivation =
      'activationId' in current &&
      current.activationId === active.activationId &&
      current.generation === active.generation &&
      current.revisionId === active.revisionId;
    const { saved } = writes;
    if (!saved && sameActivation && current.draftVersion === view.draftVersion) {
      yield* note(step, 'PASS', expected, { changed: false });
      return Option.none<ActiveView>();
    }
    if (
      saved &&
      sameActivation &&
      current.draftVersion === saved.draftVersion &&
      saved.draftVersion === view.draftVersion + 1 &&
      saved.revisionId !== view.revisionId
    ) {
      const head = yield* attempt(step, expected, owner.revision(saved.draftVersion));
      if (
        Option.exists(
          Option.flatten(head),
          (item) => item.revisionNumber === saved.draftVersion && item.revisionId === saved.revisionId,
        )
      ) {
        return Option.some(current);
      }
    }
    yield* note(step, 'FAIL', expected, { ownershipConfirmed: false });
    return Option.none<ActiveView>();
  });

const buyerRestore = 'preview: B2B draft reverted and live answer unchanged';
const restoreBuyer = (
  input: DraftScope,
  { head, layer, view }: Baseline,
  receipt: Option.Option<SaveResult>,
  unchanged: Effect.Effect<boolean, never, HttpClient.HttpClient>,
) =>
  Effect.gen(function* revert() {
    const expected = 'original draft fingerprint, unchanged activation, generation, options and buyer answer';
    const step = 'restore: save original B2B layer';
    const owned = yield* ownedHead(
      input.owner,
      buyerRestore,
      view,
      Option.isSome(receipt) ? { saved: receipt.value } : {},
    );
    if (Option.isNone(owned)) {
      return;
    }
    // Compare-and-swap only the version we saved, never a later editor's work.
    const saved = yield* attempt(
      step,
      expected,
      input.owner.save(layerCandidate(input, view.draftVersion + 1, layer), step),
    );
    const after = yield* attempt(buyerRestore, expected, input.owner.current);
    const revision = yield* attempt(buyerRestore, expected, input.owner.revision(view.draftVersion + 2));
    const live = yield* unchanged;
    const exact =
      Option.isSome(saved) &&
      saved.value.draftVersion === view.draftVersion + 2 &&
      Option.isSome(after) &&
      'activationId' in after.value &&
      after.value.activationId === view.activationId &&
      after.value.generation === view.generation &&
      after.value.revisionId === view.revisionId &&
      after.value.draftVersion === saved.value.draftVersion &&
      sameOptions(after.value.options, view.options) &&
      Option.exists(
        Option.flatten(revision),
        (item) => item.revisionId === saved.value.revisionId && item.fingerprint === head.fingerprint,
      );
    yield* note(buyerRestore, exact && live ? 'PASS' : 'FAIL', expected, { live });
  });

/** A save advances the append-only head. Reproduce the original fingerprint without an activation. */
export const withBuyerDraft = (
  input: DraftScope,
  unchanged: Effect.Effect<boolean, never, HttpClient.HttpClient>,
  compare: (
    draft: PreviewDraft,
  ) => Effect.Effect<boolean, never, HttpClient.HttpClient | SecureRandom.SecureRandom | ProofRecorder>,
) =>
  Effect.gen(function* buyerDraft() {
    const baseline = yield* readBaseline(input, true);
    if (Option.isNone(baseline)) {
      return Option.none<PreviewDraft>();
    }
    const { layer, view } = baseline.value;
    const proposed = view.options.groupOrder.toReversed();
    const step = 'preview: save reversed B2B group order';
    return yield* Effect.acquireUseRelease(
      attempt(
        step,
        'new B2B draft',
        input.owner.save(layerCandidate(input, view.draftVersion, { ...layer, groupOrder: proposed }), step),
      ),
      (saved) =>
        Effect.gen(function* compareBuyer() {
          if (Option.isNone(saved)) {
            return Option.none<PreviewDraft>();
          }
          const { draftVersion, revisionId } = saved.value;
          const validation = 'preview: validate B2B draft';
          const expected = 'READY for the new B2B revision at the live generation';
          const result = yield* validateWhileUnitsBuild(
            input,
            { expected, step: validation },
            {
              expectedGeneration: view.generation,
              revisionId,
              target: { kind: STOREFRONT, storefrontAppId: input.storefrontAppId },
            },
          );
          const ready =
            draftVersion === view.draftVersion + 1 &&
            revisionId !== view.revisionId &&
            Option.isSome(result) &&
            result.value.outcome === 'READY' &&
            result.value.revisionId === revisionId &&
            result.value.observedGeneration === view.generation;
          yield* note(validation, ready ? 'PASS' : 'FAIL', expected);
          if (!ready) {
            return Option.none<PreviewDraft>();
          }
          const draft = {
            authorize: input.owner.authorizeBuyer,
            live: view.options.groupOrder,
            liveRevisionId: view.revisionId,
            proposed,
            revisionId,
            sellingLegalEntityId: input.sellingLegalEntityId,
            storefrontAppId: input.storefrontAppId,
          };
          return (yield* compare(draft)) ? Option.some(draft) : Option.none<PreviewDraft>();
        }),
      (saved) => restoreBuyer(input, baseline.value, saved, unchanged),
    );
  });

/** Save → (unchanged) → validate → preview → (unchanged) → activate → (changed). Stops at the first refusal. */
const change = (input: LifecycleInput, { layer, view }: Baseline) =>
  Effect.gen(function* changeOnce() {
    const original = groupOf(view.options);
    const flipped: CategoryGroup = original === 'ready' ? 'disabled' : 'ready';
    const target = { kind: STOREFRONT, storefrontAppId: input.storefrontAppId } as const;
    const saveStep = `save a draft that turns Category results ${flipped}`;
    const saved = yield* attempt(
      saveStep,
      'the next draft version as a new revision',
      input.owner.save(
        layerCandidate(input, view.draftVersion, {
          ...layer,
          fullSearch: { ...layer.fullSearch, categories: flipped === 'ready' },
        }),
        saveStep,
      ),
    );
    if (Option.isNone(saved)) {
      return;
    }
    const savedOk = saved.value.draftVersion === view.draftVersion + 1 && saved.value.revisionId !== view.revisionId;
    yield* note(saveStep, savedOk ? 'PASS' : 'FAIL', 'the next draft version as a new revision', {
      draftVersion: saved.value.draftVersion,
    });
    if (!savedOk) {
      return;
    }
    const { revisionId } = saved.value;
    const validateStep = 'validate the draft';
    const readyDraft = 'READY for exactly this draft at the active generation';
    const validated = yield* validateWhileUnitsBuild(
      input,
      { expected: readyDraft, step: validateStep },
      { expectedGeneration: view.generation, revisionId, target },
    );
    if (Option.isNone(validated)) {
      return;
    }
    if (awaitsGroupUnits(validated.value)) {
      yield* unitsStillBuilding(validateStep, readyDraft);
      return;
    }
    const ready =
      validated.value.outcome === 'READY' &&
      validated.value.revisionId === revisionId &&
      validated.value.observedGeneration === view.generation;
    yield* note(validateStep, ready ? 'PASS' : 'FAIL', readyDraft, {
      outcome: validated.value.outcome,
      problems: validated.value.problems.join(',') || 'none',
    });
    if (!ready) {
      return;
    }
    const nonce = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
    const previewStep = 'authorize a Guest preview of the draft';
    const preview = yield* attempt(
      previewStep,
      'a Staff preview authorization for this draft and storefront',
      input.owner.authorizePreview({
        executionNonce: nonce,
        intent: {
          kind: 'full_search',
          languageTag: STOREFRONT_LOCALE,
          pageSize: 24,
          purpose: 'text',
          query: input.query,
        },
        revisionId,
        storefrontAppId: input.storefrontAppId,
      }),
    );
    if (Option.isSome(preview)) {
      yield* note(previewStep, preview.value ? 'PASS' : 'FAIL', 'a Staff preview authorization for this draft');
    }
    yield* note(
      'compare the draft with live in a Guest preview',
      'BLOCKED',
      'a Guest test context delegated by a module key (preview.guest-test-scope), which the DEV proof does not hold',
    );
    yield* observed(
      'save, validation and preview leave the live answer as it was',
      original,
      yield* observeCategories(input.read, input.query, original, Duration.seconds(1)),
    );
    const activateStep = 'activate the validated draft';
    const activated = yield* attempt(
      activateStep,
      'the draft active at the next generation',
      input.owner.activate(
        {
          expectedGeneration: view.generation,
          operation: { kind: 'ACTIVATE', revisionId, validationId: validated.value.validationId },
          storefrontAppId: input.storefrontAppId,
        },
        activateStep,
      ),
    );
    if (Option.isNone(activated)) {
      return;
    }
    const live = activated.value.revisionId === revisionId && activated.value.generation === view.generation + 1;
    yield* note(activateStep, live ? 'PASS' : 'FAIL', 'the draft active at the next generation', {
      generation: activated.value.generation,
    });
    yield* observed(
      'the live answer shows the activated change',
      flipped,
      yield* observeCategories(input.read, input.query, flipped, input.timeout),
    );
  });

/**
 * Leaves the configuration as found. Unchanged: nothing to do. Changed: the original layer is saved again, validated,
 * and activated by a ROLLBACK to the original activation, so the draft head is the active revision again; then the
 * effective options, the revision fingerprint and the live answer must be those found.
 */
const restore = (input: LifecycleInput, { head, layer, view }: Baseline) =>
  Effect.gen(function* restoreOnce() {
    const step = 'configuration left exactly as found';
    const expected = 'the original effective options, revision fingerprint and live answer, draft head active';
    const now = yield* attempt(step, expected, input.owner.current);
    if (Option.isNone(now) || !('activationId' in now.value)) {
      return;
    }
    const current = now.value;
    if (current.draftVersion === view.draftVersion && current.activationId === view.activationId) {
      yield* note(step, 'PASS', expected, { changed: false });
      return;
    }
    const saveStep = 'restore: save the original storefront layer';
    const saved = yield* attempt(
      step,
      expected,
      input.owner.save(layerCandidate(input, current.draftVersion, layer), saveStep),
    );
    if (Option.isNone(saved)) {
      return;
    }
    const target = { kind: STOREFRONT, storefrontAppId: input.storefrontAppId } as const;
    const validated = yield* validateWhileUnitsBuild(
      input,
      { expected, step },
      { expectedGeneration: current.generation, revisionId: saved.value.revisionId, target },
      'restore: validate the original layer',
    );
    if (Option.isSome(validated) && awaitsGroupUnits(validated.value)) {
      yield* unitsStillBuilding(step, expected, { restoredDraft: saved.value.revisionId, validated: false });
      return;
    }
    if (Option.isNone(validated) || validated.value.outcome !== 'READY') {
      yield* note(step, 'FAIL', expected, { restoredDraft: saved.value.revisionId, validated: false });
      return;
    }
    const rolledBack = yield* attempt(
      step,
      expected,
      input.owner.activate(
        {
          expectedGeneration: current.generation,
          operation: { activationId: view.activationId, kind: 'ROLLBACK', validationId: validated.value.validationId },
          storefrontAppId: input.storefrontAppId,
        },
        'restore: roll back to the original activation',
      ),
    );
    if (Option.isNone(rolledBack)) {
      return;
    }
    const after = yield* attempt(step, expected, input.owner.current);
    const restoredHead = yield* attempt(step, expected, input.owner.revision(saved.value.draftVersion));
    const answer = yield* observeCategories(input.read, input.query, groupOf(view.options), input.timeout);
    const exact =
      Option.isSome(after) &&
      'activationId' in after.value &&
      after.value.revisionId === saved.value.revisionId &&
      after.value.activationId === rolledBack.value.activationId &&
      after.value.draftVersion === saved.value.draftVersion &&
      after.value.businessDefaultsVersion === view.businessDefaultsVersion &&
      sameOptions(after.value.options, view.options) &&
      Option.exists(restoredHead, (found) =>
        Option.exists(found, ({ fingerprint }) => fingerprint === head.fingerprint),
      ) &&
      answer.state === groupOf(view.options);
    yield* note(step, exact ? 'PASS' : 'FAIL', expected, {
      attempts: answer.attempts,
      categories: answer.state,
      changed: true,
      restoredRevision: saved.value.revisionId,
    });
  });

/**
 * The lifecycle. The restore runs once anything may have changed, also when a step failed, was refused or the run
 * was interrupted; it cannot itself be interrupted.
 */
export const runConfigurationLifecycle = (input: LifecycleInput) =>
  Effect.gen(function* lifecycle() {
    const baseline = yield* readBaseline(input);
    if (Option.isNone(baseline)) {
      return;
    }
    const original = groupOf(baseline.value.view.options);
    const live = yield* observeCategories(input.read, input.query, original, input.timeout);
    yield* observed('the live answer matches the active configuration', original, live);
    if (live.state !== original) {
      return;
    }
    yield* Effect.acquireUseRelease(
      Effect.succeed(baseline.value),
      (found) => change(input, found),
      (found) => restore(input, found),
    );
  });

const newId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

/** The live owner: demo-owner's session, a fresh gateway context per call, run-stable idempotency keys. */
export const liveConfigurationOwner = (
  session: StaffSession,
  runId: string,
  storefrontAppId: string,
  languageTag: string = STOREFRONT_LOCALE,
): ConfigurationOwner & { readonly authorizeBuyer: PreviewDraft['authorize'] } => {
  const target = { kind: STOREFRONT, storefrontAppId } as const;
  const read = <A,>(
    step: string,
    call: (
      bearer: Redacted.Redacted,
      correlation: string,
      options: { readonly baseUrl: string; readonly compositionRevision: string },
    ) => Effect.Effect<A, unknown>,
  ) =>
    Effect.gen(function* ownerRead() {
      const context = yield* ownerCallContext(session, OWNER_PHASE, step, AUDIENCE);
      const correlation = yield* newId;
      return yield* call(context.credential, correlation, {
        baseUrl: context.baseUrl,
        compositionRevision: context.compositionRevision,
      }).pipe(Effect.mapError((error) => ownerRefused(OWNER_PHASE, step, AUDIENCE, describeFailure(error))));
    });
  // Validations and activations share the history pages; a page need not hold the revision asked for.
  const historyPage = (cursor: string | undefined) =>
    read('search configuration history', (bearer, correlation, options) =>
      executeSearchConfigurationRevisionsWithAuthorization(
        cursor === undefined ? { limit: 100 } : { cursor, limit: 100 },
        Redacted.value(bearer),
        correlation,
        options,
      ),
    );
  const action = (step: string) => ({
    audience: AUDIENCE,
    idempotencyKey: idempotencyKey({ runId }, `configuration ${step}`),
    phase: OWNER_PHASE,
    session,
    step,
  });
  return {
    activate: (candidate, step) =>
      governedAction({
        ...action(step),
        candidate,
        execute: executeActivateStorefrontSearchConfigurationWithAuthorization,
        schema: ActivateStorefrontSearchConfigurationPayloadSchema,
      }),
    authorizeBuyer: (candidate, legalEntityId) =>
      Effect.gen(function* authorize() {
        const step = 'authorize preview';
        const request = yield* Schema.decodeUnknownEffect(StaffPreviewAuthorizeRequestSchema)(candidate).pipe(
          Effect.mapError(() =>
            ownerRefused(OWNER_PHASE, 'preview request', AUDIENCE, 'request refused by its schema'),
          ),
        );
        const context = yield* sellerContext(session, OWNER_PHASE, step, AUDIENCE, legalEntityId);
        return yield* executeStaffPreviewAuthorizeWithAuthorization(
          request,
          Redacted.value(context.credential),
          yield* newId,
          { baseUrl: context.baseUrl, compositionRevision: context.compositionRevision },
        ).pipe(Effect.mapError((error) => ownerRefused(OWNER_PHASE, step, AUDIENCE, describeFailure(error))));
      }),
    authorizePreview: (candidate) =>
      Schema.decodeUnknownEffect(StaffPreviewAuthorizeRequestSchema)(candidate).pipe(
        Effect.mapError(() => ownerRefused(OWNER_PHASE, 'preview request', AUDIENCE, 'request refused by its schema')),
        Effect.flatMap((request) =>
          read('authorize preview', (bearer, correlation, options) =>
            executeStaffPreviewAuthorizeWithAuthorization(request, Redacted.value(bearer), correlation, options),
          ),
        ),
        Effect.map((proof) => Redacted.value(proof).length > 0),
      ),
    current: read('current search configuration', (bearer, correlation, options) =>
      executeSearchConfigurationCurrentWithAuthorization(
        { languageTag, target },
        Redacted.value(bearer),
        correlation,
        options,
      ),
    ),
    revision: (revisionNumber) =>
      Effect.gen(function* findRevision() {
        const seen = new Set<string>();
        let cursor: string | undefined;
        for (;;) {
          const page = yield* historyPage(cursor);
          const found = page.items.find(
            (item) => item.kind === 'REVISION' && item.revision.revisionNumber === revisionNumber,
          );
          if (found?.kind === 'REVISION') {
            return Option.some(found.revision);
          }
          if (page.next === undefined || seen.has(page.next)) {
            return Option.none<Revision>();
          }
          seen.add(page.next);
          cursor = page.next;
        }
      }),
    save: (candidate, step) =>
      governedAction({
        ...action(step),
        candidate,
        execute: executeSaveStorefrontSearchConfigurationDraftWithAuthorization,
        schema: SaveStorefrontSearchConfigurationDraftPayloadSchema,
      }),
    validate: (candidate, step) =>
      governedAction({
        ...action(step),
        candidate,
        execute: executeValidateStorefrontSearchConfigurationWithAuthorization,
        schema: ValidateStorefrontSearchConfigurationPayloadSchema,
      }),
  };
};

export interface ConfigurationProofInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: PinnedConfig;
  readonly runId: string;
  readonly timeout: Duration.Duration;
  readonly token: string;
}

/** The lifecycle on the run's Storefront Client's storefront, as demo-owner, observed through a Guest reader. */
export const runConfigurationProof = (input: ConfigurationProofInput) =>
  Effect.gen(function* configurationProof() {
    const expected = 'demo-owner signed in and the Demo Storefront Client with a token';
    if (Option.isNone(input.actor) || Option.isNone(input.config.storefrontClient)) {
      yield* note('configuration lifecycle', 'BLOCKED', expected);
      return;
    }
    const client = input.config.storefrontClient.value;
    const session = input.actor.value;
    // The Guest reader uses the release-pinned bearer of every other storefront read.
    const done = yield* withGuestReader(input.config, client, (read) =>
      runConfigurationLifecycle({
        owner: liveConfigurationOwner(session, input.runId, client.storefrontAppId),
        query: noResultsWord(input.token),
        read,
        storefrontAppId: client.storefrontAppId,
        tenantId: session.tenantId,
        timeout: input.timeout,
      }),
    );
    if (Option.isNone(done)) {
      yield* note('configuration lifecycle', 'BLOCKED', expected);
    }
  });
