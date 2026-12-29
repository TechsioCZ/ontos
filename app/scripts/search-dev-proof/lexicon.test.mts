import { Layer, Duration, Effect, Option, Schema } from 'effect';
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
import type { DrillProbe } from './drill.mts';
import type { JsonBody } from './http.mts';
import { runStorefrontLifecycle, runTenantLifecycle, synonymAlias, withRunSynonym } from './lexicon.mts';
import type { LexiconOwner, SaveLexiconCandidate } from './lexicon.mts';
import type { GuestRead } from './outcomes.mts';
import { SYNONYM_STEP, ladderQuery } from './relevance.mts';
import { answerOf, currentSku, productHit } from './product-answers.fixture.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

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
const replacement = { marker: 'omegazkabcdefghijua', productId: '5d6e7f80-91a2-4b3c-8d4e-5f6a7b8c9d0e' };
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
  readonly conflict?: boolean;
  readonly editedSection: 'LEXICON' | 'OPTIONS';
  readonly fingerprint: string;
  readonly override?: boolean;
  readonly revisionId: string;
  readonly synonym: Synonym;
  readonly tenant?: boolean;
}

const Scenario = {
  AliasLeaks: 'storefront alias leaks',
  AliasTaken: 'alias already finds the Product',
  ConflictAllowed: 'conflict accepted',
  ConflictLive: 'conflict changes live',
  English: 'English leak',
  Ignored: 'suppression ignored',

  Interrupted: 'refused reset after suppression',
  NoClient: 'no second client',
  NoControl: 'second storefront does not serve the Product',
  NoEnglish: 'English missing',
  NoEnglishProduct: 'English listing without the run Product',
  NoReset: 'reset ignored',
  NoRights: 'no storefront Lexicon save right',
  NoTarget: 'no replacement Product',
  NotServed: 'activation not served',
  OverrideIgnored: 'override ignored',
  OverrideLeaks: 'override leaks',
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

const hasOverride = (changes: SaveLexiconCandidate['changes']) =>
  changes.some(
    (edit) =>
      'rule' in edit &&
      edit.kind === 'OVERRIDE' &&
      edit.rule.kind === 'ONE_WAY' &&
      edit.rule.from === alias &&
      edit.rule.to[0] === replacement.marker &&
      edit.rule.revision === '2',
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
    const activate: LexiconOwner['activateTenant'] = (candidate, step) =>
      Effect.gen(function* activateRevision() {
        const { expectedGeneration, operation } = candidate;
        calls.push(`${operation.kind} ${step}`);
        const revisionId = 'validationId' in operation ? validations.get(operation.validationId) : undefined;
        const headId = revisions.get(state.draftVersion)?.revisionId;
        const rollbackRefused =
          operation.kind === 'ROLLBACK' &&
          (!('storefrontAppId' in candidate) || scenario === Scenario.RollbackRefused || revisionId !== headId);
        const activated = findStored(revisions, revisionId);
        if (expectedGeneration !== state.generation || activated === undefined || rollbackRefused) {
          return yield* refuse(step);
        }
        if ('storefrontAppId' in candidate && Boolean(activated.tenant) !== Boolean(state.active.tenant)) {
          return yield* refuse(step);
        }
        state.active = activated;
        state.activationId = nextId();
        state.generation += 1;
        if (scenario !== Scenario.NotServed || operation.kind === 'ROLLBACK') {
          state.served = activated;
        }
        return { activationId: state.activationId, generation: state.generation, revisionId: activated.revisionId };
      });
    const save = (candidate: Parameters<LexiconOwner['saveTenant']>[0] | SaveLexiconCandidate, step: string) =>
      Effect.gen(function* saveRevision() {
        const { changes, expectedDraftVersion } = candidate;
        calls.push(`save ${step}`);
        if (scenario === Scenario.NoRights) {
          return yield* ownerRefused(
            'storefront',
            step,
            'commerce-search',
            'SaveStorefrontSearchLexiconDraftActionForbiddenProblem',
          );
        }
        if (expectedDraftVersion !== state.draftVersion) {
          return yield* refuse(step);
        }
        if (scenario === Scenario.Interrupted && step.includes('removes Demo suppression')) {
          return yield* refuse(step);
        }
        const kinds = kindsOf(changes);
        const tenant =
          candidate.target.kind === 'TENANT'
            ? kinds.includes('ADD')
            : revisions.get(state.draftVersion)?.tenant === true;
        const conflict = tenant && candidate.target.kind === 'STOREFRONT' && kinds.includes('ADD');
        const suppressed = kinds.includes('SUPPRESS');
        const hidden = suppressed ? scenario !== Scenario.Ignored : kinds.length === 0 && scenario === Scenario.NoReset;
        const inherited: Synonym = hidden ? 'none' : 'active';
        const stored: StoredRevision = {
          conflict,
          editedSection: 'LEXICON',
          override: hasOverride(changes),
          tenant,
          // Search fingerprints the sections: an empty storefront Lexicon is the original revision's content again.
          fingerprint: !tenant && kinds.length === 0 ? firstRevision.fingerprint : `lexicon ${kinds.join(',')}`,
          revisionId: nextId(),
          synonym: tenant ? inherited : synonymOf(kinds),
        };
        state.draftVersion += 1;
        revisions.set(state.draftVersion, stored);
        return { draftVersion: state.draftVersion, revisionId: stored.revisionId };
      });
    const validate = (candidate: { readonly revisionId: string }, step: string) =>
      Effect.sync(() => {
        calls.push(`validate ${step}`);
        const validationId = nextId();
        validations.set(validationId, candidate.revisionId);
        const conflict = findStored(revisions, candidate.revisionId)?.conflict === true;
        if (conflict && scenario === Scenario.ConflictLive) {
          state.served = firstRevision;
        }
        const blocked = conflict && scenario !== Scenario.ConflictAllowed;
        return {
          observedGeneration: state.generation,
          outcome: blocked ? ('BLOCKED' as const) : ('READY' as const),
          problems: blocked ? ['INVALID_LEXICON'] : [],
          revisionId: candidate.revisionId,
          validationId,
        };
      });
    const owner: LexiconOwner = {
      activate,
      activateTenant: activate,
      current: Effect.sync(view),
      revision: (revisionNumber) =>
        Effect.sync(() => {
          const found = revisions.get(revisionNumber);
          return found === undefined ? Option.none() : revisionItem(found, revisionNumber);
        }),
      saveLexicon: save,
      saveTenant: save,
      validate,
      validateTenant: validate,
    };
    // The Guest storefront: the alias finds the run Product by synonym only while the served Lexicon holds it active.
    const czech = storefrontOf(() => state.served.synonym === 'active' || scenario === Scenario.AliasTaken);
    const overridden = productHit(replacement.productId, replacement.marker, ['SYNONYM']);
    const other: GuestRead = (route, body) => {
      if (scenario === Scenario.NoControl) {
        return answerOf(route, []);
      }
      if (body['query'] === marker) {
        return answerOf(route, [productHit(productId, marker, [])]);
      }
      if (state.served.override === true && scenario === Scenario.OverrideLeaks) {
        return answerOf(route, [overridden]);
      }
      return storefrontOf(() => state.served.tenant === true || scenario === Scenario.AliasLeaks)(route, body);
    };
    const read: GuestRead = (route, body) => {
      if (state.served.override === true && scenario !== Scenario.OverrideIgnored && body['query'] === alias) {
        return answerOf(route, [overridden]);
      }
      if (body['locale'] === 'en' && scenario === Scenario.NoEnglish) {
        return Effect.succeed({ body: '', elapsedMs: 1, status: 404 });
      }
      if (body['locale'] === 'en' && body['query'] === marker && scenario !== Scenario.NoEnglishProduct) {
        return answerOf(route, [productHit(productId, `Dřevěný stůl ${marker}`, [])]);
      }
      if (body['locale'] === 'en' && scenario !== Scenario.English) {
        return answerOf(route, []);
      }
      return czech(route, body);
    };
    return { calls, firstRevision, other, owner, read, revisions, state, view };
  });

