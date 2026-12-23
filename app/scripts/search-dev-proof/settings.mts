import { Clock, Context, Duration, Effect, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import { StorefrontProductSearchResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontProductSearchResults } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { SaveTenantSearchConfigurationDraftPayloadSchema } from '../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import { executeSaveTenantSearchConfigurationDraftWithAuthorization } from '../../verticals/commerce-search/src/api/save-tenant-search-configuration-draft-action-client.ts';
import { liveLexiconOwner } from './lexicon.mts';
import type { LexiconOwner } from './lexicon.mts';
import { SaveStorefrontSearchMerchandisingDraftPayloadSchema } from '../../verticals/commerce-search/shared/actions/save-search-merchandising-draft.ts';
import { SearchConfigurationCapabilitiesRequestSchema } from '../../verticals/commerce-search/shared/apis/search-configuration-capabilities.ts';
import type {
  CapabilitiesView,
  ConfigurationRevisionsPage,
  ConfigurationView,
} from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import { SearchOptionsSchema } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import type { SearchOptionsPatch } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import { executeSaveStorefrontSearchMerchandisingDraftWithAuthorization } from '../../verticals/commerce-search/src/api/save-storefront-search-merchandising-draft-action-client.ts';
import { executeSearchConfigurationCapabilitiesWithAuthorization } from '../../verticals/commerce-search/src/api/search-configuration-capabilities-client.ts';
import { describeFailure, ownerRefused } from '../search-local/outcomes.mts';
import type { HarnessPhase, HarnessStepError } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { ownerCallContext } from '../search-local/session.mts';
import type { StaffSession } from '../search-local/session.mts';
import type { StorefrontClient } from './config.mts';
import { layerFingerprint, liveConfigurationOwner, ownedHead, storefrontLayer } from './configuration.mts';
import type { ConfigurationOwner, ProofWrites } from './configuration.mts';
import type { JsonBody } from './http.mts';
import { newTally, readAnswered } from './outcomes.mts';
import type { GuestRead } from './outcomes.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofRecorder, ProofVerdict } from './report.mts';
import { STOREFRONT_LOCALE, idempotencyKey, refusalFields } from './seed.mts';

/*
 * One governed settings change on the Demo storefront, observed in real Guest answers and rolled back (#1768, #1770,
 * #1772). Like the configuration lifecycle (`configuration.mts`) it edits only what it can put back exactly: it reads
 * the active Storefront configuration, reproduces the active revision's fingerprint from the storefront layer alone
 * (no Lexicon, no Merchandising, no other layer, no pending draft), and otherwise changes nothing and reports BLOCKED.
 * Then it saves the change, validates it (READY at the active generation), activates it and polls the live answer to
 * the freshness bound. The restore always runs once anything may have changed, also on a failure or interruption: it
 * saves the original configuration again, validates it, rolls back to the original activation and then requires the
 * original effective options, revision fingerprint, draft head and live answer. Step names carry the check's label,
 * so the run-stable idempotency keys of two checks never meet.
 */

const PHASE = 'configuration';
const OWNER_PHASE: HarnessPhase = 'storefront';
const AUDIENCE = 'commerce-search';
const STOREFRONT = 'STOREFRONT' as const;
const POLL_INTERVAL = Duration.seconds(1);

type Revision = Extract<ConfigurationRevisionsPage['items'][number], { readonly kind: 'REVISION' }>['revision'];
export type ActiveView = Extract<ConfigurationView, { readonly activationId: string }>;
/** What an owner call may need from the run: HTTP and fresh correlation ids. */
type OwnerCall<A> = Effect.Effect<A, HarnessStepError, HttpClient.HttpClient | SecureRandom.SecureRandom>;
type Saved = Effect.Success<ReturnType<ConfigurationOwner['save']>>;
export type MerchandisingCandidate = typeof SaveStorefrontSearchMerchandisingDraftPayloadSchema.Encoded;

/** What the capabilities read answers that the checks use: what is installed, and usable now, for which scope. */
export type CapabilitiesFound = Pick<CapabilitiesView, 'installed' | 'scope' | 'usableNow'>;

/** The Commerce Search owner as the settings checks use it: the lifecycle owner, its capabilities and merchandising. */
export interface SettingsOwner extends ConfigurationOwner {
  readonly capabilities: OwnerCall<CapabilitiesFound>;
  readonly saveMerchandising: (candidate: MerchandisingCandidate, step: string) => OwnerCall<Saved>;
}

export interface SettingsInput {
  readonly owner: SettingsOwner;
  /** Words that find records already in the OntOS Demo tenant (`--existing-query`), to look for data with. */
  readonly queries: readonly string[];
  readonly read: GuestRead;
  readonly storefrontAppId: string;
  readonly tenantId: string;
  readonly timeout: Duration.Duration;
  /** The run token: `noResultsWord(token)` asks a question no record answers. */
  readonly token: string;
}

/** What a check found and must leave: the active view, its draft head and its storefront layer. */
interface SettingsBaseline {
  readonly head: Revision;
  readonly layer: SearchOptionsPatch;
  readonly view: ActiveView;
}

/** Whether one live answer is the one the configuration in force must give, with the fields that show it. */
interface Observation {
  readonly fields: ProofFields;
  readonly matches: boolean;
}
/** Which configuration the live answer must show: the one found, or the change. */
const ExpectedSchema = Schema.Literals(['changed', 'original']);
export type Expected = typeof ExpectedSchema.Type;

/**
 * The only Tenant save the proof sends: an options layer. Adopting a newer business defaults version is the operator's
 * deliberate step on DEV (README, DEV preconditions), never the proof's.
 */
export type TenantOptionsSave = Extract<
  typeof SaveTenantSearchConfigurationDraftPayloadSchema.Encoded,
  { readonly options: unknown }
>;

/** One change: how to save it and how to save the original back, and what the live answer must show for each. */
export interface TenantSortOwner extends Pick<LexiconOwner, 'activateTenant' | 'validateTenant'> {
  readonly saveOptions: (candidate: TenantOptionsSave, step: string) => OwnerCall<Saved>;
}
const tenantTarget = { kind: 'TENANT' } as const;
export const liveTenantSortOwner = (session: StaffSession, runId: string, storefrontAppId: string): TenantSortOwner => {
  const { activateTenant, validateTenant } = liveLexiconOwner(session, runId, storefrontAppId);
  return {
    activateTenant,
    saveOptions: (candidate, step) =>
      governedAction({
        audience: AUDIENCE,
        candidate,
        execute: executeSaveTenantSearchConfigurationDraftWithAuthorization,
        idempotencyKey: idempotencyKey({ runId }, `configuration ${step}`),
        phase: OWNER_PHASE,
        schema: SaveTenantSearchConfigurationDraftPayloadSchema,
        session,
        step,
      }),
    validateTenant,
  };
};
export interface SettingsChange {
  readonly afterChange?: Effect.Effect<void, never, HttpClient.HttpClient | ProofRecorder | SecureRandom.SecureRandom>;
  readonly apply: (expectedDraftVersion: number, step: string) => OwnerCall<Saved>;
  /** In step names: `save a draft that <describe>`. */
  readonly describe: string;
  /** Validate only. Even an unexpected READY must never reach activation. */
  readonly expectedProblem?: string | undefined;
  readonly observe: (expected: Expected) => Effect.Effect<Observation, never, HttpClient.HttpClient | ProofRecorder>;
  readonly revert: (expectedDraftVersion: number, step: string) => OwnerCall<Saved>;
  readonly rollbackSource?: string;
  readonly tenant?: TenantSortOwner;
}

export const note = (step: string, verdict: ProofVerdict, expected: string, fields: ProofFields = {}) =>
  record(check(PHASE, step, verdict, { expected, fields }));

/** Runs an owner call; a refusal is recorded as the step's FAIL and answers none. */
export const attempt = <A,>(step: string, expected: string, call: OwnerCall<A>) =>
  Effect.matchEffect(call, {
    onFailure: (error) => note(step, 'FAIL', expected, refusalFields(error)).pipe(Effect.as(Option.none<A>())),
    onSuccess: (value) => Effect.succeed(Option.some(value)),
  });

const listingAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResponseSchema), {
  onExcessProperty: 'error',
});

