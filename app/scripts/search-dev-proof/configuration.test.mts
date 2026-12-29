import { Duration, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  ConfigurationRevisionsPageSchema,
  ConfigurationViewSchema,
} from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import {
  SearchOptionsPatchSchema,
  SearchOptionsSchema,
  optionsLayerKey,
} from '../../verticals/commerce-search/shared/configuration/policy.ts';
import type { SearchOptionsPatch } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import {
  BUSINESS_DEFAULTS_VERSION,
  discoveryDefaultsV1,
} from '../../verticals/commerce-search/src/configuration/policy/defaults.ts';
import { ownerRefused, payloadRefused } from '../search-local/outcomes.mts';
import { layerFingerprint, runConfigurationLifecycle, withBuyerDraft } from './configuration.mts';
import type { ConfigurationOwner, SaveCandidate } from './configuration.mts';
import type { Exchange, JsonBody } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * The configuration lifecycle against a scripted Commerce Search owner that keeps drafts, validations and activations
 * the way Search does: the proof must see its change in the live answer, and must leave the storefront's draft head,
 * active options and fingerprint exactly as found, also when validation, the live answer or the rollback fails.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const storefrontAppId = 'ontos-demo-search';
const sellingLegalEntityId = '70000000-0000-4000-8000-000000000001';
const layerKey = optionsLayerKey({ kind: 'STOREFRONT', storefrontAppId });
const decodeView = Schema.decodeUnknownSync(ConfigurationViewSchema);
const decodePage = Schema.decodeUnknownSync(ConfigurationRevisionsPageSchema);
const sameOptions = Schema.toEquivalence(SearchOptionsSchema);
const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));

interface StoredRevision {
  readonly fingerprint: string;
  readonly layer: SearchOptionsPatch;
  readonly revisionId: string;
}

const COMPARE_STEP = 'compare the draft with live in a Guest preview';
const PREVIEW_LIVE_STEP = 'the live side of the Guest preview is the live answer';
const PREVIEW_ACTIVE_STEP = 'the activated live answer is the draft the Guest preview showed';
const Scenario = {
  DuringRestore: 'later draft during restore',
  LaterActivation: 'later activation',
  LaterDraft: 'later draft',
  NotServed: 'activation not served',
  Pending: 'pending draft',
  PreviewNoToken: 'no preview token',
  PreviewRefused: 'preview refused',
  PreviewShowsLive: 'preview shows live',
  RefusedAfterEdit: 'refused after edit',
  RollbackRefused: 'rollback refused',
  UnitsBuilding: 'units building',
  UnitsNeverServe: 'units never serve',
  Unreproducible: 'unreproducible',
  ValidationBlocked: 'validation blocked',
  WellBehaved: 'well behaved',
} as const;
const ScenarioSchema = Schema.Literals(Object.values(Scenario));
type ScenarioName = typeof ScenarioSchema.Type;
const READ_STEP = 'read and reproduce the active storefront configuration';
const LEFT_STEP = 'configuration left exactly as found';
const SAVE_STEP = 'save a draft that turns Category results disabled';
const VALIDATE_STEP = 'validate the draft';
const decodeSavePatch = (options: SaveCandidate['options'][number]['options'], step: string) =>
  Schema.decodeUnknownEffect(SearchOptionsPatchSchema)(options).pipe(
    Effect.mapError((issue) => payloadRefused('storefront', step, 'commerce-search', issue.message)),
  );
const refuse = (step: string) => Effect.fail(ownerRefused('storefront', step, 'commerce-search', 'refused'));

const findRevision = (revisions: ReadonlyMap<number, StoredRevision>, revisionId: string) =>
  [...revisions.values()].find((revision) => revision.revisionId === revisionId);

/** One history item of a stored revision, as the revisions read answers it. */
const revisionItem = (
  found: StoredRevision,
  revisionNumber: number,
  actionInvocationId: string,
  principalId: string,
) => {
  const [item] = decodePage({
    items: [
      {
        kind: 'REVISION',
        revision: {
          actionInvocationId,
          businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
          editedSection: 'OPTIONS',
          editedTarget: { kind: 'STOREFRONT', storefrontAppId },
          fingerprint: found.fingerprint,
          principalId,
          recordedAt: '2026-12-17T10:00:00.000Z',
          revisionId: found.revisionId,
          revisionNumber,
        },
      },
    ],
  }).items;
  return item?.kind === 'REVISION' ? Option.some(item.revision) : Option.none();
};

