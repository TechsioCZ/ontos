import { Duration, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  ConfigurationRevisionsPageSchema,
  ConfigurationViewSchema,
} from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import { SearchOptionsSchema, optionsLayerKey } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import type { SearchOptionsPatch } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import {
  BUSINESS_DEFAULTS_VERSION,
  discoveryDefaultsV1,
} from '../../verticals/commerce-search/src/configuration/policy/defaults.ts';
import { ownerRefused } from '../search-local/outcomes.mts';
import { layerFingerprint } from './configuration.mts';
import type { JsonBody } from './http.mts';
import { runLexiconLifecycle, synonymAlias } from './lexicon.mts';
import type { LexiconOwner, SaveLexiconCandidate } from './lexicon.mts';
import type { GuestRead } from './outcomes.mts';
import { answerOf, productHit } from './product-answers.fixture.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';

/*
 * The synonym lifecycle against a scripted Commerce Search owner that keeps drafts, validations and activations the way
 * Search does, and a Guest storefront that serves the active revision's Lexicon: the alias must find the run Product by
 * synonym only while its rule is active, the retirement must end that, and the configuration must be left exactly as
 * found, also when an activation never reaches the storefront or the rollback is refused.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const storefrontAppId = 'ontos-demo-search';
const principalId = '7a3f0d52-5b9e-4c1a-8f1e-3c2b1a0d9e8f';
const productId = '2d6c0f9b-1e4a-4b7c-9d3e-5f6a7b8c9d0e';
const marker = 'alfazkabcdefghijua';
const token = 'zkabcdefghij';
const alias = synonymAlias(token);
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
const refuse = (step: string) => Effect.fail(ownerRefused('storefront', step, 'commerce-search', 'refused'));

/** What a revision's Lexicon makes of the run synonym: never there, active, or retired by its defining layer. */
const SynonymSchema = Schema.Literals(['none', 'active', 'retired']);
type Synonym = typeof SynonymSchema.Type;
interface StoredRevision {
  readonly editedSection: 'LEXICON' | 'OPTIONS';
  readonly fingerprint: string;
  readonly revisionId: string;
  readonly synonym: Synonym;
}

const Scenario = {
  AliasTaken: 'alias already finds the Product',
  NotServed: 'activation not served',
  Pending: 'pending draft',
  RollbackRefused: 'rollback refused',
  SynonymsOff: 'synonyms switched off',
  WellBehaved: 'well behaved',
} as const;
type ScenarioName = (typeof Scenario)[keyof typeof Scenario];

const revisionItem = (found: StoredRevision, revisionNumber: number) => {
  const [item] = decodePage({
    items: [
      {
        kind: 'REVISION',
        revision: {
          actionInvocationId: nextId(),
          businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
          editedSection: found.editedSection,
          editedTarget: { kind: 'STOREFRONT', storefrontAppId },
          fingerprint: found.fingerprint,
          principalId,
          recordedAt: '2026-12-18T10:00:00.000Z',
          revisionId: found.revisionId,
          revisionNumber,
        },
      },
    ],
  }).items;
  return item?.kind === 'REVISION' ? Option.some(item.revision) : Option.none();
};

/** The Guest storefront: the alias finds the run Product by synonym only while `aliasActive` holds. */
const storefrontOf =
  (aliasActive: () => boolean): GuestRead =>
  (route, body: JsonBody) =>
    answerOf(
      route,
      body['query'] === alias && aliasActive() ? [productHit(productId, `Dřevěný stůl ${marker}`, ['SYNONYM'])] : [],
    );

const kindsOf = (changes: SaveLexiconCandidate['changes']) => changes.map(({ kind }) => kind);

const findStored = (revisions: ReadonlyMap<number, StoredRevision>, revisionId: string | undefined) =>
  [...revisions.values()].find((revision) => revision.revisionId === revisionId);

/** What a saved storefront Lexicon makes of the run synonym. */
const synonymOf = (kinds: readonly string[]): Synonym => {
  if (kinds.length === 0) {
    return 'none';
  }
  return kinds.includes('RETIRE') ? 'retired' : 'active';
};

