import { Layer, Clock, Duration, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { StorefrontProductSearchResultsSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import {
  ConfigurationRevisionsPageSchema,
  ConfigurationViewSchema,
} from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import { optionsLayerKey } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import {
  BUSINESS_DEFAULTS_VERSION,
  discoveryDefaultsV1,
} from '../../verticals/commerce-search/src/configuration/policy/defaults.ts';
import { ownerRefused } from '../search-local/outcomes.mts';
import { layerFingerprint } from './configuration.mts';
import type { GuestRead } from './outcomes.mts';
import { runHiddenPin, runRankingChecks } from './pin.mts';
import { answerOf, currentSku, productHit } from './product-answers.fixture.mts';
import { ProofRecorder, proofRecorder } from './report.mts';
import { checkTenantTitle } from './settings.mts';
import type { SettingsOwner, MerchandisingCandidate } from './settings.mts';

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const storefrontAppId = 'ontos-demo-search';
/** A Demo word whose listing has three Products that carry a Brand. */
const DEMO_QUERY = 'orchidej';

const PRODUCTS = [
  'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9',
  '72bcd003-fcd5-4676-b1c8-8354cb322ad1',
  '435c5d01-e47d-47da-9c2c-c1393923a45b',
] as const;
const brandId = '9b1f2c84-5d1e-4b0a-9c55-0d3c0f6f7a21';
const layerKey = optionsLayerKey({ kind: 'STOREFRONT', storefrontAppId });
let ids = 0;
const nextId = () => {
  ids += 1;
  return `00000000-0000-4000-8000-${String(ids).padStart(12, '0')}`;
};
const decodeView = Schema.decodeUnknownSync(ConfigurationViewSchema);
const decodePage = Schema.decodeUnknownSync(ConfigurationRevisionsPageSchema);
const encode = Schema.encodeUnknownEffect(Schema.fromJsonString(StorefrontProductSearchResultsSchema));
const skuQuery = 'SKU-123';
const faults = [
  'default',
  'relevance',
  'boost',
  'bury',
  'expiry',
  'facet',
  'prefix',
  'rollback',
  'sku',
  'title',
  'total',
  'unmatched',
] as const;
type Fault = (typeof faults)[number] | 'none';
/** Another Demo word: its only Product does not match DEMO_QUERY. */
const outsiderQuery = 'kaktus';
const OUTSIDER = '5d6e7f80-91a2-4b3c-8d4e-5f6a7b8c9d0e';
const changed = (mode: string) => `${mode}: the live answer shows the activated change`;
/** Each wrong behaviour of DEV, and the check that must FAIL on it. */
const defaultChecks = ['boost', 'bury', 'Pin'].map((mode) => changed(`default title ignores ${mode}`));
const errors = {
  boost: [changed('boost'), changed('default title ignores boost')],
  bury: [changed('bury'), changed('default title ignores bury')],
  default: defaultChecks,
  expiry: ['expiry: Pin expires before rollback'],
  facet: [...['boost', 'bury', 'expiry', 'unmatched', 'sku'].map(changed), ...defaultChecks],
  prefix: ['expiry: suggestions follow the pinned listing'],
  relevance: defaultChecks,
  // The Boost left active: every later check finds a live answer other than its baseline and changes nothing.
  rollback: [
    'ranking: configured title default: the live answer matches the active configuration',
    'boost: rolled back and left exactly as found',
    ...['bury', 'expiry', 'unmatched', 'sku'].map(
      (mode) => `${mode}: the live answer matches the active configuration`,
    ),
  ],
  sku: [changed('sku')],
  title: ['expiry: explicit title sort ignores Pin', ...defaultChecks],
  total: [...['boost', 'bury', 'expiry', 'unmatched', 'sku'].map(changed), ...defaultChecks],
  unmatched: [changed('unmatched')],
} satisfies Readonly<Record<Exclude<Fault, 'none'>, readonly string[]>>;
type Rules = MerchandisingCandidate['rules'];
const [a, b, c] = PRODUCTS;
const orderFor = (fault: Fault, rules: Rules, now: number, sku: boolean, title: boolean): readonly string[] => {
  const [rule] = rules;
  if (title && fault !== 'title') {
    return [b, a, c];
  }
  if (!rule) {
    return PRODUCTS;
  }
  if (rules.length === 2) {
    return fault === 'unmatched' ? [c, OUTSIDER, a, b] : [c, a, b];
  }
  if (rule.kind === 'BOOST') {
    return fault === 'boost' ? PRODUCTS : [c, a, b];
  }
  if (rule.kind === 'BURY') {
    return fault === 'bury' ? PRODUCTS : [b, c, a];
  }
  if (sku) {
    return fault === 'sku' ? [c, a, b] : [a, c, b];
  }
  return rule.endsAt !== undefined && now >= rule.endsAt && fault !== 'expiry' ? PRODUCTS : [c, a, b];
};
const reader =
  (fault: Fault, active: () => Rules, titleDefault: () => boolean): GuestRead =>
  (route, body) =>
    Effect.gen(function* read() {
      const rules = active();
      const sku = body['query'] === skuQuery;
      const sort = body['sort'] ?? (titleDefault() ? 'TITLE_ASC' : 'RELEVANCE');
      const showTitle =
        sort === 'TITLE_ASC' && !(fault === 'default' && body['sort'] === undefined && rules.length > 0);
      const order =
        body['query'] === outsiderQuery
          ? [OUTSIDER]
          : orderFor(
              fault,
              fault === 'relevance' && titleDefault() ? [] : rules,
              yield* Clock.currentTimeMillis,
              sku,
              showTitle,
            );
      const items = order.map((id) => productHit(id, DEMO_QUERY, [], sku && id === a ? [currentSku] : []));
      if (route === 'suggestions') {
        return yield* answerOf(
          route,
          fault === 'prefix' ? items.slice(1) : items.slice(0, discoveryDefaultsV1.options.autocompleteLimits.products),
        );
      }
      const count = rules.length && fault === 'facet' ? 2 : 3;
      const facets = {
        items: [{ key: { kind: 'brand' }, kind: 'values', values: [{ count, value: { brandId, kind: 'brand' } }] }],
        state: 'ready',
      };
      const encoded = yield* encode({
        facets,
        items,
        sort,
        state: 'results',
        total: order.length + (rules.length && fault === 'total' ? 1 : 0),
      }).pipe(Effect.orDie);
      return { body: encoded, elapsedMs: 1, status: 200 };
    });
// late: the Pin reaches Search only after the first answer and then leaks the hidden Product.
const leaks = ['safe', 'hit', 'order', 'facet', 'total', 'suggestions', 'late', 'missing'] as const;
type Leak = (typeof leaks)[number];
const hiddenReader = (leak: Leak, active: () => Rules): GuestRead => {
  let pinnedListings = 0;
  return (route, body) =>
    Effect.gen(function* denied() {
      const [rule] = active();
      const pinned = rule?.kind === 'PIN' && rule.selector.kind === 'PRODUCT' && rule.selector.ref.resourceId === c;
      pinnedListings += pinned && route === 'listing' ? 1 : 0;
      const late = leak === 'late' && pinnedListings < 2;
      const leaking = leak === 'late' ? 'hit' : leak;
      const fault = pinned && !late ? leaking : 'safe';
      const visible = fault === 'order' ? [b, a] : [a, b];
      const order =
        leak === 'missing' || fault === 'hit' || (route === 'suggestions' && fault === 'suggestions')
          ? [c, a, b]
          : visible;
      const items = order.map((id) => productHit(id, DEMO_QUERY, []));
      if (route === 'suggestions') {
        return yield* answerOf(route, items);
      }
      const facets = {
        items: [
          {
            key: { kind: 'brand' },
            kind: 'values',
            values: [{ count: fault === 'facet' ? 3 : 2, value: { brandId, kind: 'brand' } }],
          },
        ],
        state: 'ready',
      };
      const encoded = yield* encode({
        facets,
        items,
        sort: body['sort'],
        state: 'results',
        total: fault === 'total' ? 3 : items.length,
      }).pipe(Effect.orDie);
      return { body: encoded, elapsedMs: 1, status: 200 };
    });
};
const noHttp = HttpClient.make(() => Effect.die('unexpected HTTP'));
const proofPrincipal = '7a3f0d52-5b9e-4c1a-8f1e-3c2b1a0d9e8f';
const lostResponse = Effect.timeoutOrElse(Effect.never, {
  duration: Duration.millis(1),
  orElse: () => ownerRefused('storefront', 'activate', 'commerce-search', 'response timed out'),
});
const exercise = (
  fault: Fault,
  queries: readonly string[] = [DEMO_QUERY, outsiderQuery, skuQuery],
  autocomplete = true,
  leak?: Leak,
  override = false,
  reject = false,
  interruption?: 'timeout' | 'nested',
) =>
  Effect.gen(function* run() {
    const layer = override
      ? { autocompleteEnabled: autocomplete, defaultSort: 'RELEVANCE' as const }
      : { autocompleteEnabled: autocomplete };
    let protectedHead: { activationId: string; draft: string; generation: number; saves: number } | undefined;
    let titleDefault = false;
    let titleDraft = false;
    const titleFingerprint = yield* layerFingerprint(BUSINESS_DEFAULTS_VERSION, storefrontAppId, layer, true);
    const tenantIds = new Set<string>();
    let saves = 0;
    const fingerprint = yield* layerFingerprint(BUSINESS_DEFAULTS_VERSION, storefrontAppId, layer);
    let draftVersion = 3;
    let generation = 5;
    let revisionId = nextId();
    let activationId = nextId();
    let draft = revisionId;
    let rules: Rules = [];
    let active: Rules = [];
    const owner: SettingsOwner = {
      activate: ({ operation }) =>
        Effect.sync(() => {
          if (operation.kind === 'ROLLBACK') {
            expect(tenantIds.has(operation.activationId)).toBe(false);
          }
          if (operation.kind !== 'ROLLBACK' || fault !== 'rollback') {
            active = rules;
          }
          revisionId = draft;
          activationId = nextId();
          generation += 1;
          const receipt = { activationId, generation, revisionId };
          if (titleDefault && interruption === 'nested' && !protectedHead) {
            draft = nextId();
            draftVersion += 1;
            revisionId = draft;
            activationId = nextId();
            generation += 1;
            protectedHead = { activationId, draft, generation, saves };
          }
          return receipt;
        }),
      authorizePreview: () => Effect.die('unexpected preview'),
      capabilities: Effect.die('unexpected capabilities'),
      current: Effect.sync(() =>
        decodeView({
          activationId,
          businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
          draftVersion,
          generation,
          options: {
            ...discoveryDefaultsV1.options,
            autocompleteEnabled: autocomplete,
            defaultSort: titleDefault ? 'TITLE_ASC' : 'RELEVANCE',
          },
          provenance: {
            ...Object.fromEntries(
              titleDefault
                ? [['defaultSort', { kind: 'TENANT', layerKey: optionsLayerKey({ kind: 'TENANT' }), revisionId }]]
                : [],
            ),
            ...Object.fromEntries(override ? [['defaultSort', { kind: 'STOREFRONT', layerKey, revisionId }]] : []),
            autocompleteEnabled: { kind: 'STOREFRONT', layerKey, revisionId },
          },
          revisionId,
          scope: { languageTag: 'cs', storefrontAppId, tenantId },
        }),
      ),
      revision: (revisionNumber) =>
        Effect.sync(() => {
          const [item] = decodePage({
            items: [
              {
                kind: 'REVISION',
                revision: {
                  actionInvocationId: nextId(),
                  businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
                  editedSection: 'MERCHANDISING',
                  editedTarget: { kind: 'STOREFRONT', storefrontAppId },
                  fingerprint: titleDefault ? titleFingerprint : fingerprint,
                  principalId: proofPrincipal,
                  recordedAt: '2026-12-17T10:00:00.000Z',
                  revisionId: draft,
                  revisionNumber,
                },
              },
            ],
          }).items;
          return item?.kind === 'REVISION' ? Option.some(item.revision) : Option.none();
        }),
      save: (candidate) =>
        Effect.sync(() => {
          const options = candidate.options[0]?.options;
          expect(options).toEqual(layer);
          saves += 1;
          draft = nextId();
          draftVersion += 1;
          return { draftVersion, revisionId: draft };
        }),
      saveMerchandising: (candidate) =>
        Effect.sync(() => {
          ({ rules } = candidate);
          saves += 1;
          draft = nextId();
          draftVersion += 1;
          return { draftVersion, revisionId: draft };
        }),
      validate: () =>
        Effect.succeed({
          observedGeneration: generation,
          outcome: 'READY',
          problems: [],
          revisionId: draft,
          validationId: nextId(),
        }),
    };
    const clock = yield* Clock.Clock;
    let now = yield* Clock.currentTimeMillis;
    const fast: Clock.Clock = {
      currentTimeMillis: Effect.sync(() => now),
      currentTimeMillisUnsafe: () => now,
      currentTimeNanos: clock.currentTimeNanos,
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      // Long waits pass at once; short ones are waited and move this clock too, so a bounded poll ends.
      sleep: (duration) =>
        (Duration.toMillis(duration) > 59_000 ? Effect.void : clock.sleep(duration)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              now += Duration.toMillis(duration);
            }),
          ),
        ),
    };
    const input = {
      owner,
      queries,
      read: leak
        ? hiddenReader(leak, () => active)
        : reader(
            fault,
            () => active,
            () => titleDefault,
          ),
      storefrontAppId,
      tenantId,
      // A late leak needs a second answer within the freshness bound.
      timeout: leak === 'late' ? Duration.millis(1500) : Duration.zero,
      token: 'zkabcdefghij',
    };
    yield* (
      leak
        ? runHiddenPin(input, DEMO_QUERY, c, [a, b])
        : runRankingChecks(input, {
            activateTenant: ({ operation }) =>
              Effect.gen(function* activateTenant() {
                expect(operation.kind).toBe('ACTIVATE');
                titleDefault = titleDraft;
                revisionId = draft;
                activationId = nextId();
                tenantIds.add(activationId);
                generation += 1;
                if (titleDefault && interruption === 'timeout') {
                  protectedHead = { activationId, draft, generation, saves };
                  return yield* lostResponse;
                }
                return { activationId, generation, revisionId };
              }),
            saveOptions: (candidate) =>
              Effect.sync(() => {
                expect(candidate.target.kind).toBe('TENANT');
                const options = candidate.options[0]?.options;
                titleDraft = !!options && 'defaultSort' in options && options.defaultSort === 'TITLE_ASC';
                saves += 1;
                draft = nextId();
                draftVersion += 1;
                return { draftVersion, revisionId: draft };
              }),
            validateTenant: () =>
              Effect.succeed({
                observedGeneration: generation,
                outcome: reject && titleDraft ? 'BLOCKED' : 'READY',
                problems: [],
                revisionId: draft,
                validationId: nextId(),
              }),
          })
    ).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
      Effect.provideService(Clock.Clock, fast),
    );

    if (interruption === 'timeout') {
      expect(protectedHead).toEqual({ activationId, draft, generation, saves });
      // A later operator saves and activates the same title under demo-owner.
      draft = nextId();
      revisionId = draft;
      draftVersion += 1;
      activationId = nextId();
      generation += 1;
      protectedHead = { activationId, draft, generation, saves };
      yield* checkTenantTitle(owner).pipe(
        Effect.provideService(HttpClient.HttpClient, noHttp),
        Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
      );
    }
    const checks = yield* (yield* ProofRecorder).checks;
    if (interruption) {
      expect(protectedHead).toEqual({ activationId, draft, generation, saves });
      expect(titleDefault).toBe(true);
      expect(titleDraft).toBe(true);
    } else {
      expect(titleDefault).toBe(false);
      expect(titleDraft).toBe(false);
    }
    return { active, checks, saves };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));
