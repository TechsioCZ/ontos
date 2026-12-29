import { Layer, Duration, Effect, Exit, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  ConfigurationRevisionsPageSchema,
  ConfigurationViewSchema,
} from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import {
  ConfigurationScopeSchema,
  SearchOptionsPatchSchema,
  SearchOptionsSchema,
  optionsLayerKey,
} from '../../verticals/commerce-search/shared/configuration/policy.ts';
import type { SearchOptionsPatch } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import { commerceSearchCapabilityStates } from '../../verticals/commerce-search/src/capabilities/registry.ts';
import {
  BUSINESS_DEFAULTS_VERSION,
  discoveryDefaultsV1,
} from '../../verticals/commerce-search/src/configuration/policy/defaults.ts';
import {
  StorefrontConflictProblemSchema,
  makeStorefrontProblem,
} from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { StorefrontProductSearchResultsSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { ownerRefused } from '../search-local/outcomes.mts';
import { layerFingerprint } from './configuration.mts';
import type { Exchange, JsonBody } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { ProofRecorder, proofRecorder } from './report.mts';
import { pinnedOrder, runPinCheck } from './pin.mts';
import { runPreviewCheck } from './preview.mts';
import { runPolicies } from './retail-policy.mts';
import { readSettingsBaseline, runSettingsChange, saveLayer } from './settings.mts';
import type { CapabilitiesFound, MerchandisingCandidate, SettingsInput, SettingsOwner } from './settings.mts';
import { runSortAndFacetCheck } from './sort-facets.mts';

/*
 * The settings checks (#1768 I5, #1770 I7, #1772 I9) against a scripted Commerce Search owner and Guest storefront.
 * The owner keeps drafts, validations and activations the way Search does; the storefront answers Guest listings from
 * the activation it serves (default sort, Brand facet, a Pin of the exact question). A change must show in the live
 * answer, and the rollback must leave the draft head, active options, Merchandising and fingerprint exactly as found,
 * also when validation, the live answer or the rollback fails. Preview readiness is read-only.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const storefrontAppId = 'ontos-demo-search';
/** A Demo word whose listing has three Products that carry a Brand. */
const DEMO_QUERY = 'orchidej';
/** A Demo word no Product answers. */
const NO_MATCH = 'nothing here';
const PRODUCTS = [
  'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9',
  '72bcd003-fcd5-4676-b1c8-8354cb322ad1',
  '435c5d01-e47d-47da-9c2c-c1393923a45b',
] as const;
const brandId = '9b1f2c84-5d1e-4b0a-9c55-0d3c0f6f7a21';
const GUEST_SCOPE = 'preview.guest-test-scope';
const layerKey = optionsLayerKey({ kind: 'STOREFRONT', storefrontAppId });
const decodeView = Schema.decodeUnknownSync(ConfigurationViewSchema);
const decodePage = Schema.decodeUnknownSync(ConfigurationRevisionsPageSchema);
const decodePatch = Schema.decodeUnknownSync(SearchOptionsPatchSchema);
const decodeScope = Schema.decodeUnknownSync(ConfigurationScopeSchema);

const sameOptions = Schema.toEquivalence(SearchOptionsSchema);
const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));
const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
let ids = 0;
const nextId = () => {
  ids += 1;
  return `00000000-0000-4000-8000-${String(ids).padStart(12, '0')}`;
};

type Rule = MerchandisingCandidate['rules'][number];
interface StoredRevision {
  readonly fingerprint: string;
  readonly layer: SearchOptionsPatch;
  readonly revisionId: string;
  readonly rules: readonly Rule[];
}

const Scenario = {
  /** A host that states a synthetic customer preview scope besides the Guest one. */
  CustomerPreview: 'customer preview',
  /** Validation refuses the over-limit draft for UNSUPPORTED_LIMIT but makes it active all the same. */
  ActivatedAnyway: 'activated anyway',
  /** The lifecycle as built: the over-limit draft is stored and validation refuses it for UNSUPPORTED_LIMIT alone. */
  LimitBlocked: 'limit blocked',
  /** The active revision carries Merchandising: its storefront layer alone cannot reproduce it. */
  Merchandised: 'merchandised',
  /** The Demo listing offers no Brand facet. */
  NoBrand: 'no brand',
  /** Search has no preview key: Guest preview is not installed. */
  NoPreviewKey: 'no preview key',
  /** The activation never reaches the live answer; the rollback does. */
  NotServed: 'activation not served',
  RollbackRefused: 'rollback refused',
  ValidationBlocked: 'validation blocked',
  WellBehaved: 'well behaved',
} as const;
type ScenarioName = (typeof Scenario)[keyof typeof Scenario];

