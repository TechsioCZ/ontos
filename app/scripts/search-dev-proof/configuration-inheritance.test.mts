import { ownerRefused } from '../search-local/outcomes.mts';
import { runBudgets, runRanking, runFieldChecks } from './settings-proof.mts';
import { TYPO_WORD, WORD_FORM } from './language.mts';
import { Duration, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  ConfigurationRevisionsPageSchema,
  ConfigurationViewSchema,
} from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import {
  SearchOptionsPatchSchema,
  optionsLayerKey,
} from '../../verticals/commerce-search/shared/configuration/policy.ts';
import type { SearchOptionsPatch } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import {
  BUSINESS_DEFAULTS_VERSION,
  discoveryDefaultsV1,
} from '../../verticals/commerce-search/src/configuration/policy/defaults.ts';
import {
  makeStorefrontProblem,
  StorefrontConflictProblemSchema,
} from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { StorefrontProductSearchResultsSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { layerFingerprint } from './configuration.mts';
import type { ActivateCandidate } from './configuration.mts';
import { runInheritance } from './configuration-inheritance.mts';
import { answerOf, currentSku, productHit } from './product-answers.fixture.mts';
import { ProofRecorder, proofRecorder } from './report.mts';
import type { SettingsOwner } from './settings.mts';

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

const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));

interface StoredRevision {
  readonly fingerprint: string;
  readonly layer: SearchOptionsPatch;
  readonly revisionId: string;
}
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