/** A Search owner for one storefront: revisions by draft version, one active activation, generations. */
const scriptedSearch = (scenario: ScenarioName) =>
  Effect.gen(function* search() {
    let ids = 0;
    const nextId = () => {
      ids += 1;
      return `00000000-0000-4000-8000-${String(ids).padStart(12, '0')}`;
    };
    const original: SearchOptionsPatch = { autocompleteEnabled: true, fullSearch: { categories: true } };
    const firstRevision: StoredRevision = {
      fingerprint: yield* layerFingerprint(BUSINESS_DEFAULTS_VERSION, storefrontAppId, original),
      layer: original,
      revisionId: nextId(),
    };
    const revisions = new Map<number, StoredRevision>([[3, firstRevision]]);
    const state = {
      activationId: nextId(),
      active: firstRevision,
      draftVersion: 3,
      generation: 5,
      // What the live lane serves: an activation reaches it unless the scenario withholds it.
      served: firstRevision,
    };
    if (scenario === Scenario.Pending) {
      revisions.set(4, { ...firstRevision, revisionId: nextId() });
      state.draftVersion = 4;
    }
    if (scenario === Scenario.Unreproducible) {
      revisions.set(3, { ...firstRevision, fingerprint: 'another layer or section' });
    }
    const validations = new Map<string, string>();
    const calls: string[] = [];
    const view = () => {
      const { categories = true } = state.active.layer.fullSearch ?? {};
      const origin = { kind: 'STOREFRONT', layerKey, revisionId: state.active.revisionId };
      return decodeView({
        activationId: state.activationId,
        businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
        draftVersion: state.draftVersion,
        generation: state.generation,
        options: {
          ...discoveryDefaultsV1.options,
          fullSearch: { ...discoveryDefaultsV1.options.fullSearch, categories },
        },
        provenance:
          state.active.layer.fullSearch?.categories === undefined
            ? { autocompleteEnabled: origin }
            : { autocompleteEnabled: origin, 'fullSearch.categories': origin },
        revisionId: state.active.revisionId,
        scope: { languageTag: 'cs', storefrontAppId, tenantId },
      });
    };
    let draftValidations = 0;
    const owner: ConfigurationOwner = {
      activate: (candidate, step) =>
        Effect.gen(function* activate() {
          const { expectedGeneration, operation } = candidate;
          calls.push(`${operation.kind} ${step}`);
          const revisionId = 'validationId' in operation ? validations.get(operation.validationId) : undefined;
          const headId = revisions.get(state.draftVersion)?.revisionId;
          const rollbackRefused =
            operation.kind === 'ROLLBACK' && (scenario === Scenario.RollbackRefused || revisionId !== headId);
          if (expectedGeneration !== state.generation || revisionId === undefined || rollbackRefused) {
            return yield* refuse(step);
          }
          const activated = findRevision(revisions, revisionId);
          if (activated === undefined) {
            return yield* refuse(step);
          }
          state.active = activated;
          state.activationId = nextId();
          state.generation += 1;
          if (scenario !== Scenario.NotServed || operation.kind === 'ROLLBACK') {
            state.served = activated;
          }
          const receipt = { activationId: state.activationId, generation: state.generation, revisionId };
          if (operation.kind === 'ACTIVATE' && scenario === Scenario.LaterActivation) {
            state.activationId = nextId();
            state.generation += 1;
          }
          if (operation.kind === 'ACTIVATE' && scenario === Scenario.LaterDraft) {
            state.draftVersion += 1;
            revisions.set(state.draftVersion, { ...activated, revisionId: nextId() });
          }
          return receipt;
        }),
      authorizePreview: (_candidate, legalEntityId) =>
        Effect.sync(() => {
          calls.push(`preview for ${legalEntityId}`);
          return Redacted.make('receipt-1');
        }),
      current: Effect.sync(view),
      revision: (revisionNumber) =>
        Effect.sync(() => {
          const found = revisions.get(revisionNumber);
          return found === undefined ? Option.none() : revisionItem(found, revisionNumber, nextId(), nextId());
        }),
      save: (candidate, step) =>
        Effect.gen(function* save() {
          const { expectedDraftVersion, options } = candidate;
          calls.push(`save ${step}`);
          const [layer] = options;
          if (expectedDraftVersion !== state.draftVersion || layer === undefined || options.length !== 1) {
            return yield* refuse(step);
          }
          const patch = yield* decodeSavePatch(layer.options, step);
          const stored = {
            fingerprint: yield* layerFingerprint(BUSINESS_DEFAULTS_VERSION, storefrontAppId, patch),
            layer: patch,
            revisionId: nextId(),
          };
          state.draftVersion += 1;
          revisions.set(state.draftVersion, stored);
          if (scenario === Scenario.RefusedAfterEdit && step === SAVE_STEP) {
            return yield* refuse(step);
          }
          return { draftVersion: state.draftVersion, revisionId: stored.revisionId };
        }),
      validate: (candidate, step) =>
        Effect.sync(() => {
          const { revisionId } = candidate;
          calls.push(`validate ${step}`);
          if (scenario === Scenario.DuringRestore && step.startsWith('restore')) {
            state.draftVersion += 1;
            revisions.set(state.draftVersion, { ...firstRevision, revisionId: nextId() });
          }
          const validationId = nextId();
          validations.set(validationId, revisionId);
          const blocked = scenario === Scenario.ValidationBlocked && !step.startsWith('restore');
          // The draft's Category unit serves from the second validation on, or never.
          draftValidations += step === VALIDATE_STEP ? 1 : 0;
          const building =
            step === VALIDATE_STEP &&
            (scenario === Scenario.UnitsNeverServe || (scenario === Scenario.UnitsBuilding && draftValidations === 1));
          const problems: string[] = [];
          if (blocked) {
            problems.push('UNMATCHABLE_GROUP');
          } else if (building) {
            problems.push('GROUP_GENERATION_REQUIRED');
          }
          return {
            observedGeneration: state.generation,
            outcome: problems.length > 0 ? ('BLOCKED' as const) : ('READY' as const),
            problems,
            revisionId,
            validationId,
          };
        }),
    };
    const read: GuestRead = () =>
      Effect.sync((): Exchange => {
        const categories =
          (state.served.layer.fullSearch?.categories ?? true) ? { items: [], state: 'ready' } : { state: 'disabled' };
        return {
          body: JSON.stringify({
            categories,
            content: { items: [], state: 'ready' },
            groupOrder: state.served.layer.groupOrder ?? discoveryDefaultsV1.options.groupOrder,
            products: { items: [], total: 0 },
            state: 'results',
          }),
          elapsedMs: 1,
          status: 200,
        };
      });
    const previewCalls: string[] = [];
    const decodeAsked = Schema.decodeUnknownEffect(
      Schema.Struct({ receipt: Schema.String, revisionId: Schema.String.pipe(Schema.brand('RevisionId')) }),
    );
    const answerPreview = (body: JsonBody) =>
      decodeAsked(body).pipe(
        Effect.orDie,
        Effect.map((asked): Exchange => {
          const live = view().options.groupOrder;
          const drafted = findRevision(revisions, asked.revisionId)?.layer.groupOrder ?? live;
          previewCalls.push(asked.revisionId);
          if (scenario === Scenario.PreviewRefused || asked.receipt !== 'receipt-1') {
            return {
              body: JSON.stringify({ code: 'STOREFRONT_NOT_PERMITTED', status: 403 }),
              elapsedMs: 1,
              status: 403,
            };
          }
          const proposed = scenario === Scenario.PreviewShowsLive ? live : drafted;
          return {
            body: JSON.stringify({
              live: { groupOrder: live, productIds: [], total: 0 },
              proposed: { groupOrder: proposed, productIds: [], total: 0 },
              state: 'comparison',
            }),
            elapsedMs: 1,
            status: 200,
          };
        }),
      );
    // Without a Storefront Client token the proof never reaches the preview route.
    const preview = (body: JsonBody) =>
      scenario === Scenario.PreviewNoToken
        ? Effect.succeed(Option.none<Exchange>())
        : answerPreview(body).pipe(Effect.map((answer) => Option.some(answer)));
    return { calls, firstRevision, owner, preview, previewCalls, read, revisions, state, view };
  });