const lifecycle = (scenario: ScenarioName, runPhase = runStorefrontLifecycle) =>
  Effect.gen(function* run() {
    const search = yield* scriptedSearch(scenario);
    const before = search.view();
    // The live clock: fingerprints are Web Crypto digests, which a test clock would time out.
    yield* runPhase({
      other: scenario === Scenario.NoClient ? undefined : search.other,
      overrideTarget: scenario === Scenario.NoTarget ? undefined : replacement,
      owner: search.owner,
      principalId,
      read: search.read,
      storefrontAppId,
      target: { marker, productId },
      tenantId,
      timeout: Duration.seconds(1),
      token,
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    return { ...search, before, checks, steps: checks.map(({ step, verdict }) => [step, verdict]) };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

/** The draft head is active again, with the original fingerprint and effective options, and serves no synonym. */
const leftAsFound = (
  result: Pick<
    Effect.Success<ReturnType<typeof lifecycle>>,
    'view' | 'revisions' | 'firstRevision' | 'before' | 'state'
  >,
) => {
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

const isolated = 'lexicon: storefront alias does not expand on second storefront';
const READ_STEP = 'lexicon: read the active storefront configuration with no Lexicon rule';
const LEFT_STEP = 'lexicon: configuration left exactly as found';
const ALIAS_STEP = 'lexicon: listing: the alias finds nothing before its rule';
const ADD = `adds the synonym "${alias}" → "${marker}"`;
const RETIRE = `retires the synonym "${alias}"`;

it.live('adds, observes, retires and observes the synonym, then leaves the configuration as found', () =>
  Effect.gen(function* wellBehaved() {
    const result = yield* lifecycle(Scenario.WellBehaved);
    expect(result.steps).toEqual([
      [READ_STEP, 'PASS'],
      [ALIAS_STEP, 'PASS'],
      [`lexicon: save a draft that ${ADD}`, 'PASS'],
      [`lexicon: validate the draft that ${ADD}`, 'PASS'],
      [`lexicon: activate the draft that ${ADD}`, 'PASS'],
      ['lexicon: listing: the active synonym finds the run Product', 'PASS'],
      [isolated, 'PASS'],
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
      [ALIAS_STEP, 'FAIL'],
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

/*
 * The run's own synonym around a drill (G6): the drill gets the alias as a probe of the run Product only once full
 * search names it by the synonym, the alias must still do so after the drill, and the configuration is left as found
 * whatever happened. A synonym that never reaches the storefront or that the drill loses FAILs; over a baseline the
 * proof may not change, the drill runs without a probe and nothing is changed.
 */

const DRILL = 'G6 recovery after a lost index';
const BEFORE_DRILL = `lexicon: full: the run synonym finds the run Product before ${DRILL}`;
const AFTER_DRILL = `lexicon: full: the run synonym still finds the run Product after ${DRILL}`;

const aroundDrill = (scenario: ScenarioName, loseSynonym = false) =>
  Effect.gen(function* run() {
    const search = yield* scriptedSearch(scenario);
    const before = search.view();
    const given: (readonly DrillProbe[])[] = [];
    yield* withRunSynonym(
      {
        owner: search.owner,
        principalId,
        read: search.read,
        storefrontAppId,
        target: { marker, productId },
        tenantId,
        timeout: Duration.seconds(1),
        token,
      },
      DRILL,
      (probes) =>
        Effect.sync(() => {
          given.push(probes);
          if (loseSynonym) {
            search.state.served = search.firstRevision;
          }
        }),
    ).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    return { ...search, before, given, steps: checks.map(({ step, verdict }) => [step, verdict]) };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

it.live('hands the drill the active run synonym, requires it after the drill and leaves the configuration', () =>
  Effect.gen(function* wellBehaved() {
    const result = yield* aroundDrill(Scenario.WellBehaved);
    expect(result.steps).toEqual([
      [READ_STEP, 'PASS'],
      [ALIAS_STEP, 'PASS'],
      [`lexicon: save a draft that ${ADD}`, 'PASS'],
      [`lexicon: validate the draft that ${ADD}`, 'PASS'],
      [`lexicon: activate the draft that ${ADD}`, 'PASS'],
      [BEFORE_DRILL, 'PASS'],
      [AFTER_DRILL, 'PASS'],
      [LEFT_STEP, 'PASS'],
    ]);
    expect(result.given).toEqual([
      [{ label: `run synonym ${alias}`, query: alias, target: { id: productId, kind: 'product' } }],
    ]);
    expect(result.calls.at(-1)).toBe('ROLLBACK lexicon restore: roll back to the original activation');
    expect(leftAsFound(result)).toBe(true);
  }),
);

it.live('fails a run synonym that never reaches the storefront or that the drill loses, and restores', () =>
  Effect.gen(function* notServed() {
    const unserved = yield* aroundDrill(Scenario.NotServed);
    expect(unserved.steps.slice(-2)).toEqual([
      [BEFORE_DRILL, 'FAIL'],
      [LEFT_STEP, 'PASS'],
    ]);
    expect(unserved.given).toEqual([[]]);
    expect(leftAsFound(unserved)).toBe(true);
    const lost = yield* aroundDrill(Scenario.WellBehaved, true);
    expect(lost.steps.slice(-3)).toEqual([
      [BEFORE_DRILL, 'PASS'],
      [AFTER_DRILL, 'FAIL'],
      [LEFT_STEP, 'PASS'],
    ]);
    expect(leftAsFound(lost)).toBe(true);
  }),
);

it.live('runs the drill without a probe and changes nothing over a pending draft or with synonyms off', () =>
  Effect.gen(function* untouched() {
    for (const scenario of [Scenario.Pending, Scenario.SynonymsOff]) {
      const result = yield* aroundDrill(scenario);
      expect(result.steps).toEqual([[READ_STEP, 'BLOCKED']]);
      expect(result.given).toEqual([[]]);
      expect(result.calls).toEqual([]);
    }
  }),
);

const demoOverride = 'lexicon: listing: Demo override replaces the inherited synonym';
const otherOverride = 'lexicon: second storefront keeps the tenant synonym under Demo override';

const tenantRestore = 'lexicon: tenant and storefront Lexicon left exactly as found';
it.live(
  'inherits a tenant synonym, suppresses it only on Demo, resets, rejects a conflict and restores both layers',
  () =>
    Effect.gen(function* tenant() {
      const result = yield* lifecycle(Scenario.WellBehaved, runTenantLifecycle);
      expect(result.steps.filter(([, verdict]) => verdict !== 'PASS')).toEqual([]);
      expect(result.steps).toContainEqual([demoOverride, 'PASS']);
      expect(result.steps).toContainEqual([otherOverride, 'PASS']);
      expect(result.steps).toContainEqual(['lexicon: conflicting alias is blocked', 'PASS']);
      expect(result.steps.at(-1)).toEqual([tenantRestore, 'PASS']);
      expect(leftAsFound(result)).toBe(true);
    }),
);
for (const [scenario, step] of [
  [Scenario.Interrupted, 'save a draft that removes Demo suppression'],
  [Scenario.NotServed, 'listing: inherits the tenant synonym'],
  [Scenario.Ignored, 'listing: suppressed alias finds nothing'],
  [Scenario.NoReset, 'listing: inherits again after reset'],
  [Scenario.English, 'Czech alias does not expand in English'],
  [Scenario.ConflictAllowed, 'conflicting alias is blocked'],
  [Scenario.ConflictLive, 'listing: conflict leaves the live alias unchanged'],
] as const) {
  it.live(`fails ${scenario} and restores both layers`, () =>
    Effect.gen(function* wrong() {
      const result = yield* lifecycle(scenario, runTenantLifecycle);
      expect(result.steps).toContainEqual([`lexicon: ${step}`, 'FAIL']);
      expect(result.steps.at(-1)).toEqual([tenantRestore, 'PASS']);
      expect(leftAsFound(result)).toBe(true);
    }),
  );
}
for (const scenario of [Scenario.NoEnglish, Scenario.NoEnglishProduct]) {
  it.live(`blocks the English check on ${scenario} without skipping cleanup`, () =>
    Effect.gen(function* missing() {
      const result = yield* lifecycle(scenario, runTenantLifecycle);
      expect(result.steps).toContainEqual(['lexicon: Czech alias does not expand in English', 'BLOCKED']);
      expect(result.steps.filter(([, verdict]) => verdict === 'FAIL')).toEqual([]);
      expect(leftAsFound(result)).toBe(true);
    }),
  );
}

for (const [scenario, phase, step, verdict] of [
  [Scenario.OverrideIgnored, runTenantLifecycle, demoOverride, 'FAIL'],
  [Scenario.OverrideLeaks, runTenantLifecycle, otherOverride, 'FAIL'],
  [Scenario.AliasLeaks, runStorefrontLifecycle, isolated, 'FAIL'],
  [Scenario.NoClient, runTenantLifecycle, otherOverride, 'BLOCKED'],
  [Scenario.NoClient, runStorefrontLifecycle, isolated, 'BLOCKED'],
  [Scenario.NoControl, runTenantLifecycle, otherOverride, 'BLOCKED'],
  [Scenario.NoControl, runStorefrontLifecycle, isolated, 'BLOCKED'],
  [Scenario.NoTarget, runTenantLifecycle, demoOverride, 'BLOCKED'],
] as const) {
  it.live(`${scenario}: ${verdict} ${step} and restore`, () =>
    Effect.gen(function* proof() {
      const result = yield* lifecycle(scenario, phase);
      expect(result.steps).toContainEqual([step, verdict]);
      expect(leftAsFound(result)).toBe(true);
      if (scenario === Scenario.NoClient && phase === runTenantLifecycle) {
        expect(result.steps).toContainEqual([demoOverride, 'PASS']);
      }
    }),
  );
}

const tierQuery = `kod${token}`;
const tierKeys = ['tierCode', 'tierTitle', 'direct', 'form', 'synonym', 'typo'];
const tierId = (n: number) => `0b9a6c1e-6a0f-4f1c-8f66-2f0c3c1d1a0${n}`;
const tierHits = (fault: string, active: boolean) => {
  const code = productHit(tierId(0), 'Code', [], [currentSku]);
  const title = productHit(tierId(1), ladderQuery(tierQuery), ['EXACT_TITLE']);
  const direct = productHit(tierId(2), 'Direct', ['DIRECT']);
  const form = productHit(tierId(3), 'Form', ['DIRECT', 'MORPHOLOGY']);
  const synonym = productHit(tierId(4), 'Synonym', fault === 'reason' ? ['DIRECT'] : ['DIRECT', 'SYNONYM']);
  const typo = productHit(tierId(5), 'Typo', ['DIRECT', 'TYPO']);
  if ((!active && fault !== 'leaked') || fault === 'missing') {
    return [code, title, direct, form, typo];
  }
  if (fault === 'late') {
    return [code, title, direct, form, typo, synonym];
  }
  return fault === 'order' ? [code, title, direct, synonym, form, typo] : [code, title, direct, form, synonym, typo];
};
const tierActive = (candidate: SaveLexiconCandidate) =>
  candidate.changes.some(
    (edit) =>
      edit.kind === 'ADD' &&
      edit.rule.kind === 'ONE_WAY' &&
      edit.rule.from === `rada${tierQuery}` &&
      edit.rule.to[0] === `most${tierQuery}`,
  ) && !candidate.changes.some((edit) => edit.kind === 'RETIRE' && edit.ruleId.endsWith('-tier'));
const ranked = (fault: string) => (input: Parameters<typeof runStorefrontLifecycle>[0]) => {
  let active = false;
  let pending = false;
  const activate = Effect.sync(() => {
    active = pending;
  });
  return runStorefrontLifecycle({
    ...input,
    ladder: { query: tierQuery, served: new Map(tierKeys.map((key, i) => [key, { productId: tierId(i) }])) },
    owner: {
      ...input.owner,
      activate: (candidate, step) => input.owner.activate(candidate, step).pipe(Effect.tap(activate)),
      saveLexicon: (candidate, step) => {
        pending = tierActive(candidate);
        return input.owner.saveLexicon(candidate, step);
      },
    },
    read: (route, body) =>
      body['query'] === ladderQuery(tierQuery) ? answerOf(route, tierHits(fault, active)) : input.read(route, body),
    timeout: Duration.millis(10),
  });
};
for (const [fault, scenario, verdict] of [
  ['healthy', Scenario.WellBehaved, 'PASS'],
  ['order', Scenario.WellBehaved, 'FAIL'],
  ['late', Scenario.WellBehaved, 'FAIL'],
  ['missing', Scenario.WellBehaved, 'FAIL'],
  ['reason', Scenario.WellBehaved, 'FAIL'],
  ['leaked', Scenario.WellBehaved, 'FAIL'],
  ['disabled', Scenario.SynonymsOff, 'BLOCKED'],
  ['rights', Scenario.NoRights, 'BLOCKED'],
] as const) {
  it.live(`approved synonym relevance: ${fault}`, () =>
    Effect.gen(function* test() {
      const result = yield* lifecycle(scenario, ranked(fault));
      const step = fault === 'leaked' ? 'listing: no synonym Product before Lexicon activation' : SYNONYM_STEP;
      expect(result.steps).toContainEqual([step, verdict]);
      if (verdict === 'BLOCKED') {
        expect(result.checks.find((c) => c.step === step)?.expected).toContain(
          fault === 'rights' ? 'demo-owner rights' : 'synonyms switched on',
        );
      }
      expect(leftAsFound(result)).toBe(true);
    }),
  );
}
