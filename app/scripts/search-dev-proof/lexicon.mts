import { Effect, Option, Schema } from 'effect';
import type { Duration } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import { SaveStorefrontSearchLexiconDraftPayloadSchema } from '../../verticals/commerce-search/shared/actions/save-search-lexicon-draft.ts';
import type { ConfigurationView } from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import { SearchOptionsSchema } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import { executeSaveStorefrontSearchLexiconDraftWithAuthorization } from '../../verticals/commerce-search/src/api/save-storefront-search-lexicon-draft-action-client.ts';
import type { HarnessStepError } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import type { StaffSession } from '../search-local/session.mts';
import { layerFingerprint, liveConfigurationOwner, storefrontLayer } from './configuration.mts';
import type { ConfigurationOwner } from './configuration.mts';
import type { DrillProbe } from './drill.mts';
import { httpStatusField } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { pollPage, questionFor, textMechanisms } from './product-hits.mts';
import type { Judgement, ProductPage } from './product-hits.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofVerdict } from './report.mts';
import { STOREFRONT_LOCALE, idempotencyKey, refusalFields } from './seed.mts';

/*
 * The Search Lexicon lifecycle of one Storefront synonym on DEV (#1766, #1639), as demo-owner on the Storefront Client's
 * storefront: a run-only word (`sopka<token>`) that nothing carries is saved as a ONE_WAY synonym of the run Product's
 * word, validated READY and activated; then a Guest finds that Product by the alias alone, with a SYNONYM match, on
 * every route. The rule is then retired the way Search retires one (its defining layer keeps the ADD and adds the
 * RETIRE), validated and activated, and the alias finds nothing again. The proof edits only when the active revision
 * is the draft head and its storefront layer alone reproduces the revision fingerprint (so no Lexicon rule exists
 * anywhere); otherwise it changes nothing and the lifecycle is BLOCKED. Once anything changed, the restore runs
 * whatever happened: it saves the storefront's Lexicon empty again, validates it and rolls back to the original
 * activation, then requires the original options, fingerprint and an alias that finds nothing.
 */

const PHASE = 'configuration';
const STOREFRONT = 'STOREFRONT' as const;
const LEXICON_STEP = 'lexicon';

type OwnerCall<A> = Effect.Effect<A, HarnessStepError, HttpClient.HttpClient | SecureRandom.SecureRandom>;
type ActiveView = Extract<ConfigurationView, { readonly activationId: string }>;
type Revision = Effect.Success<ReturnType<ConfigurationOwner['revision']>> extends Option.Option<infer R> ? R : never;
type SaveResult = Effect.Success<ReturnType<ConfigurationOwner['save']>>;

export type SaveLexiconCandidate = typeof SaveStorefrontSearchLexiconDraftPayloadSchema.Encoded;

/** The Commerce Search owner as the Lexicon lifecycle uses it: the configuration reads and Actions, and the Lexicon save. */
export interface LexiconOwner extends Pick<ConfigurationOwner, 'activate' | 'current' | 'revision' | 'validate'> {
  readonly saveLexicon: (candidate: SaveLexiconCandidate, step: string) => OwnerCall<SaveResult>;
}

/** The run's own alias: a word no record of the Demo carries, and never the start of a run marker. */
export const synonymAlias = (token: string) => `sopka${token}`;
export const synonymRuleId = (token: string) => `search-dev-proof-${token}`;

export interface LexiconInput {
  readonly owner: LexiconOwner;
  /** demo-owner: the principal every Lexicon revision of the run must name. */
  readonly principalId: string;
  readonly read: GuestRead;
  readonly storefrontAppId: string;
  readonly target: { readonly marker: string; readonly productId: string };
  readonly tenantId: string;
  readonly timeout: Duration.Duration;
  readonly token: string;
}

const note = (step: string, verdict: ProofVerdict, expected: string, fields: ProofFields = {}) =>
  record(check(PHASE, `${LEXICON_STEP}: ${step}`, verdict, { expected, fields }));

