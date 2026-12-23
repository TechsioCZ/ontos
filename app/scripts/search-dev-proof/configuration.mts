import { Clock, Duration, Effect, Option, Redacted, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import {
  StorefrontSearchPreviewResponseSchema,
  StorefrontSearchResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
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
import { problemOf } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { newTally, noResultsWord, readAnswered } from './outcomes.mts';
import type { GuestRead } from './outcomes.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofRecorder, ProofVerdict } from './report.mts';
import { STOREFRONT_LOCALE, idempotencyKey, refusalFields } from './seed.mts';
import type { PinnedConfig } from './storefront.mts';
import { askPreview, openGuestReader } from './storefront.mts';

/*
 * The configuration lifecycle on the Demo storefront (#1764, #1771, #1772): read the active Storefront configuration,
 * save a draft that turns Category results the other way, validate it, authorize its Guest preview, compare it with live through the storefront's preview route, activate it, see the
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
  /** Staff receipt for this request and selling company. */
  readonly authorizePreview: (candidate: PreviewCandidate, legalEntityId: string) => OwnerCall<Redacted.Redacted>;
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
      const groupOrder = page?.state === 'results' ? page.groupOrder.join(',') : '';
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if (state === expected || elapsedMs + Duration.toMillis(POLL_INTERVAL) >= Duration.toMillis(timeout)) {
        return {
          attempts,
          elapsedMs,
          groupOrder,
          state,
          unavailable: tally.unavailable + tally.undeclared + tally.lost,
        };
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
  tenantTitle = false,
) =>
  Effect.gen(function* fingerprint() {
    const empty = yield* fingerprintConfigurationSection({ layers: [], schemaVersion: 1 });
    const section = yield* Schema.decodeUnknownEffect(ConfigurationJsonSchema)({
      layers: [
        { kind: STOREFRONT, options, storefrontAppId },
        ...(tenantTitle ? [{ kind: 'TENANT', options: { defaultSort: 'TITLE_ASC' } }] : []),
      ],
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

const COMPARE_STEP = 'compare the draft with live in a Guest preview';
/** The page both reads ask: the staff authorization and the storefront's preview carry the same size. */
const PREVIEW_PAGE = 24;
const previewAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchPreviewResponseSchema), {
  onExcessProperty: 'error',
});

/** The group order each side of one Guest preview answered, comma-joined like the live answer's. */
interface PreviewSides {
  readonly live: string;
  readonly proposed: string;
}
/** PASS when live shows the active group order and the draft the reversed one, neither with a Product. */
interface PreviewJudgment {
  readonly fields: ProofFields;
  readonly sides: Option.Option<PreviewSides>;
  readonly verdict: ProofVerdict;
}
const judgePreviewComparison = (
  answer: Exchange,
  expected: { readonly live: readonly string[]; readonly proposed: readonly string[] },
): PreviewJudgment => {
  const decoded = answer.status === 200 ? previewAnswer(answer.body) : Option.none();
  if (Option.isNone(decoded) || decoded.value.state !== 'comparison') {
    const previewState = Option.isSome(decoded) ? decoded.value.state : 'undecodable';
    return {
      fields: { problem: answer.status === 200 ? previewState : problemOf(answer), status: answer.status ?? 'none' },
      sides: Option.none(),
      verdict: 'FAIL',
    };
  }
  const { live, proposed } = decoded.value;
  const empty = (side: typeof live) => side.productIds.length === 0 && side.total === 0;
  const passes =
    live.groupOrder.join(',') === expected.live.join(',') &&
    proposed.groupOrder.join(',') === expected.proposed.join(',') &&
    empty(live) &&
    empty(proposed);
  return {
    fields: {
      liveOrder: live.groupOrder.join(','),
      liveTotal: live.total,
      proposedOrder: proposed.groupOrder.join(','),
      proposedTotal: proposed.total,
    },
    sides: Option.some({ live: live.groupOrder.join(','), proposed: proposed.groupOrder.join(',') }),
    verdict: passes ? 'PASS' : 'FAIL',
  };
};

export interface PreviewDraft {
  readonly authorize: ConfigurationOwner['authorizePreview'];
  readonly live: readonly string[];
  /** The active revision the draft was saved over: a receipt for the draft must not preview it. */
  readonly liveRevisionId: string;
  readonly proposed: readonly string[];
  readonly revisionId: string;
  readonly sellingLegalEntityId: string;
  readonly storefrontAppId: string;
}
export interface LifecycleInput {
  readonly afterActivation?: Effect.Effect<void, never, HttpClient.HttpClient>;
  readonly afterRollback?: Effect.Effect<void, never, HttpClient.HttpClient>;
  readonly owner: ConfigurationOwner;
  /** The configuration proof compares the preview (none: no Storefront Client token); G5 skips it. */
  readonly preview: Option.Option<
    (body: JsonBody) => Effect.Effect<Option.Option<Exchange>, never, HttpClient.HttpClient>
  >;
  readonly query: string;
  readonly read: GuestRead;
  readonly sellingLegalEntityId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
  readonly timeout: Duration.Duration;
  readonly validatedDraft?: Ref.Ref<Option.Option<PreviewDraft>>;
}

const note = (step: string, verdict: ProofVerdict, expected: string, fields: ProofFields = {}) =>
  record(check(PHASE, step, verdict, { expected, fields }));

/** Runs an owner call; a refusal is recorded as the step's FAIL and answers none. */
const attempt = <A,>(step: string, expected: string, call: OwnerCall<A>) =>
  Effect.matchEffect(call, {
    onFailure: (error) => note(step, 'FAIL', expected, refusalFields(error)).pipe(Effect.as(Option.none<A>())),
    onSuccess: (value) => Effect.succeed(Option.some(value)),
  });

const comparePreview = (
  input: LifecycleInput,
  authorized: { readonly nonce: string; readonly receipt: Redacted.Redacted; readonly revisionId: string },
  expected: { readonly live: readonly string[]; readonly proposed: readonly string[] },
) =>
  Effect.gen(function* compare() {
    if (Option.isNone(input.preview)) {
      return Option.none<PreviewSides>();
    }
    const body: JsonBody = {
      executionNonce: authorized.nonce,
      limit: PREVIEW_PAGE,
      locale: STOREFRONT_LOCALE,
      query: input.query,
      receipt: Redacted.value(authorized.receipt),
      revisionId: authorized.revisionId,
    };
    const answer = yield* input.preview.value(body);
    if (Option.isNone(answer)) {
      yield* note(COMPARE_STEP, 'BLOCKED', 'a Storefront Client token for the Guest preview route');
      return Option.none<PreviewSides>();
    }
    const comparison = judgePreviewComparison(answer.value, expected);
    yield* note(
      COMPARE_STEP,
      comparison.verdict,
      'the Guest preview answers live in the active group order and the draft in its reversed order, both without a Product for the no-results word',
      comparison.fields,
    );
    return comparison.sides;
  });

/**
 * The live Guest answer against one side of the Guest preview: before the activation the preview's live side must be
 * what Guests are answered, after it the draft side. No row when no preview was compared.
 */
const matchPreview = (
  step: string,
  previewed: Option.Option<string>,
  outcome: Effect.Success<ReturnType<typeof observeCategories>>,
) =>
  Option.match(previewed, {
    onNone: () => Effect.void,
    onSome: (groupOrder) =>
      note(
        step,
        outcome.state !== 'unanswered' && outcome.groupOrder === groupOrder ? 'PASS' : 'FAIL',
        `the live full search answers the group order ${groupOrder}`,
        { answered: outcome.groupOrder, categories: outcome.state, previewed: groupOrder },
      ),
  });

/**
 * Validates, and validates again while the only blocking reason is a group unit that does not serve yet (the runner
 * builds it), until it serves or the run's timeout passes. A refusal is the step's FAIL and answers none.
 */
const validateWhileUnitsBuild = (
  input: DraftScope,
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

type DraftScope = Pick<LifecycleInput, 'owner' | 'storefrontAppId' | 'sellingLegalEntityId' | 'tenantId' | 'timeout'>;
const readBaseline = (input: DraftScope, reverted = false) =>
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
  input: DraftScope,
  expectedDraftVersion: number,
  options: SearchOptionsPatch,
): SaveCandidate => ({
  expectedDraftVersion,
  options: [{ kind: STOREFRONT, options, storefrontAppId: input.storefrontAppId }],
  target: { kind: STOREFRONT, storefrontAppId: input.storefrontAppId },
});

// Per execution, never inferred from matching content or a later read.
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
            authorize: input.owner.authorizePreview,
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
const change = (input: LifecycleInput, { layer, view }: Baseline, writes: ProofWrites) =>
  Effect.gen(function* changeOnce() {
    const original = groupOf(view.options);
    const flipped: CategoryGroup = original === 'ready' ? 'disabled' : 'ready';
    const proposedOrder = [...view.options.groupOrder].toReversed();
    const target = { kind: STOREFRONT, storefrontAppId: input.storefrontAppId } as const;
    const saveStep = `save a draft that turns Category results ${flipped}`;
    const saved = yield* attempt(
      saveStep,
      'the next draft version as a new revision',
      input.owner.save(
        layerCandidate(input, view.draftVersion, {
          ...layer,
          fullSearch: { ...layer.fullSearch, categories: flipped === 'ready' },
          groupOrder: proposedOrder,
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
    writes.saved = saved.value;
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
    if (input.validatedDraft !== undefined) {
      yield* Ref.set(
        input.validatedDraft,
        Option.some({
          authorize: input.owner.authorizePreview,
          live: view.options.groupOrder,
          liveRevisionId: view.revisionId,
          proposed: proposedOrder,
          revisionId,
          sellingLegalEntityId: input.sellingLegalEntityId,
          storefrontAppId: input.storefrontAppId,
        }),
      );
    }
    const nonce = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
    const previewStep = 'authorize a Guest preview of the draft';
    const receipt = yield* attempt(
      previewStep,
      'a Staff preview authorization for this draft and storefront',
      input.owner.authorizePreview(
        {
          executionNonce: nonce,
          intent: {
            kind: 'full_search',
            languageTag: STOREFRONT_LOCALE,
            pageSize: PREVIEW_PAGE,
            purpose: 'text',
            query: input.query,
          },
          revisionId,
          storefrontAppId: input.storefrontAppId,
        },
        input.sellingLegalEntityId,
      ),
    );
    const previewed = yield* Option.match(receipt, {
      onNone: () => Effect.succeed(Option.none<PreviewSides>()),
      onSome: (proof) =>
        note(previewStep, 'PASS', 'a Staff preview authorization for this draft').pipe(
          Effect.andThen(
            comparePreview(
              input,
              { nonce, receipt: proof, revisionId },
              { live: view.options.groupOrder, proposed: proposedOrder },
            ),
          ),
        ),
    });
    const unmoved = yield* observeCategories(input.read, input.query, original, Duration.seconds(1));
    yield* observed('save, validation and preview leave the live answer as it was', original, unmoved);
    yield* matchPreview(
      'the live side of the Guest preview is the live answer',
      previewed.pipe(Option.map((sides) => sides.live)),
      unmoved,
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
    if (live) {
      writes.activated = activated.value;
    }
    yield* note(activateStep, live ? 'PASS' : 'FAIL', 'the draft active at the next generation', {
      generation: activated.value.generation,
    });
    if (live && input.afterActivation) {
      yield* input.afterActivation;
    }
    const changed = yield* observeCategories(input.read, input.query, flipped, input.timeout);
    yield* observed('the live answer shows the activated change', flipped, changed);
    yield* matchPreview(
      'the activated live answer is the draft the Guest preview showed',
      previewed.pipe(Option.map((sides) => sides.proposed)),
      changed,
    );
  });

/**
 * Leaves the configuration as found. Unchanged: nothing to do. Changed: the original layer is saved again, validated,
 * and activated by a ROLLBACK to the original activation, so the draft head is the active revision again; then the
 * effective options, the revision fingerprint and the live answer must be those found.
 */
const reportRestore = (exact: boolean, input: LifecycleInput) =>
  exact && input.afterRollback ? input.afterRollback : Effect.void;
const restore = (input: LifecycleInput, { head, layer, view }: Baseline, writes: ProofWrites) =>
  Effect.gen(function* restoreOnce() {
    const step = 'configuration left exactly as found';
    const expected = 'the original effective options, revision fingerprint and live answer, draft head active';
    const owned = yield* ownedHead(input.owner, step, view, writes);
    if (Option.isNone(owned)) {
      return;
    }
    const current = owned.value;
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
    if (Option.isNone(yield* ownedHead(input.owner, step, current, { saved: saved.value }))) {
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
    yield* reportRestore(exact, input);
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
      Effect.sync((): ProofWrites => ({})),
      (writes) => change(input, baseline.value, writes),
      (writes) => restore(input, baseline.value, writes),
    );
  });

const newId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

/** The live owner: demo-owner's session, a fresh gateway context per call, run-stable idempotency keys. */
export const liveConfigurationOwner = (
  session: StaffSession,
  runId: string,
  storefrontAppId: string,
  languageTag: string = STOREFRONT_LOCALE,
): ConfigurationOwner => {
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
    authorizePreview: (candidate, legalEntityId) =>
      Effect.gen(function* authorize() {
        const step = 'authorize preview';
        const request = yield* Schema.decodeUnknownEffect(StaffPreviewAuthorizeRequestSchema)(candidate).pipe(
          Effect.mapError(() =>
            ownerRefused(OWNER_PHASE, 'preview request', AUDIENCE, 'request refused by its schema'),
          ),
        );
        const context = yield* ownerCallContext(session, OWNER_PHASE, step, AUDIENCE, legalEntityId);
        return yield* executeStaffPreviewAuthorizeWithAuthorization(
          request,
          Redacted.value(context.credential),
          yield* newId,
          { baseUrl: context.baseUrl, compositionRevision: context.compositionRevision },
        ).pipe(Effect.mapError((error) => ownerRefused(OWNER_PHASE, step, AUDIENCE, describeFailure(error))));
      }),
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
      return Option.none<PreviewDraft>();
    }
    const client = input.config.storefrontClient.value;
    const guest = yield* openGuestReader(input.config, client);
    if (Option.isNone(guest)) {
      yield* note('configuration lifecycle', 'BLOCKED', expected);
      return Option.none<PreviewDraft>();
    }
    const session = input.actor.value;
    const validatedDraft = yield* Ref.make(Option.none<PreviewDraft>());
    yield* runConfigurationLifecycle({
      owner: liveConfigurationOwner(session, input.runId, client.storefrontAppId),
      preview: Option.some((body: JsonBody) => askPreview(input.config, client, body)),
      query: noResultsWord(input.token),
      read: guest.value,
      sellingLegalEntityId: client.sellingLegalEntityId,
      storefrontAppId: client.storefrontAppId,
      tenantId: session.tenantId,
      timeout: input.timeout,
      validatedDraft,
    });
    return yield* Ref.get(validatedDraft);
  });