const query = 'orchidej';
const products = [
  productHit(nextId(), query, ['DIRECT']),
  productHit(nextId(), query, ['DIRECT']),
  productHit(nextId(), query, ['DIRECT']),
];
const rolledBack = 'rolled back';
const inheritStep = 'inherit Tenant limit';
/** The peer isolation checks, in the order the run takes their first answer. */
const peers = ['isolate tenant', 'isolate storefront'];
const initial = { autocompleteEnabled: true };
const scenarios = Schema.Literals([
  'good',
  'ignoredFacet',
  'small',
  'existing',
  'off',
  'concurrent',
  'variantCursor',
  'priceCursor',
  'facetCursor',
  'zero',
  'budget0',
  'budget1',
  'budget2',
  'exception',
  'weights',
  'priority',
  'invalidSort',
  'leak',
  'noPeer',
  'noEnglish',
  'protected',
  'missing',
  'inherit',
  'override',
  'reset',
  'replay',
  'cursor',
  'restore',
  'stale',
  'description',
  'typo',
  'morphology',
  'control',
  'unseeded',
  'profile',
  'unsupported',
  'preparing',
]);
type Scenario = typeof scenarios.Type;
const codeId = nextId();
const wordId = nextId();
const titleId = nextId();
const hit = (mechanism: string) => answerOf('listing', [productHit(wordId, query, [mechanism])]);
const empty = () => answerOf('listing', []);
const ranked = (fault: Scenario, layer: SearchOptionsPatch, question: string) => {
  const priority = question.startsWith('priorita');
  const reversed = priority
    ? layer.tierOrder !== undefined && fault !== 'priority'
    : layer.classWeights !== undefined && fault !== 'weights';
  const pair = [
    productHit(priority ? wordId : codeId, query, ['DIRECT']),
    priority
      ? productHit(codeId, query, ['TYPO'])
      : productHit(wordId, query, [], [{ field: 'PRODUCT_DESCRIPTION', kind: 'text', mechanism: 'DIRECT' }]),
  ];
  return answerOf('listing', reversed ? pair.toReversed() : pair);
};
const fieldAnswer = (fault: Scenario, layer: SearchOptionsPatch, question: string) => {
  const descriptionOff =
    layer.fields?.some((field) => field.key.kind === 'PRODUCT_DESCRIPTION' && field.enabled === false) === true;
  const typoOff = layer.typoEnabled === false;
  if (fault === 'unseeded') {
    return empty();
  }
  if (question.startsWith('poradi') || question.startsWith('priorita')) {
    return ranked(fault, layer, question);
  }
  if (question.startsWith('kod')) {
    // The current SKU stays first whatever the weights and tier order, unless Search lets them outrank it.
    const changed = layer.classWeights !== undefined || layer.tierOrder !== undefined;
    const pair = [productHit(codeId, query, [], [currentSku]), productHit(titleId, query, ['EXACT_TITLE'])];
    return answerOf('listing', fault === 'protected' && changed ? pair.toReversed() : pair);
  }
  if (question.startsWith('popis')) {
    if (descriptionOff && fault !== 'description') {
      return empty();
    }
    return answerOf('listing', [
      productHit(wordId, query, [], [{ field: 'PRODUCT_DESCRIPTION', kind: 'text', mechanism: 'DIRECT' }]),
    ]);
  }
  if (question.startsWith(TYPO_WORD)) {
    return typoOff && fault !== 'typo' ? empty() : hit('TYPO');
  }
  if (question.startsWith(WORD_FORM)) {
    return typoOff && fault === 'morphology' ? hit('DIRECT') : hit('MORPHOLOGY');
  }
  return descriptionOff && fault === 'control' ? empty() : hit('DIRECT');
};
const spelling = (question: string, fault: Scenario, layer: SearchOptionsPatch, exception: boolean) => {
  const distance = question.split(' ')[0]?.split('x').length ?? 1;
  if (!question.startsWith('b') || distance === 1) {
    return hit('DIRECT');
  }
  const limit = layer.typoBudgets?.long;
  if (exception && fault !== 'exception') {
    return empty();
  }
  const wrong = fault === `budget${limit}`;
  return distance - 1 <= (limit ?? 2) === wrong ? empty() : hit('TYPO');
};
const initialLayer = (fault: Scenario): SearchOptionsPatch => {
  if (fault === 'off') {
    return { autocompleteEnabled: false };
  }
  if (fault === 'existing') {
    return { ...initial, autocompleteLimits: { products: 4 } };
  }
  return initial;
};
const exercise = (fault: Scenario, fields = false, ranking = false, budgets = false) =>
  Effect.gen(function* simulate() {
    const original = initialLayer(fault);
    let layer = original;
    let parent: SearchOptionsPatch = {};
    let exception = false;
    let draft = 1;
    let generation = 1;
    let revisionId = nextId();
    let activeRevision = revisionId;
    let activationId = nextId();
    const limit = () =>
      layer.autocompleteLimits?.products ?? parent.autocompleteLimits?.products ?? (fault === 'small' ? 2 : 5);
    const current = Effect.sync(() => {
      const shop = { kind: 'STOREFRONT', layerKey, revisionId };
      const tenant = { kind: 'TENANT', layerKey: optionsLayerKey({ kind: 'TENANT' }), revisionId };
      const origin = layer.autocompleteLimits?.products === undefined ? tenant : shop;
      const defaults = discoveryDefaultsV1.options;
      return decodeView({
        activationId,
        businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
        draftVersion: draft,
        generation,
        options: {
          ...defaults,
          autocompleteEnabled: layer.autocompleteEnabled ?? defaults.autocompleteEnabled,
          autocompleteLimits: { ...defaults.autocompleteLimits, products: limit() },
          facetSelections: defaults.facetSelections.map((f) =>
            f.key.kind === 'BRAND' && layer.facetSelections && fault !== 'ignoredFacet' ? { ...f, enabled: false } : f,
          ),
          priceAvailabilityPolicy: layer.priceAvailabilityPolicy ?? defaults.priceAvailabilityPolicy,
          typoEnabled: layer.typoEnabled ?? true,
          variantPolicy: layer.variantPolicy ?? defaults.variantPolicy,
        },
        provenance: {
          autocompleteEnabled: shop,
          'autocompleteLimits.products': origin,
          typoEnabled: { ...shop, kind: 'STOREFRONT_LOCALE' },
        },
        revisionId: activeRevision,
        scope: { languageTag: 'cs', storefrontAppId, tenantId },
      });
    });
    const save = (options: typeof SearchOptionsPatchSchema.Encoded | undefined, isTenant: boolean) =>
      Effect.gen(function* saveOptions() {
        const patch = yield* Schema.decodeUnknownEffect(SearchOptionsPatchSchema)(options ?? {}).pipe(Effect.orDie);
        if (isTenant) {
          parent = patch;
        } else {
          layer = patch;
        }
        revisionId = nextId();
        draft += 1;
        return { draftVersion: draft, revisionId };
      });
    const validate = () => {
      const tenantChange = parent.autocompleteLimits?.products === 2 && generation === 1;
      const preparing = (fault === 'profile' && layer.fields !== undefined) || (fault === 'preparing' && tenantChange);
      const unsupported = fault === 'unsupported' && tenantChange;
      const problems = [
        ...(parent.defaultSort ? ['INVALID_OPTIONS'] : []),
        ...(preparing ? ['PROFILE_GENERATION_REQUIRED'] : []),
        ...(unsupported ? ['UNSUPPORTED_LIMIT'] : []),
      ];
      return Effect.succeed({
        observedGeneration: generation,
        outcome: problems.length > 0 ? ('BLOCKED' as const) : ('READY' as const),
        problems,
        revisionId,
        validationId: nextId(),
      });
    };
    const activate = ({
      expectedGeneration,
      operation,
    }: Pick<ActivateCandidate, 'expectedGeneration'> & { readonly operation: { readonly kind: string } }) =>
      Effect.sync(() => {
        if (expectedGeneration === generation || fault === 'replay') {
          activeRevision = revisionId;
          generation += 1;
          activationId = nextId();
        }
        if (!fields && generation === 4) {
          expect(operation.kind).toBe('RESET');
        }
        if ((fault === 'inherit' && generation === 2) || (fault === 'reset' && generation === 4)) {
          parent = initial;
        }
        if (fault === 'override' && generation === 3) {
          layer = initial;
        }
        return { activationId, generation, revisionId };
      });
    const owner: SettingsOwner = {
      activate,
      authorizePreview: () => Effect.die('unexpected preview'),
      capabilities: Effect.die('unexpected capabilities'),
      current,
      revision: (n) =>
        Effect.gen(function* revision() {
          const shopFingerprint = yield* layerFingerprint(BUSINESS_DEFAULTS_VERSION, storefrontAppId, layer);
          const tenantFingerprint =
            Object.keys(parent).length > 0
              ? yield* layerFingerprint(BUSINESS_DEFAULTS_VERSION, storefrontAppId, parent)
              : '';
          const fingerprint = [
            shopFingerprint,
            tenantFingerprint,
            exception ? 'exception' : '',
            fault === 'restore' && n > 1 ? 'unexpected' : '',
          ].join('');
          return revisionItem({ fingerprint, layer, revisionId }, n);
        }),
      save: ({ expectedDraftVersion, options }) =>
        expectedDraftVersion !== draft && fault !== 'concurrent'
          ? Effect.fail(ownerRefused('storefront', 'stale', 'commerce-search', 'STALE_DRAFT'))
          : save(options[0]?.options, false),
      saveMerchandising: () => Effect.die('unexpected merchandising'),
      validate,
    };
    const restart = yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, 'proof');
    const conflict = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(StorefrontConflictProblemSchema))(restart);
    // A cursor is bound to the configuration generation that issued it.
    const first = () =>
      Schema.encodeUnknownSync(Schema.fromJsonString(StorefrontProductSearchResultsSchema))({
        items: products.slice(0, 1),
        nextCursor: `generation-${generation}`,
        sort: 'RELEVANCE',
        state: 'results',
        total: 2,
      });
    const peer = () => answerOf('suggestions', products.slice(0, fault === 'leak' ? limit() : 3));
    const input: Parameters<typeof runInheritance>[0] = {
      english: current.pipe(
        Effect.map((view) =>
          decodeView({
            ...view,
            options: { ...view.options, typoEnabled: fault === 'leak' ? view.options.typoEnabled : true },
            scope: { ...view.scope, languageTag: fault === 'noEnglish' ? 'cs' : 'en' },
          }),
        ),
      ),
      observers: fault === 'noPeer' ? {} : { storefront: peer, tenant: peer },
      owner,
      queries: fault === 'missing' ? [] : [query],
      read: (route, body) => {
        if (budgets && fault !== 'unseeded') {
          return spelling(Schema.decodeUnknownSync(Schema.String)(body['query']), fault, layer, exception);
        }
        if (fields) {
          return fieldAnswer(fault, layer, Schema.decodeUnknownSync(Schema.String)(body['query']));
        }
        if (route === 'suggestions') {
          if (fault === 'zero' && limit() === 0) {
            return peer();
          }
          if (body['locale'] === 'en') {
            return peer();
          }
          return answerOf(route, products.slice(0, fault === 'stale' && generation > 1 ? 3 : limit()));
        }
        if (!('cursor' in body)) {
          return Effect.succeed({ body: first(), elapsedMs: 1, status: 200 });
        }
        return body['cursor'] === `generation-${generation}` ||
          fault === 'cursor' ||
          (fault === 'variantCursor' && generation === 7) ||
          (fault === 'priceCursor' && generation === 8) ||
          (fault === 'facetCursor' && generation === 9)
          ? answerOf(route, products.slice(1, 2))
          : Effect.succeed({ body: conflict, elapsedMs: 1, status: 409 });
      },
      storefrontAppId,
      tenant: {
        activate: (candidate) =>
          parent.defaultSort && fault !== 'invalidSort'
            ? Effect.fail(ownerRefused('storefront', 'sort', 'commerce-search', 'invalid'))
            : activate(candidate),
        save: ({ options }) => save(options[0]?.options, true),
        validate,
      },
      tenantId,
      timeout: Duration.zero,
      token: 'abcdefghij',
    };
    const random = yield* Layer.build(SecureRandom.layerWebCrypto);
    if (budgets) {
      yield* runBudgets(input, ({ changes }) => {
        exception = changes.length > 0;
        return save(initial, false);
      }).pipe(Effect.provideContext(random));
      expect(exception).toBe(false);
    } else if (ranking) {
      yield* runRanking(input).pipe(Effect.provideContext(random));
    } else {
      yield* (fields ? runFieldChecks(input) : runInheritance(input)).pipe(Effect.provideContext(random));
    }
    expect(layer).toEqual(original);
    expect(parent).toEqual({});
    const checks = yield* (yield* ProofRecorder).checks;
    return { checks, draft };
  }).pipe(
    Effect.provideServiceEffect(ProofRecorder, proofRecorder),
    Effect.provideService(HttpClient.HttpClient, noHttp),
  );