const lifecycle = (scenario: ScenarioName, compares = true) =>
  Effect.gen(function* run() {
    const search = yield* scriptedSearch(scenario);
    const before = search.view();
    // The live clock: fingerprints are Web Crypto digests, which a test clock would time out.
    yield* runConfigurationLifecycle({
      owner: search.owner,
      preview: compares ? Option.some(search.preview) : Option.none(),
      query: 'nulazkabcdefghij',
      read: search.read,
      sellingLegalEntityId,
      storefrontAppId,
      tenantId,
      timeout: Duration.seconds(2),
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    return { ...search, before, steps: checks.map(({ step, verdict }) => [step, verdict]) };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

/** The draft head is active again, with the original layer's fingerprint and the original effective options. */
const leftAsFound = (result: Effect.Success<ReturnType<typeof lifecycle>>) => {
  const after = result.view();
  const head = result.revisions.get(after.draftVersion);
  return (
    head !== undefined &&
    'revisionId' in after &&
    head.revisionId === after.revisionId &&
    head.fingerprint === result.firstRevision.fingerprint &&
    sameOptions(after.options, result.before.options)
  );
};

it.live('changes Category results, sees the change live, rolls back and leaves the configuration as found', () =>
  Effect.gen(function* wellBehaved() {
    const result = yield* lifecycle(Scenario.WellBehaved);
    expect(result.previewCalls).toHaveLength(1);
    expect(result.steps).toEqual([
      [READ_STEP, 'PASS'],
      ['the live answer matches the active configuration', 'PASS'],
      [SAVE_STEP, 'PASS'],
      [VALIDATE_STEP, 'PASS'],
      ['authorize a Guest preview of the draft', 'PASS'],
      [COMPARE_STEP, 'PASS'],
      ['save, validation and preview leave the live answer as it was', 'PASS'],
      [PREVIEW_LIVE_STEP, 'PASS'],
      ['activate the validated draft', 'PASS'],
      ['the live answer shows the activated change', 'PASS'],
      [PREVIEW_ACTIVE_STEP, 'PASS'],
      [LEFT_STEP, 'PASS'],
    ]);
    expect(result.calls).toEqual([
      'save save a draft that turns Category results disabled',
      'validate validate the draft',
      `preview for ${sellingLegalEntityId}`,
      'ACTIVATE activate the validated draft',
      'save restore: save the original storefront layer',
      'validate restore: validate the original layer',
      'ROLLBACK restore: roll back to the original activation',
    ]);
    expect(leftAsFound(result)).toBe(true);
    expect(result.state.generation).toBe(7);
  }),
);

it.live('restores the draft head when validation blocks, without ever activating the change', () =>
  Effect.gen(function* blocked() {
    const result = yield* lifecycle(Scenario.ValidationBlocked);
    expect(result.steps.slice(2)).toEqual([
      [SAVE_STEP, 'PASS'],
      [VALIDATE_STEP, 'FAIL'],
      [LEFT_STEP, 'PASS'],
    ]);
    expect(result.calls.filter((call) => call.startsWith('ACTIVATE'))).toEqual([]);
    expect(leftAsFound(result)).toBe(true);
  }),
);

/*
 * C12 review point 8: a candidate that answers Category results is READY only once its Category unit serves, which
 * the runner builds after the validation requested it. The proof validates again while that is the only reason, and
 * reports BLOCKED, never FAIL, when the unit does not serve within its timeout.
 */
it.live('validates again while only the Category unit builds, then activates', () =>
  Effect.gen(function* unitsBuilding() {
    const result = yield* lifecycle(Scenario.UnitsBuilding);
    expect(result.steps.slice(2, 4)).toEqual([
      [SAVE_STEP, 'PASS'],
      [VALIDATE_STEP, 'PASS'],
    ]);
    expect(result.calls.filter((call) => call === `validate ${VALIDATE_STEP}`)).toHaveLength(2);
    expect(result.steps.at(-1)).toEqual([LEFT_STEP, 'PASS']);
    expect(leftAsFound(result)).toBe(true);
  }),
);

it.live('reports a Category unit that does not serve in time as BLOCKED, and still restores', () =>
  Effect.gen(function* unitsNeverServe() {
    const result = yield* lifecycle(Scenario.UnitsNeverServe);
    expect(result.steps.slice(2)).toEqual([
      [SAVE_STEP, 'PASS'],
      [VALIDATE_STEP, 'BLOCKED'],
      [LEFT_STEP, 'PASS'],
    ]);
    expect(result.calls.filter((call) => call.startsWith('ACTIVATE'))).toEqual([]);
    expect(leftAsFound(result)).toBe(true);
  }),
);

for (const scenario of [Scenario.PreviewShowsLive, Scenario.PreviewRefused]) {
  it.live(`fails the comparison and restores when ${scenario}`, () =>
    Effect.gen(function* failedPreview() {
      const result = yield* lifecycle(scenario);
      expect(result.previewCalls).toHaveLength(1);
      expect(result.steps).toContainEqual([COMPARE_STEP, 'FAIL']);
      expect(result.steps.at(-1)).toEqual([LEFT_STEP, 'PASS']);
      expect(leftAsFound(result)).toBe(true);
    }),
  );
}

it.live('fails the activated answer against a preview that showed live instead of the draft', () =>
  Effect.gen(function* previewShowsLive() {
    const result = yield* lifecycle(Scenario.PreviewShowsLive);
    expect(result.steps).toContainEqual([PREVIEW_LIVE_STEP, 'PASS']);
    expect(result.steps).toContainEqual([PREVIEW_ACTIVE_STEP, 'FAIL']);
  }),
);

it.live('compares nothing with the live answer after a refused preview', () =>
  Effect.gen(function* previewRefused() {
    const result = yield* lifecycle(Scenario.PreviewRefused);
    expect(result.steps.some(([step]) => step === PREVIEW_LIVE_STEP || step === PREVIEW_ACTIVE_STEP)).toBe(false);
  }),
);

it.live('blocks the comparison without a Storefront Client token, and still restores', () =>
  Effect.gen(function* noToken() {
    const result = yield* lifecycle(Scenario.PreviewNoToken);
    expect(result.previewCalls).toHaveLength(0);
    expect(result.steps).toContainEqual([COMPARE_STEP, 'BLOCKED']);
    expect(result.steps.some(([step]) => step === PREVIEW_LIVE_STEP || step === PREVIEW_ACTIVE_STEP)).toBe(false);
    expect(result.steps.at(-1)).toEqual([LEFT_STEP, 'PASS']);
    expect(leftAsFound(result)).toBe(true);
  }),
);

it.live('records no comparison where the lifecycle compares nothing', () =>
  Effect.gen(function* noPreview() {
    const result = yield* lifecycle(Scenario.WellBehaved, false);
    expect(result.previewCalls).toHaveLength(0);
    expect(result.steps.some(([step]) => step === COMPARE_STEP)).toBe(false);
    expect(result.steps).toContainEqual(['authorize a Guest preview of the draft', 'PASS']);
    expect(result.steps.at(-1)).toEqual([LEFT_STEP, 'PASS']);
  }),
);

it.live('fails when the activated change never reaches the live answer, and still restores', () =>
  Effect.gen(function* notServed() {
    const result = yield* lifecycle(Scenario.NotServed);
    expect(result.steps.slice(-3)).toEqual([
      ['the live answer shows the activated change', 'FAIL'],
      [PREVIEW_ACTIVE_STEP, 'FAIL'],
      [LEFT_STEP, 'PASS'],
    ]);
    expect(leftAsFound(result)).toBe(true);
  }),
);

it.live('changes nothing over a pending draft or a configuration it cannot reproduce exactly', () =>
  Effect.gen(function* untouched() {
    for (const scenario of [Scenario.Pending, Scenario.Unreproducible]) {
      const result = yield* lifecycle(scenario);
      expect(result.steps).toEqual([[READ_STEP, 'BLOCKED']]);
      expect(result.calls).toEqual([]);
    }
  }),
);

it.live('reports a refused rollback as a configuration not left as found', () =>
  Effect.gen(function* refusedRollback() {
    const result = yield* lifecycle(Scenario.RollbackRefused);
    expect(result.steps.at(-1)).toEqual([LEFT_STEP, 'FAIL']);
    expect(leftAsFound(result)).toBe(false);
  }),
);

for (const broken of [false, true]) {
  it.live(`reverts the B2B layer after a failed comparison and detects a retained draft: ${broken}`, () =>
    Effect.gen(function* restored() {
      const { firstRevision, owner, revisions, state } = yield* scriptedSearch(Scenario.WellBehaved);
      const save: ConfigurationOwner['save'] = (candidate, step) =>
        broken && step.startsWith('restore') ? refuse(step) : owner.save(candidate, step);
      const draft = yield* withBuyerDraft(
        { owner: { ...owner, save }, sellingLegalEntityId, storefrontAppId, tenantId, timeout: Duration.seconds(2) },
        Effect.succeed(true),
        (candidate) =>
          Effect.sync(() => {
            expect(candidate.proposed).toEqual(candidate.live.toReversed());
            expect(revisions.get(state.draftVersion)?.revisionId).toBe(candidate.revisionId);
            return false;
          }),
      ).pipe(Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)));
      expect(Option.isNone(draft)).toBe(true);
      expect(state.generation).toBe(5);
      expect(revisions.get(state.draftVersion)?.fingerprint === firstRevision.fingerprint).toBe(!broken);
      const checks = yield* (yield* ProofRecorder).checks;
      expect(checks.at(-1)).toMatchObject({
        step: 'preview: B2B draft reverted and live answer unchanged',
        verdict: broken ? 'FAIL' : 'PASS',
      });
    }).pipe(
      Effect.provideServiceEffect(ProofRecorder, proofRecorder),
      Effect.provideService(HttpClient.HttpClient, noHttp),
    ),
  );
}

for (const scenario of [
  Scenario.LaterDraft,
  Scenario.LaterActivation,
  Scenario.RefusedAfterEdit,
  Scenario.DuringRestore,
]) {
  it.live(`does not overwrite an unacknowledged head: ${scenario}`, () =>
    Effect.gen(function* conflict() {
      const result = yield* lifecycle(scenario);
      expect(result.steps).toContainEqual([LEFT_STEP, 'FAIL']);
      expect(result.calls.filter((call) => call.startsWith('save '))).toHaveLength(
        scenario === Scenario.DuringRestore ? 2 : 1,
      );
      expect(result.calls.some((call) => call.startsWith('ROLLBACK'))).toBe(false);
    }),
  );
}

for (const committed of [false, true]) {
  it.live(`never infers B2B ownership from a lost save response, committed: ${committed}`, () =>
    Effect.gen(function* ambiguous() {
      const { owner, state } = yield* scriptedSearch(Scenario.WellBehaved);
      let saves = 0;
      const save: ConfigurationOwner['save'] = (candidate, step) => {
        saves += 1;
        return committed ? owner.save(candidate, step).pipe(Effect.andThen(refuse(step))) : refuse(step);
      };
      const draft = yield* withBuyerDraft(
        { owner: { ...owner, save }, sellingLegalEntityId, storefrontAppId, tenantId, timeout: Duration.seconds(2) },
        Effect.succeed(true),
        () => Effect.die('unexpected comparison'),
      ).pipe(Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)));
      expect(Option.isNone(draft)).toBe(true);
      expect(saves).toBe(1);
      expect(state.draftVersion).toBe(committed ? 4 : 3);
      const checks = yield* (yield* ProofRecorder).checks;
      expect(checks.at(-2)?.verdict).toBe('FAIL');
      expect(checks.at(-1)?.verdict).toBe(committed ? 'FAIL' : 'PASS');
    }).pipe(
      Effect.provideServiceEffect(ProofRecorder, proofRecorder),
      Effect.provideService(HttpClient.HttpClient, noHttp),
    ),
  );
}