/** Runs an owner call; a refusal is recorded as the step's FAIL and answers none. */
const attempt = <A,>(step: string, expected: string, call: OwnerCall<A>) =>
  Effect.matchEffect(call, {
    onFailure: (error) => note(step, 'FAIL', expected, refusalFields(error)).pipe(Effect.as(Option.none<A>())),
    onSuccess: (value) => Effect.succeed(Option.some(value)),
  });

interface Baseline {
  readonly head: Revision;
  readonly view: ActiveView;
}

const readBaseline = (input: LexiconInput) =>
  Effect.gen(function* baseline() {
    const step = 'read the active storefront configuration with no Lexicon rule';
    const expected =
      'an active configuration of this storefront and language, its draft head active, synonyms switched on and a ' +
      'fingerprint its storefront options layer alone reproduces';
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
    const fields = { draftVersion: active.draftVersion, generation: active.generation };
    if (!active.options.synonymsEnabled) {
      yield* note(step, 'BLOCKED', expected, { ...fields, synonymsEnabled: false });
      return Option.none<Baseline>();
    }
    const head = yield* attempt(step, expected, input.owner.revision(active.draftVersion));
    if (Option.isNone(head)) {
      return Option.none<Baseline>();
    }
    if (Option.isNone(head.value) || head.value.value.revisionId !== active.revisionId) {
      // Someone's pending draft: saving over it would lose their work. Nothing is changed.
      yield* note(step, 'BLOCKED', expected, { ...fields, pendingDraft: true });
      return Option.none<Baseline>();
    }
    const layer = storefrontLayer(active, input.storefrontAppId);
    const reproduced = Option.isSome(layer)
      ? yield* layerFingerprint(active.businessDefaultsVersion, input.storefrontAppId, layer.value)
      : 'unreproducible';
    if (reproduced !== head.value.value.fingerprint) {
      // Other layers, Lexicon rules or Merchandising: an emptied storefront Lexicon could not restore them exactly.
      yield* note(step, 'BLOCKED', expected, { ...fields, reproduced: false });
      return Option.none<Baseline>();
    }
    yield* note(step, 'PASS', expected, { ...fields, reproduced: true, synonymsEnabled: true });
    return Option.some<Baseline>({ head: head.value.value, view: active });
  });

/** The alias names the run Product, and Search says it did so by the synonym. */
export const judgeSynonymHit =
  (productId: string) =>
  (page: ProductPage): Judgement => {
    const hit = page.hits.find((candidate) => candidate.productId === productId);
    const mechanisms = hit === undefined ? [] : textMechanisms(hit);
    return {
      fields: { found: hit !== undefined, hits: page.hits.length, mechanisms: mechanisms.join(',') || 'none' },
      passes: mechanisms.includes('SYNONYM'),
    };
  };

/** A complete listing (no next cursor, explicit total equal to its items) that does not name the run Product. */
export const judgeAliasUnknown =
  (productId: string) =>
  (page: ProductPage): Judgement => {
    const found = page.hits.some((hit) => hit.productId === productId);
    return {
      fields: { complete: page.complete, found, hits: page.hits.length },
      passes: page.complete && !found,
    };
  };

/** No Product suggestion names the run Product. */
const judgeNotSuggested =
  (productId: string) =>
  (page: ProductPage): Judgement => {
    const found = page.hits.some((hit) => hit.productId === productId);
    return { fields: { found, hits: page.hits.length }, passes: !found };
  };

/** Asks a route (the listing until the bound, the others once) and records the step. */
const observe = (
  input: LexiconInput,
  route: 'full' | 'listing' | 'suggestions',
  step: string,
  expected: string,
  judge: (page: ProductPage) => Judgement,
  timeout: Duration.Duration | 'once',
) =>
  Effect.gen(function* ask() {
    const query = synonymAlias(input.token);
    const outcome = yield* pollPage(input.read, route, questionFor(route, query), judge, timeout);
    yield* record(
      check(PHASE, `${LEXICON_STEP}: ${route}: ${step}`, outcome.passes ? 'PASS' : 'FAIL', {
        expected,
        fields: { ...outcome.fields, query },
        ...httpStatusField(outcome.status),
      }),
    );
    return outcome.passes;
  });