it.live('inherits, overrides, resets, rejects a previously working cursor and restores both layers', () =>
  Effect.gen(function* success() {
    const { checks, draft } = yield* exercise('good');
    expect(draft).toBe(14);
    expect(checks.filter((c) => c.verdict !== 'PASS')).toEqual([]);
    expect(checks.filter((c) => c.step.endsWith('effective and live'))).toHaveLength(4);
    expect(checks.filter((c) => peers.includes(c.step)).map((c) => c.verdict)).toEqual(['PASS', 'PASS']);
  }),
);
it.live('does not write without a paging witness', () =>
  Effect.gen(function* absent() {
    const { checks, draft } = yield* exercise('missing');
    expect(draft).toBe(1);
    expect(checks.at(-1)?.verdict).toBe('BLOCKED');
  }),
);
for (const [fault, step] of [
  ['leak', 'isolate language'],
  ['leak', 'isolate storefront'],
  ['leak', 'isolate tenant'],
  ['concurrent', 'reject stale draft save'],
  ['variantCursor', 'variant policy cursor'],
  ['priceCursor', 'price policy cursor'],
  ['ignoredFacet', 'Brand facet cursor'],
  ['facetCursor', 'Brand facet cursor'],
  ['zero', 'zero storefront limit: effective'],
  ['invalidSort', 'refuse incompatible Tenant sort'],
  ['inherit', 'inherit Tenant limit: effective'],
  ['override', 'storefront override: effective'],
  ['reset', 'RESET storefront: effective'],
  ['cursor', 'old listing cursor'],
  ['replay', 'replay Tenant activation'],
  ['restore', 'original fingerprint'],
  ['stale', 'storefront override: effective'],
] as const) {
  it.live(`detects ${fault} failure and still restores`, () =>
    Effect.gen(function* broken() {
      const { checks } = yield* exercise(fault);
      expect(checks.some((c) => c.step.includes(step) && c.verdict === 'FAIL')).toBe(true);
    }),
  );
}

