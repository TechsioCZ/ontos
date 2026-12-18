import { Duration, Effect, Option, Schema } from 'effect';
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
import { ownerRefused } from '../search-local/outcomes.mts';
import { layerFingerprint, runConfigurationLifecycle } from './configuration.mts';
import type { ConfigurationOwner } from './configuration.mts';
import type { Exchange } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';

/*
 * The configuration lifecycle against a scripted Commerce Search owner that keeps drafts, validations and activations
 * the way Search does: the proof must see its change in the live answer, and must leave the storefront's draft head,
 * active options and fingerprint exactly as found, also when validation, the live answer or the rollback fails.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const storefrontAppId = 'ontos-demo-search';
const layerKey = optionsLayerKey({ kind: 'STOREFRONT', storefrontAppId });
let ids = 0;
const nextId = () => {
  ids += 1;
  return `00000000-0000-4000-8000-${String(ids).padStart(12, '0')}`;
};
const decodeView = Schema.decodeUnknownSync(ConfigurationViewSchema);
const decodePage = Schema.decodeUnknownSync(ConfigurationRevisionsPageSchema);
const sameOptions = Schema.toEquivalence(SearchOptionsSchema);
const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));

interface StoredRevision {
  readonly fingerprint: string;
  readonly layer: SearchOptionsPatch;
  readonly revisionId: string;
}

const Scenario = {
  NotServed: 'activation not served',
  Pending: 'pending draft',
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
const refuse = (step: string) => Effect.fail(ownerRefused('storefront', step, 'commerce-search', 'refused'));

const findRevision = (revisions: ReadonlyMap<number, StoredRevision>, revisionId: string) =>
  [...revisions.values()].find((revision) => revision.revisionId === revisionId);

/** One history item of a stored revision, as the revisions read answers it. */
const revisionItem = (found: StoredRevision, revisionNumber: number) => {
  const [item] = decodePage({
    items: [
      {
        kind: 'REVISION',
        revision: {
          actionInvocationId: nextId(),
          businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
          editedSection: 'OPTIONS',
          editedTarget: { kind: 'STOREFRONT', storefrontAppId },
          fingerprint: found.fingerprint,
          principalId: nextId(),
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
          return { activationId: state.activationId, generation: state.generation, revisionId };
        }),
      authorizePreview: () => Effect.sync(() => calls.push('preview')).pipe(Effect.as(true)),
      current: Effect.sync(view),
      revision: (revisionNumber) =>
        Effect.sync(() => {
          const found = revisions.get(revisionNumber);
          return found === undefined ? Option.none() : revisionItem(found, revisionNumber);
        }),
      save: (candidate, step) =>
        Effect.gen(function* save() {
          const { expectedDraftVersion, options } = candidate;
          calls.push(`save ${step}`);
          const [layer] = options;
          if (expectedDraftVersion !== state.draftVersion || layer === undefined || options.length !== 1) {
            return yield* refuse(step);
          }
          const patch = Schema.decodeUnknownSync(SearchOptionsPatchSchema)(layer.options);
          const stored = {
            fingerprint: yield* layerFingerprint(BUSINESS_DEFAULTS_VERSION, storefrontAppId, patch),
            layer: patch,
            revisionId: nextId(),
          };
          state.draftVersion += 1;
          revisions.set(state.draftVersion, stored);
          return { draftVersion: state.draftVersion, revisionId: stored.revisionId };
        }),
      validate: (candidate, step) =>
        Effect.sync(() => {
          const { revisionId } = candidate;
          calls.push(`validate ${step}`);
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
            groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
            products: { items: [], total: 0 },
            state: 'results',
          }),
          elapsedMs: 1,
          status: 200,
        };
      });
    return { calls, firstRevision, owner, read, revisions, state, view };
  });

const lifecycle = (scenario: ScenarioName) =>
  Effect.gen(function* run() {
    const search = yield* scriptedSearch(scenario);
    const before = search.view();
    // The live clock: fingerprints are Web Crypto digests, which a test clock would time out.
    yield* runConfigurationLifecycle({
      owner: search.owner,
      query: 'nulazkabcdefghij',
      read: search.read,
      storefrontAppId,
      tenantId,
      timeout: Duration.seconds(2),
    }).pipe(Effect.provideService(HttpClient.HttpClient, noHttp), Effect.provide(SecureRandom.layerWebCrypto));
    const checks = yield* (yield* ProofRecorder).checks;
    return { ...search, before, steps: checks.map(({ step, verdict }) => [step, verdict]) };
  }).pipe(Effect.provide(ProofRecorderLive));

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
    expect(result.steps).toEqual([
      [READ_STEP, 'PASS'],
      ['the live answer matches the active configuration', 'PASS'],
      [SAVE_STEP, 'PASS'],
      [VALIDATE_STEP, 'PASS'],
      ['authorize a Guest preview of the draft', 'PASS'],
      ['compare the draft with live in a Guest preview', 'BLOCKED'],
      ['save, validation and preview leave the live answer as it was', 'PASS'],
      ['activate the validated draft', 'PASS'],
      ['the live answer shows the activated change', 'PASS'],
      [LEFT_STEP, 'PASS'],
    ]);
    expect(result.calls).toEqual([
      'save save a draft that turns Category results disabled',
      'validate validate the draft',
      'preview',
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

it.live('fails when the activated change never reaches the live answer, and still restores', () =>
  Effect.gen(function* notServed() {
    const result = yield* lifecycle(Scenario.NotServed);
    expect(result.steps.slice(-2)).toEqual([
      ['the live answer shows the activated change', 'FAIL'],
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