const ruleOf = (input: LexiconInput) => ({
  from: synonymAlias(input.token),
  kind: 'ONE_WAY' as const,
  languageTag: STOREFRONT_LOCALE,
  revision: '1',
  ruleId: synonymRuleId(input.token),
  to: [input.target.marker] as const,
});

const target = (input: LexiconInput) => ({ kind: STOREFRONT, storefrontAppId: input.storefrontAppId }) as const;

/** The save, validation and activation of one Lexicon edit; answers the new active generation, or none on a refusal. */
const activateEdit = (
  input: LexiconInput,
  edit: {
    readonly changes: SaveLexiconCandidate['changes'];
    readonly draftVersion: number;
    readonly generation: number;
  },
  label: string,
) =>
  Effect.gen(function* activateLexiconEdit() {
    const saveStep = `save a draft that ${label}`;
    const saved = yield* attempt(
      saveStep,
      'the next draft version as a new revision',
      input.owner.saveLexicon(
        { changes: edit.changes, expectedDraftVersion: edit.draftVersion, target: target(input) },
        `${LEXICON_STEP} ${saveStep}`,
      ),
    );
    if (Option.isNone(saved)) {
      return Option.none<{ readonly draftVersion: number; readonly generation: number }>();
    }
    const savedOk = saved.value.draftVersion === edit.draftVersion + 1;
    const audit = yield* attempt(
      saveStep,
      'the saved revision in the history',
      input.owner.revision(saved.value.draftVersion),
    );
    const recorded = Option.flatten(audit).pipe(
      Option.filter(({ revisionId }) => revisionId === saved.value.revisionId),
    );
    const byOwner = Option.exists(
      recorded,
      ({ editedSection, principalId }) => editedSection === 'LEXICON' && principalId === input.principalId,
    );
    yield* note(
      saveStep,
      savedOk && byOwner ? 'PASS' : 'FAIL',
      'the next draft version as a new LEXICON revision that names demo-owner as its author',
      { byOwner, draftVersion: saved.value.draftVersion },
    );
    if (!savedOk) {
      return Option.none();
    }
    const validateStep = `validate the draft that ${label}`;
    const validated = yield* attempt(
      validateStep,
      'READY for exactly this draft at the active generation',
      input.owner.validate(
        { expectedGeneration: edit.generation, revisionId: saved.value.revisionId, target: target(input) },
        `${LEXICON_STEP} ${validateStep}`,
      ),
    );
    if (Option.isNone(validated)) {
      return Option.none();
    }
    const ready =
      validated.value.outcome === 'READY' &&
      validated.value.revisionId === saved.value.revisionId &&
      validated.value.observedGeneration === edit.generation;
    yield* note(validateStep, ready ? 'PASS' : 'FAIL', 'READY for exactly this draft at the active generation', {
      outcome: validated.value.outcome,
      problems: validated.value.problems.join(',') || 'none',
    });
    if (!ready) {
      return Option.none();
    }
    const activateStep = `activate the draft that ${label}`;
    const activated = yield* attempt(
      activateStep,
      'the draft active at the next generation',
      input.owner.activate(
        {
          expectedGeneration: edit.generation,
          operation: {
            kind: 'ACTIVATE',
            revisionId: saved.value.revisionId,
            validationId: validated.value.validationId,
          },
          storefrontAppId: input.storefrontAppId,
        },
        `${LEXICON_STEP} ${activateStep}`,
      ),
    );
    if (Option.isNone(activated)) {
      return Option.none();
    }
    const live =
      activated.value.revisionId === saved.value.revisionId && activated.value.generation === edit.generation + 1;
    yield* note(activateStep, live ? 'PASS' : 'FAIL', 'the draft active at the next generation', {
      generation: activated.value.generation,
    });
    return live
      ? Option.some({ draftVersion: saved.value.draftVersion, generation: activated.value.generation })
      : Option.none();
  });