/** One Guest listing, waited out while Search is unavailable or catching up; `none` unless strict HTTP 200 results. */
export const askListing = (read: GuestRead, body: JsonBody, timeout: Duration.Duration) =>
  Effect.gen(function* listing() {
    const { answer } = yield* readAnswered(read, 'listing', body, timeout, newTally());
    const page = answer.status === 200 ? Option.getOrUndefined(listingAnswer(answer.body)) : undefined;
    return page?.state === 'results'
      ? Option.some<StorefrontProductSearchResults>(page)
      : Option.none<StorefrontProductSearchResults>();
  });

/** Observes the live answer until it is the expected one or the bound passes; the last observation is judged. */
const pollObservation = (change: SettingsChange, expected: Expected, timeout: Duration.Duration) =>
  Effect.gen(function* poll() {
    const started = yield* Clock.currentTimeMillis;
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const seen = yield* change.observe(expected);
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if (seen.matches || elapsedMs + Duration.toMillis(POLL_INTERVAL) >= Duration.toMillis(timeout)) {
        return { ...seen, fields: { ...seen.fields, attempts, elapsedMs: Math.round(elapsedMs) } };
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

const target = (storefrontAppId: string) => ({ kind: STOREFRONT, storefrontAppId }) as const;

/**
 * The active Storefront configuration of this tenant, storefront and language, when the check can put it back exactly:
 * its draft head is the active revision and its storefront layer alone reproduces the revision fingerprint.
 */
export const readSettingsBaseline = (input: SettingsInput, label: string, tenantTitle = false) =>
  Effect.gen(function* baseline() {
    const step = `${label}: read and reproduce the active storefront configuration`;
    const expected = tenantTitle
      ? 'active draft with only the original storefront options and Tenant title default'
      : 'an active configuration of this tenant, storefront and language whose draft head is the active revision ' +
        'and whose storefront layer alone reproduces the revision fingerprint';
    const view = yield* attempt(step, expected, input.owner.current);
    if (Option.isNone(view)) {
      return Option.none<SettingsBaseline>();
    }
    const active = view.value;
    if (
      !('activationId' in active) ||
      active.scope.tenantId !== input.tenantId ||
      active.scope.storefrontAppId !== input.storefrontAppId ||
      active.scope.languageTag !== STOREFRONT_LOCALE
    ) {
      yield* note(step, 'FAIL', expected, { active: 'activationId' in active });
      return Option.none<SettingsBaseline>();
    }
    const head = yield* attempt(step, expected, input.owner.revision(active.draftVersion));
    if (Option.isNone(head)) {
      return Option.none<SettingsBaseline>();
    }
    const fields = { draftVersion: active.draftVersion, generation: active.generation };
    if (Option.isNone(head.value) || head.value.value.revisionId !== active.revisionId) {
      // Someone's pending draft: replacing it would lose their work. Nothing is changed.
      yield* note(step, 'BLOCKED', expected, { ...fields, pendingDraft: true });
      return Option.none<SettingsBaseline>();
    }
    const layer = storefrontLayer(active, input.storefrontAppId);
    const reproduced = Option.isSome(layer)
      ? yield* layerFingerprint(active.businessDefaultsVersion, input.storefrontAppId, layer.value, tenantTitle)
      : 'unreproducible';
    if (Option.isNone(layer) || reproduced !== head.value.value.fingerprint) {
      // Other layers or sections (Lexicon, Merchandising), or a value the read cannot attribute.
      yield* note(step, 'BLOCKED', expected, { ...fields, reproduced: false });
      return Option.none<SettingsBaseline>();
    }
    yield* note(step, 'PASS', expected, { ...fields, reproduced: true });
    return Option.some<SettingsBaseline>({ head: head.value.value, layer: layer.value, view: active });
  });

// A field switch changes the indexed profile. Validation schedules preparation; ask again with a fresh
// invocation while only profile or group generations are missing, including on the way back to the original activation.
export const preparing = (problems: readonly string[]) =>
  problems.length > 0 &&
  problems.every((problem) => problem === 'PROFILE_GENERATION_REQUIRED' || problem === 'GROUP_GENERATION_REQUIRED');
const validateProfile = (
  input: SettingsInput,
  validate: (callStep: string) => ReturnType<SettingsOwner['validate']>,
  step: string,
) =>
  Effect.gen(function* waitForProfile() {
    const start = yield* Clock.currentTimeMillis;
    for (let n = 0; ; n += 1) {
      const result = yield* validate(n === 0 ? step : `${step}: profile ${n}`);
      const elapsed = (yield* Clock.currentTimeMillis) - start;
      if (
        result.outcome === 'READY' ||
        !preparing(result.problems) ||
        elapsed + Duration.toMillis(POLL_INTERVAL) >= Duration.toMillis(input.timeout)
      ) {
        return result;
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

/** The layer a change edits: a Tenant change validates and activates the Tenant layer, any other this storefront's. */
const layerOwner = (input: SettingsInput, { tenant }: SettingsChange) => ({
  activate: (candidate: Omit<Parameters<SettingsOwner['activate']>[0], 'storefrontAppId'>, step: string) =>
    tenant
      ? tenant.activateTenant(candidate, step)
      : input.owner.activate({ ...candidate, storefrontAppId: input.storefrontAppId }, step),
  validate: (expectedGeneration: number, revisionId: string) => (step: string) =>
    tenant
      ? tenant.validateTenant({ expectedGeneration, revisionId, target: tenantTarget }, step)
      : input.owner.validate({ expectedGeneration, revisionId, target: target(input.storefrontAppId) }, step),
});

const sameOptions = Schema.toEquivalence(SearchOptionsSchema);
/**
 * After an expected validation refusal: the refused draft may stay stored as the draft head (the lifecycle saves any
 * well-formed draft and refuses at validation), but it must never become active. The activation, generation, active
 * revision, effective options and the live answer stay those found for the whole freshness bound.
 */
const checkRefusal = (input: SettingsInput, label: string, view: ActiveView, change: SettingsChange) =>
  Effect.gen(function* unchanged() {
    const step = `${label}: the refused draft is never activated and the live answer stays`;
    const expected =
      'original activation, generation, active revision, options and served profile throughout the freshness bound';
    const started = yield* Clock.currentTimeMillis;
    const bound = Duration.toMillis(input.timeout);
    const interval = Math.min(Duration.toMillis(POLL_INTERVAL), bound / 2);
    for (;;) {
      const current = yield* attempt(step, expected, input.owner.current);
      if (Option.isNone(current)) {
        return;
      }
      const now = current.value;
      const answer = yield* change.observe('original');
      const exact =
        'activationId' in now &&
        now.activationId === view.activationId &&
        now.generation === view.generation &&
        now.revisionId === view.revisionId &&
        sameOptions(now.options, view.options) &&
        answer.matches;
      const elapsed = (yield* Clock.currentTimeMillis) - started;
      if (!exact || elapsed >= bound) {
        yield* note(step, exact ? 'PASS' : 'FAIL', expected, { ...answer.fields, generation: now.generation });
        return;
      }
      yield* Effect.sleep(Duration.millis(Math.min(interval, bound - elapsed)));
    }
  });

const validationExpectation = (change: SettingsChange) =>
  change.expectedProblem === undefined
    ? 'READY for exactly this draft at the active generation'
    : `BLOCKED for ${change.expectedProblem} alone, at the active generation`;

type Validated = Effect.Success<ReturnType<ConfigurationOwner['validate']>>;
/** BLOCKED for exactly this draft at the active generation, for the expected problem and nothing else. */
const refusedAlone = (validated: Validated, revisionId: string, generation: number, problem: string) =>
  validated.outcome === 'BLOCKED' &&
  validated.revisionId === revisionId &&
  validated.observedGeneration === generation &&
  validated.problems.length > 0 &&
  validated.problems.every((found) => found === problem);

/**
 * Notes the validation against what the change expects: the expected refusal alone, or READY for exactly this draft
 * at the active generation (a profile or group generation still preparing is BLOCKED). True only for a READY draft
 * that may go on to activation; an expected refusal never does.
 */
const judgeValidation = (
  change: SettingsChange,
  step: string,
  validated: Validated,
  revisionId: string,
  generation: number,
) =>
  Effect.gen(function* judge() {
    const expected = validationExpectation(change);
    const fields = { outcome: validated.outcome, problems: validated.problems.join(',') || 'none' };
    if (change.expectedProblem !== undefined) {
      const refused = refusedAlone(validated, revisionId, generation, change.expectedProblem);
      yield* note(step, refused ? 'PASS' : 'FAIL', expected, fields);
      return false;
    }
    const ready =
      validated.outcome === 'READY' &&
      validated.revisionId === revisionId &&
      validated.observedGeneration === generation;
    const unavailable = validated.outcome === 'BLOCKED' && preparing(validated.problems);
    const verdict = unavailable ? 'BLOCKED' : 'FAIL';
    yield* note(step, ready ? 'PASS' : verdict, expected, fields);
    return ready;
  });

// A nested merchandising proof must start at the outer proof's receipt. Only its
// acknowledged rollback can advance the outer frame's expected head.
interface SettingsFrame extends ProofWrites {
  prior: ActiveView;
}
const ParentFrame = Context.Reference<SettingsFrame | null>('search-dev-proof/ParentFrame', {
  defaultValue: () => null,
});

/** Save → validate → activate → (changed live). Stops at the first refusal; the restore follows in any case. */
const applyChange = (
  input: SettingsInput,
  label: string,
  { view }: SettingsBaseline,
  change: SettingsChange,
  writes: SettingsFrame,
) =>
  Effect.gen(function* applyOnce() {
    const layer = layerOwner(input, change);
    const saveStep = `${label}: save a draft that ${change.describe}`;
    const savedExpected = 'the next draft version as a new revision';
    const saved = yield* attempt(saveStep, savedExpected, change.apply(view.draftVersion, saveStep));
    if (Option.isNone(saved)) {
      return;
    }
    const savedOk = saved.value.draftVersion === view.draftVersion + 1 && saved.value.revisionId !== view.revisionId;
    yield* note(saveStep, savedOk ? 'PASS' : 'FAIL', savedExpected, { draftVersion: saved.value.draftVersion });
    if (!savedOk) {
      return;
    }
    writes.saved = saved.value;
    const { revisionId } = saved.value;
    const validateStep = `${label}: validate the draft`;
    const readyExpected = validationExpectation(change);
    const validated = yield* attempt(
      validateStep,
      readyExpected,
      validateProfile(input, layer.validate(view.generation, revisionId), validateStep),
    );
    if (Option.isNone(validated)) {
      return;
    }
    if (!(yield* judgeValidation(change, validateStep, validated.value, revisionId, view.generation))) {
      return;
    }
    const activateStep = `${label}: activate the validated draft`;
    const activeExpected = 'the draft active at the next generation';
    const candidate = {
      expectedGeneration: view.generation,
      operation: { kind: 'ACTIVATE' as const, revisionId, validationId: validated.value.validationId },
    };
    const activated = yield* attempt(activateStep, activeExpected, layer.activate(candidate, activateStep));
    if (Option.isNone(activated)) {
      return;
    }
    const live = activated.value.revisionId === revisionId && activated.value.generation === view.generation + 1;
    if (live) {
      writes.activated = activated.value;
    }
    yield* note(activateStep, live ? 'PASS' : 'FAIL', activeExpected, { generation: activated.value.generation });
    const seen = yield* pollObservation(change, 'changed', input.timeout);
    yield* note(
      `${label}: the live answer shows the activated change`,
      seen.matches ? 'PASS' : 'FAIL',
      `the live answer ${change.describe}`,
      seen.fields,
    );
    if (live && seen.matches && change.afterChange) {
      yield* change.afterChange.pipe(Effect.updateService(ParentFrame, () => writes));
    }
  });

// A Tenant activation cannot roll back to the original storefront activation. Remove the
// Tenant layer first, then restore and verify the original storefront head in the same frame.
const clearTenantSort = (
  owner: Pick<ConfigurationOwner, 'current' | 'revision'>,
  tenant: TenantSortOwner | undefined,
  current: ActiveView,
  label: string,
) =>
  Effect.gen(function* clear() {
    if (!tenant) {
      return Option.some(current);
    }
    const step = `${label}: clear Tenant default`;
    const expected = 'empty Tenant options validated and activated';
    const saved = yield* attempt(
      step,
      expected,
      tenant.saveOptions(
        { expectedDraftVersion: current.draftVersion, options: [], target: tenantTarget },
        `${step} save`,
      ),
    );
    if (Option.isNone(saved)) {
      return Option.none<ActiveView>();
    }
    const { revisionId } = saved.value;
    const expectedGeneration = current.generation;
    const validated = yield* attempt(
      step,
      expected,
      tenant.validateTenant({ expectedGeneration, revisionId, target: tenantTarget }, `${step} validate`),
    );
    if (
      Option.isNone(validated) ||
      validated.value.outcome !== 'READY' ||
      validated.value.revisionId !== revisionId ||
      validated.value.observedGeneration !== expectedGeneration
    ) {
      yield* note(step, 'FAIL', expected);
      return Option.none<ActiveView>();
    }
    if (Option.isNone(yield* ownedHead(owner, step, current, { saved: saved.value }))) {
      return Option.none<ActiveView>();
    }
    const activated = yield* attempt(
      step,
      expected,
      tenant.activateTenant(
        { expectedGeneration, operation: { kind: 'ACTIVATE', revisionId, validationId: validated.value.validationId } },
        `${step} activate`,
      ),
    );
    if (Option.isNone(activated)) {
      return Option.none<ActiveView>();
    }
    const valid = activated.value.revisionId === revisionId && activated.value.generation === expectedGeneration + 1;
    yield* note(step, valid ? 'PASS' : 'FAIL', expected);
    if (!valid) {
      return Option.none<ActiveView>();
    }
    return yield* ownedHead(owner, step, current, { activated: activated.value, saved: saved.value });
  });
const recoveryStep = 'ranking: no Tenant title default left by an earlier run';
/** The Tenant layer holds exactly `defaultSort: TITLE_ASC`: the only key whose value comes from the Tenant. */
const titleLayer = ({ options, provenance }: ConfigurationView) => {
  const tenantKeys = Object.keys(provenance).filter((key) => provenance[key]?.kind === 'TENANT');
  return options.defaultSort === 'TITLE_ASC' && tenantKeys.length === 1 && tenantKeys[0] === 'defaultSort';
};
/** A shared principal and a matching sort cannot identify a previous run's activation. */
export const checkTenantTitle = (owner: Pick<ConfigurationOwner, 'current'>) =>
  Effect.gen(function* inspect() {
    const expected =
      'Review the active Tenant TITLE_ASC revision with its operator before retrying; no run receipt proves ownership';
    const view = yield* attempt(recoveryStep, expected, owner.current);
    if (Option.isNone(view)) {
      return;
    }
    const found = view.value;
    if (!('activationId' in found) || !titleLayer(found)) {
      yield* note(recoveryStep, 'PASS', expected, { leftover: false });
      return;
    }
    yield* note(recoveryStep, 'FAIL', expected, {
      activationId: found.activationId,
      generation: found.generation,
      leftover: true,
      revisionId: found.revisionId,
    });
  });
const advanceParent = (
  current: ActiveView,
  saved: Saved,
  activation: Effect.Success<ReturnType<ConfigurationOwner['activate']>>,
) =>
  Effect.gen(function* advance() {
    const parent = yield* ParentFrame;
    if (parent && activation.revisionId === saved.revisionId && activation.generation === current.generation + 1) {
      parent.prior = current;
      parent.saved = saved;
      parent.activated = activation;
    }
  });

const rollbackId = (change: SettingsChange, view: ActiveView) => change.rollbackSource ?? view.activationId;
/**
 * Leaves the configuration as found. Unchanged: nothing to do. Changed: the original is saved again, validated and
 * activated by a ROLLBACK to the original activation, so the draft head is the active revision again; then the
 * effective options, the revision fingerprint and the live answer must be those found.
 */
const restoreChange = (
  input: SettingsInput,
  label: string,
  { head, view }: SettingsBaseline,
  change: SettingsChange,
  writes: SettingsFrame,
) =>
  Effect.gen(function* restoreOnce() {
    const step = `${label}: rolled back and left exactly as found`;
    const expected =
      'the original activation rolled back to, with the original effective options, revision fingerprint and live ' +
      'answer, draft head active';
    const now = yield* ownedHead(input.owner, step, writes.prior, writes);
    if (Option.isNone(now)) {
      return;
    }
    const cleared = yield* clearTenantSort(input.owner, change.tenant, now.value, label);
    if (Option.isNone(cleared)) {
      yield* note(step, 'FAIL', expected);
      return;
    }
    const current = cleared.value;
    const saved = yield* attempt(
      step,
      expected,
      change.revert(current.draftVersion, `${label}: restore: save the original configuration`),
    );
    if (Option.isNone(saved)) {
      return;
    }
    const validated = yield* attempt(
      step,
      expected,
      validateProfile(
        input,
        (callStep) =>
          input.owner.validate(
            {
              expectedGeneration: current.generation,
              revisionId: saved.value.revisionId,
              target: target(input.storefrontAppId),
            },
            callStep,
          ),
        `${label}: restore: validate the original configuration`,
      ),
    );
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
          operation: {
            activationId: rollbackId(change, view),
            kind: 'ROLLBACK',
            validationId: validated.value.validationId,
          },
          storefrontAppId: input.storefrontAppId,
        },
        `${label}: restore: roll back to the original activation`,
      ),
    );
    if (Option.isNone(rolledBack)) {
      return;
    }
    yield* advanceParent(current, saved.value, rolledBack.value);
    const after = yield* attempt(step, expected, input.owner.current);
    const restoredHead = yield* attempt(step, expected, input.owner.revision(saved.value.draftVersion));
    const answer = yield* pollObservation(change, 'original', input.timeout);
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
      answer.matches;
    yield* note(step, exact ? 'PASS' : 'FAIL', expected, {
      ...answer.fields,
      changed: true,
      liveAnswer: answer.matches ? 'original' : 'other',
      restoredRevision: saved.value.revisionId,
    });
  });

/**
 * The live answer must first be the one the active configuration gives; then the change is made and the restore runs
 * once anything may have changed, also when a step failed, was refused or the run was interrupted. The restore itself
 * cannot be interrupted.
 */
export const runSettingsChange = (
  input: SettingsInput,
  label: string,
  baseline: SettingsBaseline,
  change: SettingsChange,
) =>
  Effect.gen(function* settingsChange() {
    const parent = yield* ParentFrame;
    if (
      parent &&
      (parent.saved?.draftVersion !== baseline.view.draftVersion ||
        parent.saved.revisionId !== baseline.head.revisionId ||
        parent.activated?.activationId !== baseline.view.activationId ||
        parent.activated.generation !== baseline.view.generation ||
        parent.activated.revisionId !== baseline.view.revisionId)
    ) {
      yield* note(label, 'FAIL', 'nested change starts at the acknowledged outer configuration', {
        ownershipConfirmed: false,
      });
      return;
    }
    const original = yield* pollObservation(change, 'original', input.timeout);
    yield* note(
      `${label}: the live answer matches the active configuration`,
      original.matches ? 'PASS' : 'FAIL',
      'the live answer the active configuration gives',
      original.fields,
    );
    if (!original.matches) {
      return;
    }
    yield* Effect.acquireUseRelease(
      Effect.sync((): SettingsFrame => ({ prior: baseline.view })),
      (writes) =>
        applyChange(input, label, baseline, change, writes).pipe(
          Effect.andThen(
            change.expectedProblem === undefined ? Effect.void : checkRefusal(input, label, baseline.view, change),
          ),
        ),
      (writes) => restoreChange(input, label, baseline, change, writes),
    );
  });

/** The storefront's own options layer saved as the whole storefront layer. */
export const saveLayer = (input: Pick<SettingsInput, 'owner' | 'storefrontAppId'>, options: SearchOptionsPatch) => {
  const storefront = target(input.storefrontAppId);
  return (expectedDraftVersion: number, step: string) =>
    input.owner.save({ expectedDraftVersion, options: [{ ...storefront, options }], target: storefront }, step);
};

/** The storefront's Merchandising rules saved as its whole Merchandising layer; no rules remove the layer. */
export const saveRules = (
  input: Pick<SettingsInput, 'owner' | 'storefrontAppId'>,
  rules: MerchandisingCandidate['rules'],
) => {
  const storefront = target(input.storefrontAppId);
  return (expectedDraftVersion: number, step: string) =>
    input.owner.saveMerchandising({ expectedDraftVersion, rules, target: storefront }, step);
};

/** The live owner: the lifecycle owner of demo-owner's session, plus the capabilities read and merchandising. */
export const liveSettingsOwner = (session: StaffSession, runId: string, client: StorefrontClient): SettingsOwner => {
  const capabilitiesStep = 'search configuration capabilities';
  return {
    ...liveConfigurationOwner(session, runId, client.storefrontAppId),
    capabilities: Effect.gen(function* capabilities() {
      const request = yield* Schema.decodeUnknownEffect(SearchConfigurationCapabilitiesRequestSchema)({
        languageTag: STOREFRONT_LOCALE,
        marketId: client.marketId,
        target: target(client.storefrontAppId),
      }).pipe(
        Effect.mapError(() => ownerRefused(OWNER_PHASE, capabilitiesStep, AUDIENCE, 'request refused by its schema')),
      );
      const context = yield* ownerCallContext(session, OWNER_PHASE, capabilitiesStep, AUDIENCE);
      const correlation = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
      return yield* executeSearchConfigurationCapabilitiesWithAuthorization(
        request,
        Redacted.value(context.credential),
        correlation,
        { baseUrl: context.baseUrl, compositionRevision: context.compositionRevision },
      ).pipe(Effect.mapError((error) => ownerRefused(OWNER_PHASE, capabilitiesStep, AUDIENCE, describeFailure(error))));
    }),
    saveMerchandising: (candidate, step) =>
      governedAction({
        audience: AUDIENCE,
        candidate,
        execute: executeSaveStorefrontSearchMerchandisingDraftWithAuthorization,
        idempotencyKey: idempotencyKey({ runId }, `configuration ${step}`),
        phase: OWNER_PHASE,
        schema: SaveStorefrontSearchMerchandisingDraftPayloadSchema,
        session,
        step,
      }),
  };
};