it.live('disables description and typo independently with live positive controls and two verified rollbacks', () =>
  Effect.gen(function* fieldsPass() {
    const { checks, draft } = yield* exercise('good', true);
    expect(draft).toBe(5);
    expect(checks.every((c) => c.verdict === 'PASS')).toBe(true);
    expect(checks.filter((c) => c.step.includes(rolledBack))).toHaveLength(2);
  }),
);
for (const fault of ['description', 'typo', 'morphology', 'control'] as const) {
  it.live(`detects wrong ${fault} behavior on the live listing and restores`, () =>
    Effect.gen(function* fieldsFail() {
      const { checks } = yield* exercise(fault, true);
      expect(checks.some((c) => c.step.includes('live answer shows') && c.verdict === 'FAIL')).toBe(true);
      expect(checks.filter((c) => c.step.includes(rolledBack) && c.verdict === 'PASS')).toHaveLength(2);
    }),
  );
}
it.live('fails a refused Tenant change and leaves both layers as found', () =>
  Effect.gen(function* refused() {
    const { checks } = yield* exercise('unsupported');
    expect(checks.some((c) => c.step === inheritStep && c.verdict === 'FAIL')).toBe(true);
    expect(checks.some((c) => c.verdict === 'BLOCKED')).toBe(false);
    expect(checks.filter((c) => c.step.includes('restored')).every((c) => c.verdict === 'PASS')).toBe(true);
  }),
);
it.live('blocks a Tenant change whose profile is still preparing and leaves both layers as found', () =>
  Effect.gen(function* preparing() {
    const { checks } = yield* exercise('preparing');
    expect(checks.some((c) => c.step === inheritStep && c.verdict === 'BLOCKED')).toBe(true);
    expect(checks.some((c) => c.verdict === 'FAIL')).toBe(false);
  }),
);
for (const fault of ['unseeded', 'profile'] as const) {
  it.live(`blocks without ${fault === 'profile' ? 'a serving profile' : 'the word Product'}`, () =>
    Effect.gen(function* blocked() {
      const { checks, draft } = yield* exercise(fault, true);
      expect(checks.some((c) => c.verdict === 'BLOCKED')).toBe(true);
      expect(checks.some((c) => c.verdict === 'FAIL')).toBe(false);
      expect(draft).toBe(fault === 'profile' ? 5 : 1);
    }),
  );
}