const scriptedSearch = (scenario: ScenarioName) =>
  Effect.gen(function* search() {
    const layer: SearchOptionsPatch = { autocompleteEnabled: true };
    const firstRevision: StoredRevision = {
      editedSection: 'OPTIONS',
      fingerprint: yield* layerFingerprint(BUSINESS_DEFAULTS_VERSION, storefrontAppId, layer),
      revisionId: nextId(),
      synonym: 'none',
    };
    const revisions = new Map<number, StoredRevision>([[3, firstRevision]]);
    const state = {
      activationId: nextId(),
      active: firstRevision,
      draftVersion: 3,
      generation: 5,
      served: firstRevision,
    };
    if (scenario === Scenario.Pending) {
      revisions.set(4, { ...firstRevision, revisionId: nextId() });
      state.draftVersion = 4;
    }
    const validations = new Map<string, string>();
    const calls: string[] = [];
    const view = () =>
      decodeView({
        activationId: state.activationId,
        businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
        draftVersion: state.draftVersion,
        generation: state.generation,
        options: { ...discoveryDefaultsV1.options, synonymsEnabled: scenario !== Scenario.SynonymsOff },
        provenance: { autocompleteEnabled: { kind: 'STOREFRONT', layerKey, revisionId: state.active.revisionId } },
        revisionId: state.active.revisionId,
        scope: { languageTag: 'cs', storefrontAppId, tenantId },
      });
    const owner: LexiconOwner = {
      activate: (candidate, step) =>
        Effect.gen(function* activate() {
          const { expectedGeneration, operation } = candidate;
          calls.push(`${operation.kind} ${step}`);
          const revisionId = 'validationId' in operation ? validations.get(operation.validationId) : undefined;
          const headId = revisions.get(state.draftVersion)?.revisionId;
          const rollbackRefused =
            operation.kind === 'ROLLBACK' && (scenario === Scenario.RollbackRefused || revisionId !== headId);
          const activated = findStored(revisions, revisionId);
          if (expectedGeneration !== state.generation || activated === undefined || rollbackRefused) {
            return yield* refuse(step);
          }
          state.active = activated;
          state.activationId = nextId();
          state.generation += 1;
          if (scenario !== Scenario.NotServed || operation.kind === 'ROLLBACK') {
            state.served = activated;
          }
          return { activationId: state.activationId, generation: state.generation, revisionId: activated.revisionId };
        }),
      current: Effect.sync(view),
      revision: (revisionNumber) =>
        Effect.sync(() => {
          const found = revisions.get(revisionNumber);
          return found === undefined ? Option.none() : revisionItem(found, revisionNumber);
        }),
      saveLexicon: (candidate, step) =>
        Effect.gen(function* save() {
          const { changes, expectedDraftVersion } = candidate;
          calls.push(`save ${step}`);
          if (expectedDraftVersion !== state.draftVersion) {
            return yield* refuse(step);
          }
          const kinds = kindsOf(changes);
          const stored: StoredRevision = {
            editedSection: 'LEXICON',
            // Search fingerprints the sections: an empty storefront Lexicon is the original revision's content again.
            fingerprint: kinds.length === 0 ? firstRevision.fingerprint : `lexicon ${kinds.join(',')}`,
            revisionId: nextId(),
            synonym: synonymOf(kinds),
          };
          state.draftVersion += 1;
          revisions.set(state.draftVersion, stored);
          return { draftVersion: state.draftVersion, revisionId: stored.revisionId };
        }),
      validate: (candidate, step) =>
        Effect.sync(() => {
          calls.push(`validate ${step}`);
          const validationId = nextId();
          validations.set(validationId, candidate.revisionId);
          return {
            observedGeneration: state.generation,
            outcome: 'READY' as const,
            problems: [],
            revisionId: candidate.revisionId,
            validationId,
          };
        }),
    };
    // The Guest storefront: the alias finds the run Product by synonym only while the served Lexicon holds it active.
    const read = storefrontOf(() => state.served.synonym === 'active' || scenario === Scenario.AliasTaken);
    return { calls, firstRevision, owner, read, revisions, state, view };
  });

const lifecycle = (scenario: ScenarioName) =>
  Effect.gen(function* run() {
    const search = yield* scriptedSearch(scenario);
    const before = search.view();
    // The live clock: fingerprints are Web Crypto digests, which a test clock would time out.
    yield* runLexiconLifecycle({
      owner: search.owner,
      principalId,
      read: search.read,
      storefrontAppId,
      target: { marker, productId },
      tenantId,
      timeout: Duration.seconds(1),
      token,
    }).pipe(Effect.provideService(HttpClient.HttpClient, noHttp), Effect.provide(SecureRandom.layerWebCrypto));
    const checks = yield* (yield* ProofRecorder).checks;
    return { ...search, before, steps: checks.map(({ step, verdict }) => [step, verdict]) };
  }).pipe(Effect.provide(ProofRecorderLive));