const verdicts = (checks: readonly { readonly step: string; readonly verdict: string }[], verdict: string) =>
  checks.filter((check) => check.verdict === verdict).map(({ step }) => step);
it.live(
  'checks the complete ranking, unmatched Pin, expiry, explicit sort, suggestions and SKU, restoring each edit',
  () =>
    Effect.gen(function* good() {
      const { active, checks } = yield* exercise('none');
      expect(checks.filter((check) => check.verdict !== 'PASS')).toEqual([]);
      expect(checks.filter((check) => check.step.includes('rolled back'))).toHaveLength(9);
      expect(active).toEqual([]);
    }),
);
for (const fault of faults) {
  it.live(`fails exactly the ${fault} check on wrong ${fault} behaviour`, () =>
    Effect.gen(function* bad() {
      const { active, checks } = yield* exercise(fault);
      expect(verdicts(checks, 'FAIL').toSorted()).toEqual([...errors[fault]].toSorted());
      if (fault !== 'rollback') {
        expect(active).toEqual([]);
      }
    }),
  );
}
it.live('blocks Tenant ordering under an explicit storefront default', () =>
  Effect.gen(function* blocked() {
    const { checks } = yield* exercise('none', undefined, true, undefined, true);
    expect(verdicts(checks, 'BLOCKED')).toEqual(['ranking: configured title default']);
  }),
);
it.live('restores a rejected Tenant draft before leaving the proof', () =>
  Effect.gen(function* rejected() {
    const { checks } = yield* exercise('none', undefined, true, undefined, false, true);
    expect(verdicts(checks, 'FAIL')).toEqual(['ranking: configured title default: validate the draft']);
    expect(verdicts(checks, 'PASS')).toContain(
      'ranking: configured title default: rolled back and left exactly as found',
    );
  }),
);
it.live('blocks every ranking check without a usable query and changes nothing', () =>
  Effect.gen(function* missing() {
    const { checks, saves } = yield* exercise('none', []);
    expect(verdicts(checks, 'BLOCKED').toSorted()).toEqual(
      [
        'boost',
        'bury',
        'expiry',
        'ranking: facet counts',
        'ranking: configured title default',
        'sku',
        'unmatched',
      ].toSorted(),
    );
    expect(verdicts(checks, 'FAIL')).toEqual([]);
    expect(saves).toBe(0);
  }),
);
it.live('blocks the unmatched Pin without a Product outside the question', () =>
  Effect.gen(function* noOutsider() {
    const { checks } = yield* exercise('none', [DEMO_QUERY, skuQuery]);
    expect(verdicts(checks, 'BLOCKED')).toEqual(['unmatched']);
    expect(verdicts(checks, 'FAIL')).toEqual([]);
  }),
);
it.live('blocks the suggestion prefix while Product autocomplete is off', () =>
  Effect.gen(function* noAutocomplete() {
    const { checks } = yield* exercise('none', undefined, false);
    expect(verdicts(checks, 'BLOCKED')).toEqual(['expiry: suggestions follow the pinned listing']);
    expect(verdicts(checks, 'FAIL')).toEqual([]);
  }),
);