/** Add → (found by synonym) → retire → (not found). Stops at the first refusal or failed observation. */
const change = (input: LexiconInput, { view }: Baseline) =>
  Effect.gen(function* changeLexicon() {
    const rule = ruleOf(input);
    const alias = rule.from;
    const added = yield* activateEdit(
      input,
      { changes: [{ kind: 'ADD', rule }], draftVersion: view.draftVersion, generation: view.generation },
      `adds the synonym "${alias}" → "${input.target.marker}"`,
    );
    if (Option.isNone(added)) {
      return;
    }
    const synonym = judgeSynonymHit(input.target.productId);
    const expectedHit = `${input.target.productId} among the hits with a SYNONYM match`;
    const served = yield* observe(
      input,
      'listing',
      'the active synonym finds the run Product',
      expectedHit,
      synonym,
      input.timeout,
    );
    if (!served) {
      return;
    }
    yield* observe(input, 'full', 'the active synonym finds the run Product', expectedHit, synonym, 'once');
    yield* observe(input, 'suggestions', 'the active synonym suggests the run Product', expectedHit, synonym, 'once');
    const retired = yield* activateEdit(
      input,
      {
        changes: [
          { kind: 'ADD', rule },
          { kind: 'RETIRE', ruleId: rule.ruleId },
        ],
        draftVersion: added.value.draftVersion,
        generation: added.value.generation,
      },
      `retires the synonym "${alias}"`,
    );
    if (Option.isNone(retired)) {
      return;
    }
    const gone = yield* observe(
      input,
      'listing',
      'the retired synonym finds nothing',
      `a complete listing without ${input.target.productId}`,
      judgeAliasUnknown(input.target.productId),
      input.timeout,
    );
    if (gone) {
      yield* observe(
        input,
        'suggestions',
        'the retired synonym suggests nothing',
        `no Product suggestion naming ${input.target.productId}`,
        judgeNotSuggested(input.target.productId),
        'once',
      );
    }
  });

const sameOptions = Schema.toEquivalence(SearchOptionsSchema);

/**
 * Leaves the configuration as found. Unchanged: nothing to do. Changed: the storefront's Lexicon is saved empty again,
 * validated and activated by a ROLLBACK to the original activation, so the draft head is the active revision again;
 * then the effective options, the revision fingerprint and the alias's empty answer must be those found.
 */
const restore = (input: LexiconInput, { head, view }: Baseline) =>
  Effect.gen(function* restoreLexicon() {
    const step = 'configuration left exactly as found';
    const expected = 'the original effective options and revision fingerprint, draft head active, alias unknown';
    const now = yield* attempt(step, expected, input.owner.current);
    if (Option.isNone(now) || !('activationId' in now.value)) {
      return;
    }
    const current = now.value;
    if (current.draftVersion === view.draftVersion && current.activationId === view.activationId) {
      yield* note(step, 'PASS', expected, { changed: false });
      return;
    }
    const saved = yield* attempt(
      step,
      expected,
      input.owner.saveLexicon(
        { changes: [], expectedDraftVersion: current.draftVersion, target: target(input) },
        `${LEXICON_STEP} restore: save the storefront Lexicon empty`,
      ),
    );
    if (Option.isNone(saved)) {
      return;
    }
    const validated = yield* attempt(
      step,
      expected,
      input.owner.validate(
        { expectedGeneration: current.generation, revisionId: saved.value.revisionId, target: target(input) },
        `${LEXICON_STEP} restore: validate the empty Lexicon`,
      ),
    );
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
        `${LEXICON_STEP} restore: roll back to the original activation`,
      ),
    );
    if (Option.isNone(rolledBack)) {
      return;
    }
    const after = yield* attempt(step, expected, input.owner.current);
    const restoredHead = yield* attempt(step, expected, input.owner.revision(saved.value.draftVersion));
    const alias = yield* pollPage(
      input.read,
      'listing',
      questionFor('listing', synonymAlias(input.token)),
      judgeAliasUnknown(input.target.productId),
      input.timeout,
    );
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
      alias.passes;
    yield* note(step, exact ? 'PASS' : 'FAIL', expected, {
      aliasUnknown: alias.passes,
      changed: true,
      restoredRevision: saved.value.revisionId,
    });
  });