const refuse = (step: string) => Effect.fail(ownerRefused('storefront', step, 'commerce-search', 'refused'));

const fingerprintOf = (layer: SearchOptionsPatch, rules: readonly Rule[]) =>
  layerFingerprint(BUSINESS_DEFAULTS_VERSION, storefrontAppId, layer).pipe(
    Effect.map((options) => (rules.length === 0 ? options : `${options} merchandising ${JSON.stringify(rules)}`)),
  );

const brandOn = (layer: SearchOptionsPatch) =>
  layer.facetSelections?.find(({ key }) => key.kind === 'BRAND')?.enabled ?? true;

const productRef = (resourceId: string) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  }) as const;

/** The Product a Pin puts first for exactly this question, as Core places it. */
const pinnedFor = (rules: readonly Rule[], query: string) => {
  const pin = rules.find(
    (rule) => rule.kind === 'PIN' && rule.position === 1 && rule.condition?.manuallyAuthoredText === query,
  );
  return pin?.selector.kind === 'PRODUCT' ? pin.selector.ref.resourceId : undefined;
};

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

const capabilitiesOf = (scenario: ScenarioName): CapabilitiesFound => {
  const guest = scenario !== Scenario.NoPreviewKey;
  const customer =
    scenario === Scenario.CustomerPreview
      ? { 'preview.customer-test-scope': { adapterRevision: 'test-subjects.v1', kind: 'installed' as const } }
      : {};
  const installed = {
    ...commerceSearchCapabilityStates,
    [GUEST_SCOPE]: guest
      ? { adapterRevision: 'commerce.search.guest-preview.v2', kind: 'installed' as const }
      : { kind: 'not_installed' as const },
    ...customer,
  };
  return {
    installed,
    scope: decodeScope({ languageTag: 'cs', storefrontAppId, tenantId }),
    usableNow: { capabilities: { ...noneUsable, [GUEST_SCOPE]: guest }, sorts: [] },
  };
};

/** The provenance the effective options of a storefront layer have: each value the layer sets is its own. */
const provenanceOf = (layer: SearchOptionsPatch, origin: { readonly kind: string; readonly layerKey: string }) => {
  const brandSet = layer.facetSelections?.some(({ enabled, key }) => key.kind === 'BRAND' && enabled !== undefined);
  const owned = [
    ['autocompleteEnabled', true],
    ['defaultSort', layer.defaultSort !== undefined],
    ['facetSelections.BRAND.enabled', brandSet === true],
  ] as const;
  return Object.fromEntries(owned.flatMap(([path, set]) => (set ? [[path, origin]] : [])));
};

const storedById = (revisions: ReadonlyMap<number, StoredRevision>, revisionId: string | undefined) =>
  [...revisions.values()].find((revision) => revision.revisionId === revisionId);

/** The part of a Guest listing question the scripted storefront answers by. */
const decodeQuestion = Schema.decodeUnknownSync(
  Schema.Struct({
    facets: Schema.optionalKey(Schema.Boolean),
    query: Schema.String,
    sort: Schema.optionalKey(Schema.String),
  }),
);
type Question = ReturnType<typeof decodeQuestion>;

const listingItem = (name: string) => (productId: string) => ({ link: unavailableLink, matches: [], name, productId });

/** The Guest listing the served activation gives: its default sort, its Brand facet and its Pin of this question. */
const listingAnswer = (served: StoredRevision, scenario: ScenarioName, question: Question): Exchange => {
  const sort = question.sort ?? served.layer.defaultSort ?? 'RELEVANCE';
  const found: readonly string[] = question.query === DEMO_QUERY ? PRODUCTS : [];
  const pinned = sort === 'RELEVANCE' ? pinnedFor(served.rules, question.query) : undefined;
  const items = pinned === undefined ? found : pinnedOrder(found, pinned);
  const brands = brandOn(served.layer) && scenario !== Scenario.NoBrand && items.length > 0;
  const page = { items: items.map(listingItem(question.query)), sort, state: 'results', total: items.length };
  const facets = {
    items: brands
      ? [{ key: { kind: 'brand' }, kind: 'values', values: [{ count: 3, value: { brandId, kind: 'brand' } }] }]
      : [],
    state: 'ready',
  };
  const answer = question.facets === true ? { ...page, facets } : page;
  return { body: JSON.stringify(answer), elapsedMs: 1, status: 200 };
};