for (const leak of leaks) {
  it.live(`denied Product Pin: ${leak}`, () =>
    Effect.gen(function* security() {
      const { active, checks, saves } = yield* exercise('none', undefined, true, leak);
      const label = 'Guest ignores denied Product Pin';
      expect(active).toEqual([]);
      if (leak === 'missing') {
        expect(verdicts(checks, 'BLOCKED')).toEqual([label]);
        expect(saves).toBe(0);
        return;
      }
      expect(verdicts(checks, 'PASS')).toContain(`${label}: rolled back and left exactly as found`);
      expect(verdicts(checks, 'FAIL')).toEqual(leak === 'safe' ? [] : [changed(label)]);
      if (leak === 'safe') {
        expect(verdicts(checks, 'PASS')).toContain(changed(label));
      }
    }),
  );
}

const recoveryStep = 'ranking: no Tenant title default left by an earlier run';
/** An earlier run's leftover: none, a Tenant title default this proof saved, or one someone else saved. */
const recover = (left: 'none' | 'own' | 'foreign') =>
  Effect.gen(function* recovery() {
    const title = left !== 'none';
    let saves = 0;
    const revisionId = nextId();
    const activationId = nextId();
    const owner = {
      current: Effect.sync(() =>
        decodeView({
          activationId,
          businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
          draftVersion: 4,
          generation: 6,
          options: { ...discoveryDefaultsV1.options, defaultSort: title ? 'TITLE_ASC' : 'RELEVANCE' },
          provenance: title
            ? { defaultSort: { kind: 'TENANT', layerKey: optionsLayerKey({ kind: 'TENANT' }), revisionId } }
            : {},
          revisionId,
          scope: { languageTag: 'cs', storefrontAppId, tenantId },
        }),
      ),
      revision: (revisionNumber: number) =>
        Effect.sync(() => {
          const [item] = decodePage({
            items: [
              {
                kind: 'REVISION',
                revision: {
                  actionInvocationId: nextId(),
                  businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
                  editedSection: 'OPTIONS',
                  editedTarget: { kind: 'TENANT' },
                  fingerprint: 'tenant title',
                  principalId: left === 'own' ? proofPrincipal : nextId(),
                  recordedAt: '2026-12-17T10:00:00.000Z',
                  revisionId,
                  revisionNumber,
                },
              },
            ],
          }).items;
          return item?.kind === 'REVISION' ? Option.some(item.revision) : Option.none();
        }),
    };
    const inspected = {
      ...owner,
      saveOptions: () => {
        saves += 1;
        return Effect.die('unexpected save');
      },
    };
    yield* checkTenantTitle(inspected).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
    );
    return { checks: yield* (yield* ProofRecorder).checks, saves, title };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));
