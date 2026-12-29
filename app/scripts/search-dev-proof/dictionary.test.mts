import { Layer, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { ConfigurationScopeSchema } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import { commerceSearchCapabilityStates } from '../../verticals/commerce-search/src/capabilities/registry.ts';
import { ownerRefused } from '../search-local/outcomes.mts';
import { runDictionaryCheck } from './dictionary.mts';
import { ProofRecorder, proofRecorder } from './report.mts';
import type { CapabilitiesFound, SettingsOwner } from './settings.mts';

/*
 * The full Czech dictionary check against a scripted capabilities read: the full data stated and usable for the Demo
 * storefront passes with its version reported; the seed lexicon or no lexicon fails and is named as something DEV
 * lacks; a read for another storefront, a storefront with nothing usable now, or a refused read fails. It only reads.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const storefrontAppId = 'ontos-demo-search';
const STEP = 'dictionary: the full Czech dictionary is installed and usable on the Demo storefront';
const NEED = 'a Commerce Search build serving the full Czech dictionary data (coverage full)';
const DEMO = 'demo storefront';
const FULL_VERSION = '2026-12-19.f862df65';
const SEED_VERSION = '2026-12-04.2c91dbec';
const decodeScope = Schema.decodeUnknownSync(ConfigurationScopeSchema);
const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));

type Lexicon = CapabilitiesFound['installed']['morphology.cs'];

const lexiconOf = (coverage: 'full' | 'seed', version: string): Lexicon => ({
  adapterRevision: 'core.cs-inflection-lexicon.format-1',
  data: { coverage, version },
  kind: 'installed',
});

const noneUsable: CapabilitiesFound['usableNow']['capabilities'] = {
  'availability.listing-availability': false,
  'catalog.category-public': false,
  'catalog.search-source': false,
  'content.publication': false,
  'cursor.keyring': false,
  'customer.b2b-discovery': false,
  'customer.retail-discovery': false,
  'morphology.cs': false,
  'preview.guest-test-scope': false,
  'pricing.listing-price': false,
  'representation.text': false,
  'semantic.rerank': false,
  'semantic.text-embedding': false,
  'visual.image-embedding': false,
};

/** The capabilities read of Search's own registry with the given Czech lexicon, usable now when it is installed. */
const found = (lexicon: Lexicon, storefront = storefrontAppId): CapabilitiesFound => ({
  installed: { ...commerceSearchCapabilityStates, 'morphology.cs': lexicon },
  scope: decodeScope({ languageTag: 'cs', storefrontAppId: storefront, tenantId }),
  usableNow: { capabilities: { ...noneUsable, 'morphology.cs': lexicon.kind === 'installed' }, sorts: [] },
});

const runWith = (capabilities: SettingsOwner['capabilities']) =>
  Effect.gen(function* dictionary() {
    yield* runDictionaryCheck({ owner: { capabilities }, storefrontAppId, tenantId }).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
    );
    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    return {
      needsOnDev: yield* recorder.needsOnDev,
      steps: checks.map(({ fields, step, verdict }) => ({ fields, step, verdict })),
    };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

it.live('passes on the full Czech data usable for the Demo storefront, and reports its version', () =>
  Effect.gen(function* full() {
    const result = yield* runWith(Effect.succeed(found(lexiconOf('full', FULL_VERSION))));
    expect(result.steps).toEqual([
      { fields: { coverage: 'full', scope: DEMO, usable: true, version: FULL_VERSION }, step: STEP, verdict: 'PASS' },
    ]);
    expect(result.needsOnDev).toEqual([]);
  }),
);

it.live('fails on the seed lexicon and names the full data as something DEV lacks', () =>
  Effect.gen(function* seed() {
    const result = yield* runWith(Effect.succeed(found(lexiconOf('seed', SEED_VERSION))));
    expect(result.steps).toEqual([
      { fields: { coverage: 'seed', scope: DEMO, usable: true, version: SEED_VERSION }, step: STEP, verdict: 'FAIL' },
    ]);
    expect(result.needsOnDev).toEqual([NEED]);
  }),
);

it.live('fails when Search states no Czech lexicon at all', () =>
  Effect.gen(function* none() {
    const result = yield* runWith(Effect.succeed(found({ kind: 'not_installed' })));
    expect(result.steps).toEqual([
      {
        fields: { coverage: 'not installed', scope: DEMO, usable: false, version: 'none' },
        step: STEP,
        verdict: 'FAIL',
      },
    ]);
    expect(result.needsOnDev).toEqual([NEED]);
  }),
);

it.live('fails another storefront, nothing usable now and a refused read, without naming a DEV need', () =>
  Effect.gen(function* otherOrRefused() {
    const fullRead = found(lexiconOf('full', FULL_VERSION));
    for (const capabilities of [
      Effect.succeed(found(lexiconOf('full', FULL_VERSION), 'other-storefront')),
      Effect.succeed({ ...fullRead, usableNow: { capabilities: noneUsable, sorts: [] } }),
      Effect.fail(ownerRefused('storefront', 'search configuration capabilities', 'commerce-search', 'refused')),
    ]) {
      const result = yield* runWith(capabilities);
      expect(result.steps.map(({ step, verdict }) => [step, verdict])).toEqual([[STEP, 'FAIL']]);
      expect(result.needsOnDev).toEqual([]);
    }
  }),
);