/** The Search owner of one storefront: revisions by draft version, one active activation, generations. */
const scriptedSearch = (scenario: ScenarioName) =>
  Effect.gen(function* search() {
    const original: SearchOptionsPatch = { autocompleteEnabled: true };
    const originalRules: readonly Rule[] =
      scenario === Scenario.Merchandised
        ? [
            {
              amount: 10,
              id: 'boost',
              kind: 'BOOST',
              priority: 1,
              revision: '1',
              selector: { kind: 'PRODUCT', ref: productRef(PRODUCTS[1]) },
            },
          ]
        : [];
    const firstRevision: StoredRevision = {
      fingerprint: yield* fingerprintOf(original, originalRules),
      layer: original,
      revisionId: nextId(),
      rules: originalRules,
    };
    const revisions = new Map<number, StoredRevision>([[3, firstRevision]]);
    const state = {
      activationId: nextId(),
      active: firstRevision,
      draftVersion: 3,
      generation: 5,
      served: firstRevision,
    };
    const validations = new Map<string, string>();
    const calls: string[] = [];
    const head = () => revisions.get(state.draftVersion) ?? firstRevision;
    const view = () => {
      const { layer, revisionId } = state.active;
      const origin = { kind: 'STOREFRONT', layerKey, revisionId };
      return decodeView({
        activationId: state.activationId,
        businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
        draftVersion: state.draftVersion,
        generation: state.generation,
        options: {
          ...discoveryDefaultsV1.options,
          defaultSort: layer.defaultSort ?? discoveryDefaultsV1.options.defaultSort,
          facetSelections: discoveryDefaultsV1.options.facetSelections.map((selection) =>
            selection.key.kind === 'BRAND' ? { ...selection, enabled: brandOn(layer) } : selection,
          ),
        },
        provenance: provenanceOf(layer, origin),
        revisionId,
        scope: { languageTag: 'cs', storefrontAppId, tenantId },
      });
    };
    const store = (step: string, expectedDraftVersion: number, layer: SearchOptionsPatch, rules: readonly Rule[]) =>
      Effect.gen(function* save() {
        calls.push(`save ${step}`);
        if (expectedDraftVersion !== state.draftVersion) {
          return yield* refuse(step);
        }
        const stored = { fingerprint: yield* fingerprintOf(layer, rules), layer, revisionId: nextId(), rules };
        state.draftVersion += 1;
        revisions.set(state.draftVersion, stored);
        return { draftVersion: state.draftVersion, revisionId: stored.revisionId };
      });
    const owner: SettingsOwner = {
      activate: (candidate, step) =>
        Effect.gen(function* activate() {
          const { expectedGeneration, operation } = candidate;
          calls.push(`${operation.kind} ${step}`);
          const revisionId = 'validationId' in operation ? validations.get(operation.validationId) : undefined;
          const refused =
            operation.kind === 'ROLLBACK' &&
            (scenario === Scenario.RollbackRefused || revisionId !== head().revisionId);
          const activated = storedById(revisions, revisionId);
          if (expectedGeneration !== state.generation || activated === undefined || refused) {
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
      authorizePreview: () => Effect.succeed(Redacted.make('receipt')),
      capabilities: Effect.sync(() => {
        calls.push('capabilities');
        return capabilitiesOf(scenario);
      }),
      current: Effect.sync(view),
      revision: (revisionNumber) =>
        Effect.sync(() => {
          const found = revisions.get(revisionNumber);
          if (found === undefined) {
            return Option.none();
          }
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
        }),
      save: (candidate, step) => {
        const [layer] = candidate.options;
        return layer === undefined || candidate.options.length !== 1
          ? refuse(step)
          : store(step, candidate.expectedDraftVersion, decodePatch(layer.options), head().rules);
      },
      saveMerchandising: (candidate, step) =>
        store(step, candidate.expectedDraftVersion, head().layer, candidate.rules),
      validate: (candidate, step) =>
        Effect.sync(() => {
          calls.push(`validate ${step}`);
          const validationId = nextId();
          validations.set(validationId, candidate.revisionId);
          const observedGeneration = state.generation;
          const blocked =
            (scenario === Scenario.ActivatedAnyway ||
              scenario === Scenario.ValidationBlocked ||
              scenario === Scenario.LimitBlocked) &&
            !step.includes('restore');
          const applied = storedById(revisions, candidate.revisionId);
          if (scenario === Scenario.ActivatedAnyway && blocked && applied !== undefined) {
            state.active = applied;
            state.activationId = nextId();
            state.generation += 1;
            state.served = applied;
          }
          return {
            observedGeneration,
            outcome: blocked ? ('BLOCKED' as const) : ('READY' as const),
            problems: blocked
              ? [scenario === Scenario.ValidationBlocked ? 'UNSUPPORTED_SORT' : 'UNSUPPORTED_LIMIT']
              : [],
            revisionId: candidate.revisionId,
            validationId,
          };
        }),
    };
    const read: GuestRead = (_route, body) =>
      Effect.sync(() => listingAnswer(state.served, scenario, decodeQuestion(body)));
    return { calls, firstRevision, owner, read, revisions, state, view };
  });

type Search = Effect.Success<ReturnType<typeof scriptedSearch>>;

/** Runs one check against a scripted Search: the steps it recorded, what DEV lacks, and the Search itself. */
const runAgainst = (
  scenario: ScenarioName,
  run: (
    input: SettingsInput,
  ) => Effect.Effect<void, never, HttpClient.HttpClient | ProofRecorder | SecureRandom.SecureRandom>,
  queries: readonly string[] = [NO_MATCH, DEMO_QUERY],
) =>
  Effect.gen(function* against() {
    const search = yield* scriptedSearch(scenario);
    const before = search.view();
    // The live clock: fingerprints are Web Crypto digests, which a test clock would time out.
    yield* run({
      owner: search.owner,
      queries,
      read: search.read,
      storefrontAppId,
      tenantId,
      timeout: Duration.seconds(2),
      token: 'zkabcdefghij',
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
    );
    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    return {
      ...search,
      before,
      needsOnDev: yield* recorder.needsOnDev,
      steps: checks.map(({ step, verdict }) => [step, verdict]),
    };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

/** The draft head is active again, with the original fingerprint and the original effective options. */
const leftAsFound = (result: Search & { readonly before: ReturnType<Search['view']> }) => {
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

/** The step names every settings change of this label records. */
const stepsOf = (label: string) => ({
  activate: `${label}: activate the validated draft`,
  changed: `${label}: the live answer shows the activated change`,
  left: `${label}: rolled back and left exactly as found`,
  matches: `${label}: the live answer matches the active configuration`,
  read: `${label}: read and reproduce the active storefront configuration`,
  validate: `${label}: validate the draft`,
});
/** The calls a change that saved, validated and activated makes, then its restore. */
const changeCalls = (label: string, save: string) => [
  `save ${save}`,
  `validate ${label}: validate the draft`,
  `ACTIVATE ${label}: activate the validated draft`,
  `save ${label}: restore: save the original configuration`,
  `validate ${label}: restore: validate the original configuration`,
  `ROLLBACK ${label}: restore: roll back to the original activation`,
];
const passedChange = (label: string, save: string) => {
  const steps = stepsOf(label);
  return [
    [steps.read, 'PASS'],
    [steps.matches, 'PASS'],
    [save, 'PASS'],
    [steps.validate, 'PASS'],
    [steps.activate, 'PASS'],
    [steps.changed, 'PASS'],
    [steps.left, 'PASS'],
  ];
};

const SORT = 'sort and facets';
const SORT_STEPS = stepsOf(SORT);
const SORT_SAVE = `${SORT}: save a draft that sorts by TITLE_ASC by default and has no Brand facet`;
const PIN = 'pin';
const PIN_STEPS = stepsOf(PIN);
const PIN_SAVE = `${PIN}: save a draft that pins Product 3 of 3 first for one question`;
const PREVIEW_READY = 'preview: Guest preview offered on the Demo storefront';
const PREVIEW_CUSTOMER = 'preview: no synthetic customer preview scope is offered';

it.live('I5: turns the default sort and the Brand facet, sees both live, rolls back and leaves all as found', () =>
  Effect.gen(function* sortWellBehaved() {
    const result = yield* runAgainst(Scenario.WellBehaved, runSortAndFacetCheck);
    expect(result.steps).toEqual(passedChange(SORT, SORT_SAVE));
    expect(result.calls).toEqual(changeCalls(SORT, SORT_SAVE));
    expect(leftAsFound(result)).toBe(true);
  }),
);

it.live('I5: turns only the default sort when no Demo listing offers a Brand facet, and says why', () =>
  Effect.gen(function* sortNoBrand() {
    for (const [scenario, queries] of [
      [Scenario.NoBrand, [NO_MATCH, DEMO_QUERY]],
      [Scenario.WellBehaved, []],
    ] as const) {
      const result = yield* runAgainst(scenario, runSortAndFacetCheck, queries);
      expect(result.steps.slice(0, 4)).toEqual([
        [SORT_STEPS.read, 'PASS'],
        [`${SORT}: turn the Brand facet off`, 'BLOCKED'],
        [SORT_STEPS.matches, 'PASS'],
        [`${SORT}: save a draft that sorts by TITLE_ASC by default`, 'PASS'],
      ]);
      expect(result.steps.slice(-2)).toEqual([
        [SORT_STEPS.changed, 'PASS'],
        [SORT_STEPS.left, 'PASS'],
      ]);
      expect(leftAsFound(result)).toBe(true);
    }
  }),
);

it.live('I5: restores the draft head when validation blocks, without ever activating the change', () =>
  Effect.gen(function* sortBlocked() {
    const result = yield* runAgainst(Scenario.ValidationBlocked, runSortAndFacetCheck);
    expect(result.steps.slice(3)).toEqual([
      [SORT_STEPS.validate, 'FAIL'],
      [SORT_STEPS.left, 'PASS'],
    ]);
    expect(result.calls.filter((call) => call.startsWith('ACTIVATE'))).toEqual([]);
    expect(leftAsFound(result)).toBe(true);
  }),
);

it.live('I5 and I7: fail when the activated change never reaches the live listing, and still restore', () =>
  Effect.gen(function* notServed() {
    for (const [label, run] of [
      [SORT, runSortAndFacetCheck],
      [PIN, runPinCheck],
    ] as const) {
      const result = yield* runAgainst(Scenario.NotServed, run);
      expect(result.steps.slice(-2)).toEqual([
        [stepsOf(label).changed, 'FAIL'],
        [stepsOf(label).left, 'PASS'],
      ]);
      expect(leftAsFound(result)).toBe(true);
    }
  }),
);

it.live('I5 and I7: change nothing over existing Merchandising they could not put back exactly', () =>
  Effect.gen(function* merchandised() {
    for (const [label, run] of [
      [SORT, runSortAndFacetCheck],
      [PIN, runPinCheck],
    ] as const) {
      const result = yield* runAgainst(Scenario.Merchandised, run);
      expect(result.steps).toEqual([[stepsOf(label).read, 'BLOCKED']]);
      expect(result.calls).toEqual([]);
    }
  }),
);

it.live('I5 and I7: report a refused rollback as a configuration not left as found', () =>
  Effect.gen(function* refusedRollback() {
    for (const [label, run] of [
      [SORT, runSortAndFacetCheck],
      [PIN, runPinCheck],
    ] as const) {
      const result = yield* runAgainst(Scenario.RollbackRefused, run);
      expect(result.steps.at(-1)).toEqual([stepsOf(label).left, 'FAIL']);
      expect(leftAsFound(result)).toBe(false);
    }
  }),
);

it('I7: the pinned Product comes first and every other Product keeps its order', () => {
  expect(pinnedOrder(PRODUCTS, PRODUCTS[2])).toEqual([PRODUCTS[2], PRODUCTS[0], PRODUCTS[1]]);
});

it.live('I7: pins a Product first, sees it live, rolls back and leaves the Merchandising as found', () =>
  Effect.gen(function* pinWellBehaved() {
    const result = yield* runAgainst(Scenario.WellBehaved, runPinCheck);
    expect(result.steps).toEqual(passedChange(PIN, PIN_SAVE));
    expect(result.calls).toEqual(changeCalls(PIN, PIN_SAVE));
    // The Pin lived only in the reverted drafts: the active revision has no Merchandising again.
    expect(result.state.active.rules).toEqual([]);
    expect(leftAsFound(result)).toBe(true);
  }),
);

it.live('I7: is BLOCKED without a Demo question whose listing has two Products, and changes nothing', () =>
  Effect.gen(function* pinNoQuestion() {
    const result = yield* runAgainst(Scenario.WellBehaved, runPinCheck, [NO_MATCH]);
    expect(result.steps).toEqual([
      [PIN_STEPS.read, 'PASS'],
      [`${PIN}: pin a Product first`, 'BLOCKED'],
    ]);
    expect(result.calls).toEqual([]);
  }),
);

it.live('I9: passes when the host offers Guest preview and no synthetic customer preview, and changes nothing', () =>
  Effect.gen(function* previewOffered() {
    const result = yield* runAgainst(Scenario.WellBehaved, runPreviewCheck);
    expect(result.steps).toEqual([
      [PREVIEW_READY, 'PASS'],
      [PREVIEW_CUSTOMER, 'PASS'],
    ]);
    expect(result.calls).toEqual(['capabilities']);
    expect(result.needsOnDev).toEqual([]);
  }),
);

it.live('I9: fails Guest preview and names the missing preview key when the host has none', () =>
  Effect.gen(function* previewNoKey() {
    const result = yield* runAgainst(Scenario.NoPreviewKey, runPreviewCheck);
    expect(result.steps).toEqual([
      [PREVIEW_READY, 'FAIL'],
      [PREVIEW_CUSTOMER, 'PASS'],
    ]);
    expect(result.needsOnDev).toEqual([
      'the Commerce Search preview key (COMMERCE_SEARCH_PREVIEW_KEYS) on the Search host',
    ]);
  }),
);

it.live('I9: fails when the host offers a synthetic customer preview scope this check does not test', () =>
  Effect.gen(function* previewCustomer() {
    const result = yield* runAgainst(Scenario.CustomerPreview, runPreviewCheck);
    expect(result.steps).toEqual([
      [PREVIEW_READY, 'PASS'],
      [PREVIEW_CUSTOMER, 'FAIL'],
    ]);
  }),
);

const invalidLimit = (input: SettingsInput) =>
  Effect.gen(function* invalid() {
    const label = 'above bound';
    const baseline = yield* readSettingsBaseline(input, label);
    if (Option.isNone(baseline)) {
      return;
    }
    const { layer } = baseline.value;
    yield* runSettingsChange(input, label, baseline.value, {
      apply: saveLayer(input, { ...layer, autocompleteLimits: { products: 25 } }),
      describe: label,
      expectedProblem: 'UNSUPPORTED_LIMIT',
      observe: () => Effect.succeed({ fields: {}, matches: true }),
      revert: saveLayer(input, layer),
    });
  });
it.live(
  'expects a limit refusal alone, keeps the stored draft inactive, fails READY, another reason or activation, restores',
  () =>
    Effect.gen(function* refusal() {
      const validate = 'above bound: validate the draft';
      const inactive = 'above bound: the refused draft is never activated and the live answer stays';
      for (const [scenario, validated, kept] of [
        [Scenario.LimitBlocked, 'PASS', 'PASS'],
        [Scenario.ActivatedAnyway, 'PASS', 'FAIL'],
        [Scenario.ValidationBlocked, 'FAIL', 'PASS'],
        [Scenario.WellBehaved, 'FAIL', 'PASS'],
      ] as const) {
        const result = yield* runAgainst(scenario, invalidLimit);
        expect(result.steps).toContainEqual([validate, validated]);
        expect(result.steps).toContainEqual([inactive, kept]);
        expect(result.calls.some((call) => call.startsWith('ACTIVATE'))).toBe(false);
        if (scenario === Scenario.ActivatedAnyway) {
          expect(result.steps).toContainEqual(['above bound: rolled back and left exactly as found', 'FAIL']);
          expect(result.calls.some((call) => call.includes('restore'))).toBe(false);
          expect(leftAsFound(result)).toBe(false);
          continue;
        }
        expect(result.steps).toContainEqual(['above bound: rolled back and left exactly as found', 'PASS']);
        expect(leftAsFound(result)).toBe(true);
      }
    }),
);

/*
 * The Retail policy matrix (#1767 I4) on the shared storefront: four activations of the storefront layer, each
 * restored in its own frame. The signed-in listing answers the served price policy as `metricScope` and restarts a
 * cursor of an earlier generation. A fault while the second pair is active (a broken live answer, a cursor that
 * survives the change, or the run dying mid-check) must still leave every activation restored and the restore recorded.
 */
const pairs = [
  'STRICT_COMPATIBILITY/MATCHING_SELECTIONS',
  'STRICT_COMPATIBILITY/PRODUCT_LEVEL',
  'BROAD_PRODUCT/MATCHING_SELECTIONS',
  'BROAD_PRODUCT/PRODUCT_LEVEL',
] as const;
const reply = (status: number, body: string): Exchange => ({ body, elapsedMs: 1, status });
const runMatrix = Effect.fnUntraced(function* matrix(fault: '' | 'broken' | 'stale' | 'dies') {
  const search = yield* scriptedSearch(Scenario.WellBehaved);
  const before = search.view();
  const restart = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(StorefrontConflictProblemSchema))(
    yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, 'proof'),
  );
  const encodePage = Schema.encodeUnknownEffect(Schema.fromJsonString(StorefrontProductSearchResultsSchema));
  const ask = (extra: JsonBody) =>
    Effect.suspend(() => {
      const { layer } = search.state.served;
      const metricScope = layer.priceAvailabilityPolicy ?? 'MATCHING_SELECTIONS';
      const second = layer.variantPolicy === 'STRICT_COMPATIBILITY' && metricScope === 'PRODUCT_LEVEL';
      if (second && fault === 'dies' && extra['sort'] !== undefined) {
        return Effect.die('the run dies while the second pair is active');
      }
      if (second && fault === 'broken') {
        return Effect.succeed(reply(503, '{}'));
      }
      const issued = `generation-${String(search.state.generation)}`;
      if (extra['cursor'] !== undefined && extra['cursor'] !== issued && !(second && fault === 'stale')) {
        return Effect.succeed(reply(409, restart));
      }
      const one = extra['limit'] === 1;
      const items = PRODUCTS.slice(0, one ? 1 : 2).map(listingItem(DEMO_QUERY));
      const cursor = one ? { nextCursor: issued } : {};
      const page = { ...cursor, items, metricScope, sort: 'RELEVANCE', state: 'results', total: 2 };
      return encodePage(page).pipe(
        Effect.orDie,
        Effect.map((body) => reply(200, body)),
      );
    });
  const input = {
    owner: search.owner,
    queries: [DEMO_QUERY],
    read: search.read,
    storefrontAppId,
    tenantId,
    timeout: Duration.seconds(2),
    token: 'zkabcdefghij',
  };
  const exit = yield* runPolicies({ ask, input, marketId: 'market', retail: {} }).pipe(
    Effect.provideService(HttpClient.HttpClient, noHttp),
    Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
    Effect.exit,
  );
  const recorder = yield* ProofRecorder;
  const steps = (yield* recorder.checks).map(({ step, verdict }) => [step, verdict]);
  return { ...search, before, died: Exit.isFailure(exit), steps };
});
it.live('activates all four policy pairs, restores each and records it, also when the second pair fails or dies', () =>
  Effect.gen(function* policies() {
    for (const fault of ['', 'broken', 'stale', 'dies'] as const) {
      const result = yield* runMatrix(fault).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));
      const activated = fault === 'dies' ? pairs.slice(0, 2) : pairs;
      expect(result.died).toBe(fault === 'dies');
      expect(result.steps).toContainEqual([
        'retail: an unconfigured storefront uses strict compatibility and matching selections',
        'PASS',
      ]);
      for (const [n, pair] of activated.entries()) {
        const steps = stepsOf(pair);
        expect(result.steps).toContainEqual([steps.left, 'PASS']);
        expect(result.steps).toContainEqual([
          steps.changed,
          n === 1 && fault !== '' && fault !== 'dies' ? 'FAIL' : 'PASS',
        ]);
      }
      expect(result.calls.filter((call) => call.startsWith('ACTIVATE'))).toHaveLength(activated.length);
      expect(result.calls.filter((call) => call.startsWith('ROLLBACK'))).toHaveLength(activated.length);
      expect(leftAsFound(result)).toBe(true);
    }
  }),
);