it.live('refuses a later operator title activation even under the shared proof principal', () =>
  Effect.gen(function* own() {
    const { checks, saves, title } = yield* recover('own');
    expect(verdicts(checks, 'FAIL')).toEqual([recoveryStep]);
    expect(saves).toBe(0);
    expect(title).toBe(true);
  }),
);
it.live('leaves a Tenant title default someone else saved and reports it', () =>
  Effect.gen(function* foreign() {
    const { checks, saves, title } = yield* recover('foreign');
    expect(verdicts(checks, 'FAIL')).toEqual([recoveryStep]);
    expect(saves).toBe(0);
    expect(title).toBe(true);
  }),
);
it.live('changes nothing without a leftover Tenant title default', () =>
  Effect.gen(function* clean() {
    const { checks, saves } = yield* recover('none');
    expect(verdicts(checks, 'PASS')).toEqual([recoveryStep]);
    expect(saves).toBe(0);
  }),
);

for (const interruption of ['timeout', 'nested'] as const) {
  it.live(`preserves the committed Tenant title after ${interruption} without further writes`, () =>
    Effect.gen(function* interrupted() {
      const { checks } = yield* exercise('none', undefined, true, undefined, false, false, interruption);
      const failures = verdicts(checks, 'FAIL');
      if (interruption === 'timeout') {
        expect(failures).toContain(recoveryStep);
      }
      expect(failures).toContain('ranking: configured title default: rolled back and left exactly as found');
      expect(failures).toContain(
        interruption === 'timeout'
          ? 'ranking: configured title default: activate the validated draft'
          : 'default title ignores boost: rolled back and left exactly as found',
      );
    }),
  );
}