it.live('blocks only missing peers', () =>
  Effect.gen(function* missingPeers() {
    const { checks } = yield* exercise('noPeer');
    expect(checks.filter((c) => c.verdict === 'BLOCKED').map((c) => c.step)).toEqual(peers);
  }),
);

it.live('blocks the language check without an English scope', () =>
  Effect.gen(function* noEnglish() {
    const { checks } = yield* exercise('noEnglish');
    expect(checks.filter((c) => c.verdict !== 'PASS').map((c) => [c.step, c.verdict])).toEqual([
      ['isolate language', 'BLOCKED'],
    ]);
  }),
);

for (const fault of ['good', 'weights', 'priority', 'protected', 'unseeded'] as const) {
  it.live(`ranking ${fault}`, () =>
    Effect.gen(function* ranking() {
      const { checks } = yield* exercise(fault, true, true);
      if (fault === 'good') {
        expect(checks.every((c) => c.verdict === 'PASS')).toBe(true);
        expect(checks.filter((c) => c.step.includes(rolledBack))).toHaveLength(2);
      } else if (fault === 'unseeded') {
        expect(checks.filter((c) => c.verdict === 'BLOCKED')).toHaveLength(2);
        expect(checks.some((c) => c.verdict === 'FAIL')).toBe(false);
      } else if (fault === 'protected') {
        expect(checks.filter((c) => c.step.endsWith('shows the activated change')).map((c) => c.verdict)).toEqual([
          'FAIL',
          'FAIL',
        ]);
      } else {
        expect(checks.some((c) => c.step.includes(fault) && c.verdict === 'FAIL')).toBe(true);
      }
    }),
  );
}

for (const fault of ['good', 'budget0', 'budget1', 'budget2', 'exception', 'unseeded'] as const) {
  it.live(`edit distance ${fault}`, () =>
    Effect.gen(function* budgetTest() {
      const { checks } = yield* exercise(fault, true, false, true);
      if (fault === 'good') {
        expect(checks.every((c) => c.verdict === 'PASS')).toBe(true);
        expect(checks.filter((c) => c.step.includes(rolledBack))).toHaveLength(4);
      } else if (fault === 'unseeded') {
        expect(checks.filter((c) => c.verdict === 'BLOCKED')).toHaveLength(4);
      } else {
        expect(checks.some((c) => c.step.includes(fault.replace('budget', 'budget ')) && c.verdict === 'FAIL')).toBe(
          true,
        );
      }
    }),
  );
}

for (const fault of ['small', 'existing', 'off'] as const) {
  it.live(`blocks ${fault} autocomplete before any write`, () =>
    Effect.gen(function* blockedLimit() {
      const { checks, draft } = yield* exercise(fault);
      expect(draft).toBe(1);
      expect(checks.at(-1)).toMatchObject({ step: inheritStep, verdict: 'BLOCKED' });
    }),
  );
}