/** The draft head is active again, with the original fingerprint and effective options, and serves no synonym. */
const leftAsFound = (result: Effect.Success<ReturnType<typeof lifecycle>>) => {
  const after = result.view();
  const head = result.revisions.get(after.draftVersion);
  return (
    head !== undefined &&
    'revisionId' in after &&
    head.revisionId === after.revisionId &&
    head.fingerprint === result.firstRevision.fingerprint &&
    sameOptions(after.options, result.before.options) &&
    result.state.served.synonym !== 'active'
  );
};

const READ_STEP = 'lexicon: read the active storefront configuration with no Lexicon rule';
const LEFT_STEP = 'lexicon: configuration left exactly as found';
const ADD = `adds the synonym "${alias}" → "${marker}"`;
const RETIRE = `retires the synonym "${alias}"`;

it.live('adds, observes, retires and observes the synonym, then leaves the configuration as found', () =>
  Effect.gen(function* wellBehaved() {
    const result = yield* lifecycle(Scenario.WellBehaved);
    expect(result.steps).toEqual([
      [READ_STEP, 'PASS'],
      ['lexicon: listing: the alias finds nothing before its rule', 'PASS'],
      [`lexicon: save a draft that ${ADD}`, 'PASS'],
      [`lexicon: validate the draft that ${ADD}`, 'PASS'],
      [`lexicon: activate the draft that ${ADD}`, 'PASS'],
      ['lexicon: listing: the active synonym finds the run Product', 'PASS'],
      ['lexicon: full: the active synonym finds the run Product', 'PASS'],
      ['lexicon: suggestions: the active synonym suggests the run Product', 'PASS'],
      [`lexicon: save a draft that ${RETIRE}`, 'PASS'],
      [`lexicon: validate the draft that ${RETIRE}`, 'PASS'],
      [`lexicon: activate the draft that ${RETIRE}`, 'PASS'],
      ['lexicon: listing: the retired synonym finds nothing', 'PASS'],
      ['lexicon: suggestions: the retired synonym suggests nothing', 'PASS'],
      [LEFT_STEP, 'PASS'],
    ]);
    expect(result.calls).toEqual([
      `save lexicon save a draft that ${ADD}`,
      `validate lexicon validate the draft that ${ADD}`,
      `ACTIVATE lexicon activate the draft that ${ADD}`,
      `save lexicon save a draft that ${RETIRE}`,
      `validate lexicon validate the draft that ${RETIRE}`,
      `ACTIVATE lexicon activate the draft that ${RETIRE}`,
      'save lexicon restore: save the storefront Lexicon empty',
      'validate lexicon restore: validate the empty Lexicon',
      'ROLLBACK lexicon restore: roll back to the original activation',
    ]);
    expect(leftAsFound(result)).toBe(true);
  }),
);

it.live('fails when the activated synonym never reaches the storefront, and still restores', () =>
  Effect.gen(function* notServed() {
    const result = yield* lifecycle(Scenario.NotServed);
    expect(result.steps.slice(-2)).toEqual([
      ['lexicon: listing: the active synonym finds the run Product', 'FAIL'],
      [LEFT_STEP, 'PASS'],
    ]);
    expect(result.calls.filter((call) => call.includes(RETIRE))).toEqual([]);
    expect(leftAsFound(result)).toBe(true);
  }),
);

it.live('changes nothing over a pending draft or with synonyms switched off', () =>
  Effect.gen(function* untouched() {
    for (const scenario of [Scenario.Pending, Scenario.SynonymsOff]) {
      const result = yield* lifecycle(scenario);
      expect(result.steps).toEqual([[READ_STEP, 'BLOCKED']]);
      expect(result.calls).toEqual([]);
    }
  }),
);

it.live('changes nothing when the alias already finds the run Product', () =>
  Effect.gen(function* taken() {
    const result = yield* lifecycle(Scenario.AliasTaken);
    expect(result.steps).toEqual([
      [READ_STEP, 'PASS'],
      ['lexicon: listing: the alias finds nothing before its rule', 'FAIL'],
    ]);
    expect(result.calls).toEqual([]);
  }),
);

it.live('reports a refused rollback as a configuration not left as found', () =>
  Effect.gen(function* refusedRollback() {
    const result = yield* lifecycle(Scenario.RollbackRefused);
    expect(result.steps.at(-1)).toEqual([LEFT_STEP, 'FAIL']);
    expect(leftAsFound(result)).toBe(false);
  }),
);