/** The baseline the proof may change, once the run's alias finds nothing before its rule; none otherwise. */
const changeableBaseline = (input: LexiconInput) =>
  Effect.gen(function* changeable() {
    const baseline = yield* readBaseline(input);
    if (Option.isNone(baseline)) {
      return baseline;
    }
    const unknown = yield* observe(
      input,
      'listing',
      'the alias finds nothing before its rule',
      `a complete listing without ${input.target.productId}`,
      judgeAliasUnknown(input.target.productId),
      input.timeout,
    );
    return unknown ? baseline : Option.none<Baseline>();
  });

/**
 * The lifecycle. Before anything changes, the alias must find nothing; the restore then runs once anything may have
 * changed, also when a step failed, was refused or the run was interrupted; it cannot itself be interrupted.
 */
export const runLexiconLifecycle = (input: LexiconInput) =>
  Effect.gen(function* lifecycle() {
    const baseline = yield* changeableBaseline(input);
    if (Option.isNone(baseline)) {
      return;
    }
    yield* Effect.acquireUseRelease(
      Effect.succeed(baseline.value),
      (found) => change(input, found),
      (found) => restore(input, found),
    );
  });

/**
 * The run's own synonym around a drill (G6 #1702): over the baseline the lifecycle needs, and once the alias finds
 * nothing, a ONE_WAY rule alias → the target's word is saved, validated and activated; full search must then name the
 * target with a SYNONYM match before the drill and again after it. The drill gets the alias as a probe of the target,
 * or no probe when the synonym never became active. The restore leaves the configuration as found whatever happened.
 */
export const withRunSynonym = <A, E, R>(
  input: LexiconInput,
  label: string,
  drill: (probes: readonly DrillProbe[]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* runSynonym() {
    const baseline = yield* changeableBaseline(input);
    if (Option.isNone(baseline)) {
      return yield* drill([]);
    }
    return yield* Effect.acquireUseRelease(
      Effect.succeed(baseline.value),
      ({ view }) =>
        Effect.gen(function* aroundDrill() {
          const rule = ruleOf(input);
          const added = yield* activateEdit(
            input,
            { changes: [{ kind: 'ADD', rule }], draftVersion: view.draftVersion, generation: view.generation },
            `adds the synonym "${rule.from}" → "${input.target.marker}"`,
          );
          if (Option.isNone(added)) {
            return yield* drill([]);
          }
          const synonym = judgeSynonymHit(input.target.productId);
          const expectedHit = `${input.target.productId} among the hits with a SYNONYM match`;
          const served = yield* observe(
            input,
            'full',
            `the run synonym finds the run Product before ${label}`,
            expectedHit,
            synonym,
            input.timeout,
          );
          if (!served) {
            return yield* drill([]);
          }
          const probe: DrillProbe = {
            label: `run synonym ${rule.from}`,
            query: rule.from,
            target: { id: input.target.productId, kind: 'product' },
          };
          const drilled = yield* drill([probe]);
          yield* observe(
            input,
            'full',
            `the run synonym still finds the run Product after ${label}`,
            expectedHit,
            synonym,
            input.timeout,
          );
          return drilled;
        }),
      (found) => restore(input, found),
    );
  });

/** The live owner: demo-owner's configuration owner, plus the governed Lexicon save with run-stable idempotency keys. */
export const liveLexiconOwner = (session: StaffSession, runId: string, storefrontAppId: string): LexiconOwner => {
  const configuration = liveConfigurationOwner(session, runId, storefrontAppId);
  return {
    activate: configuration.activate,
    current: configuration.current,
    revision: configuration.revision,
    saveLexicon: (candidate, step) =>
      governedAction({
        audience: 'commerce-search',
        candidate,
        execute: executeSaveStorefrontSearchLexiconDraftWithAuthorization,
        idempotencyKey: idempotencyKey({ runId }, `configuration ${step}`),
        phase: 'storefront',
        schema: SaveStorefrontSearchLexiconDraftPayloadSchema,
        session,
        step,
      }),
    validate: configuration.validate,
  };
};
