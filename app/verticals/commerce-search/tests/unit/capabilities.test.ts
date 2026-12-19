import { GatewaySearchCursorKeysLive } from '@app/shared-contracts/gateway-context-server';
import { CS_LEXICON_DATA_VERSIONS } from '@app/core-runtime/search/lexical/morphology/live';
import { describe, expect, it } from 'effect-rstest';
import { ConfigProvider, Context, Effect, Option, Result, Schema } from 'effect';

import {
  CommerceSearchCapabilities,
  CommerceSearchCapabilitiesLive,
  capabilitiesRevisionOf,
  catalogSearchSourceAttestation,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilitiesRevision,
  commerceSearchCapabilityStates,
  commerceSearchRequestContext,
  withGuestPreview,
} from '../../src/capabilities/registry.ts';
import {
  CapabilityKeySchema,
  CapabilityStateSchema,
  CommerceSearchCapabilityStatesSchema,
  commerceSearchCapabilityKeys,
} from '../../shared/configuration/capabilities.ts';
import type { CommerceSearchCapabilityStates } from '../../shared/configuration/capabilities.ts';
import { validateCapabilityRequirements } from '../../src/capabilities/validation.ts';
import type { CapabilityRequirement } from '../../src/capabilities/validation.ts';
import { CursorKeyring } from '../../src/query/cursor-keyring.ts';

const strict = { onExcessProperty: 'error' } as const;
const seedLexicon = { coverage: 'seed', version: '2026-11-20.0a1b2c3d' } as const;
/** `names.capabilityKeys` of the plan, written out here so a rename in the registry is caught. */
const canonicalKeys = [
  'catalog.search-source',
  'catalog.category-public',
  'content.publication',
  'pricing.listing-price',
  'availability.listing-availability',
  'customer.retail-discovery',
  'customer.b2b-discovery',
  'semantic.text-embedding',
  'semantic.rerank',
  'visual.image-embedding',
  'morphology.cs',
  'preview.guest-test-scope',
  'cursor.keyring',
  'representation.text',
];
const withAdapters: CommerceSearchCapabilityStates = {
  ...commerceSearchCapabilityStates,
  'catalog.search-source': { adapterRevision: 'catalog-search-source.v1', kind: 'installed' },
  'content.publication': { kind: 'not_installed' },
  'morphology.cs': { adapterRevision: 'cs-inflection-lexicon.v1', data: seedLexicon, kind: 'installed' },
  'pricing.listing-price': { kind: 'not_installed' },
};

const contentGroup: CapabilityRequirement = {
  capability: 'content.publication',
  path: ['fullSearch', 'groups', 'content', 'enabled'],
};
const priceSort: CapabilityRequirement = {
  capability: 'pricing.listing-price',
  path: ['listing', 'sorts', 'PRICE_ASC'],
};
const productSource: CapabilityRequirement = {
  capability: 'catalog.search-source',
  path: ['fullSearch', 'groups', 'products', 'enabled'],
};
const czechMorphology: CapabilityRequirement = {
  capability: 'morphology.cs',
  path: ['languages', 'cs', 'morphology'],
};

const withMorphology = (adapterRevision: string, version: string): CommerceSearchCapabilityStates => ({
  ...withAdapters,
  'morphology.cs': { adapterRevision, data: { coverage: 'seed', version }, kind: 'installed' },
});
const withRerank = (adapterRevision: string): CommerceSearchCapabilityStates => ({
  ...withAdapters,
  'semantic.rerank': { adapterRevision, kind: 'installed' },
});

describe('capability registry', () => {
  it('knows exactly the canonical keys', () => {
    const decodeKey = Schema.decodeUnknownResult(CapabilityKeySchema);
    expect(canonicalKeys).toHaveLength(14);
    expect([...commerceSearchCapabilityKeys]).toEqual(canonicalKeys);
    expect(Object.keys(commerceSearchCapabilityStates).toSorted()).toEqual(canonicalKeys.toSorted());
    expect(canonicalKeys.every((key) => Result.isSuccess(decodeKey(key)))).toBe(true);
    expect(Result.isFailure(decodeKey('catalog.search'))).toBe(true);
  });

  it('accepts only an installed adapter with a revision or not_installed', () => {
    const decodeState = Schema.decodeUnknownResult(CapabilityStateSchema, strict);
    expect(Result.isSuccess(decodeState({ kind: 'not_installed' }))).toBe(true);
    expect(Result.isSuccess(decodeState(withAdapters['morphology.cs']))).toBe(true);
    expect(Result.isFailure(decodeState({ kind: 'installed' }))).toBe(true);
    expect(Result.isFailure(decodeState({ adapterRevision: 'x', kind: 'not_installed' }))).toBe(true);
    expect(Result.isFailure(decodeState({ kind: 'forced_off' }))).toBe(true);
  });

  it('requires the data version and coverage of an installed morphology.cs, not of other keys', () => {
    const decodeStates = Schema.decodeUnknownResult(CommerceSearchCapabilityStatesSchema, strict);
    const withoutData = { adapterRevision: 'v1', kind: 'installed' };
    expect(Result.isSuccess(decodeStates(withAdapters))).toBe(true);
    expect(Result.isSuccess(decodeStates({ ...withAdapters, 'semantic.rerank': withoutData }))).toBe(true);
    expect(Result.isSuccess(decodeStates({ ...withAdapters, 'morphology.cs': { kind: 'not_installed' } }))).toBe(true);
    expect(Result.isFailure(decodeStates({ ...withAdapters, 'morphology.cs': withoutData }))).toBe(true);
    expect(
      Result.isFailure(
        decodeStates({ ...withAdapters, 'morphology.cs': { ...withoutData, data: { coverage: 'seed' } } }),
      ),
    ).toBe(true);
  });

  it.effect('serves the static registry and its revision', () =>
    Effect.gen(function* servesStaticRegistry() {
      const capabilities = yield* CommerceSearchCapabilities;
      expect(yield* capabilities.read).toEqual(commerceSearchCapabilityStates);
      expect(capabilities.revision).toBe(commerceSearchCapabilitiesRevision);
    }).pipe(Effect.provide(CommerceSearchCapabilitiesLive)),
  );

  it.effect('the live host attests Catalog search source evidence for every storefront scope it describes', () =>
    Effect.gen(function* attestsCatalogScopes() {
      const capabilities = yield* CommerceSearchCapabilities;
      const states = yield* capabilities.read;
      expect(validateCapabilityRequirements(states, [productSource])).toEqual({ outcome: 'READY' });
      const scope = { storefrontAppId: 'any-storefront', tenantId: 'any-tenant' };
      for (const languageTag of ['cs', 'en-GB']) {
        const evidence = Option.getOrUndefined(capabilities.scopeEvidence({ ...scope, languageTag }));
        expect(evidence?.catalog).toEqual(catalogSearchSourceAttestation);
      }
      expect(catalogSearchSourceAttestation.grants).toContainEqual({ key: { kind: 'PRODUCT_TITLE' }, use: 'MATCH' });
      expect(Option.isNone(capabilities.scopeEvidence({ ...scope, languageTag: 'de' }))).toBe(true);
    }).pipe(Effect.provide(CommerceSearchCapabilitiesLive)),
  );

  it.effect('the live morphology.cs reports the data version and full coverage of the shipped lexicon', () =>
    Effect.gen(function* reportsMorphologyData() {
      const capabilities = yield* CommerceSearchCapabilities;
      const states = yield* capabilities.read;
      const shipped = CS_LEXICON_DATA_VERSIONS.at(-1);
      expect(shipped?.dataVersion).toMatch(/^\d{4}-\d{2}-\d{2}\.[0-9a-f]{8}$/u);
      expect(states['morphology.cs']).toEqual({
        adapterRevision: 'core.cs-inflection-lexicon.format-1',
        data: { coverage: 'full', version: shipped?.dataVersion },
        kind: 'installed',
      });
      expect(validateCapabilityRequirements(states, [czechMorphology])).toEqual({ outcome: 'READY' });
      expect(capabilities.revision).toContain(`:${shipped?.dataVersion}4:full`);
    }).pipe(Effect.provide(CommerceSearchCapabilitiesLive)),
  );

  it.effect('scope evidence names the Czech analyzer only for a shipped data version that loads', () =>
    Effect.gen(function* namesShippedMorphologyScopeEvidence() {
      const scope = { languageTag: 'cs', storefrontAppId: 'any-storefront', tenantId: 'any-tenant' };
      const shippedEvidence = yield* Effect.gen(function* liveScopeEvidence() {
        const capabilities = yield* CommerceSearchCapabilities;
        return Option.getOrUndefined(capabilities.scopeEvidence(scope));
      }).pipe(Effect.provide(CommerceSearchCapabilitiesLive));
      expect(shippedEvidence?.analyzer.id).toBe('core.cs-conservative');
      expect(shippedEvidence?.morphologyIdentity?.dictionaryVersion).toBe(CS_LEXICON_DATA_VERSIONS.at(-1)?.dataVersion);

      const foldOnlyEvidence = yield* Effect.gen(function* seedScopeEvidence() {
        const capabilities = yield* CommerceSearchCapabilities;
        return Option.getOrUndefined(capabilities.scopeEvidence(scope));
      }).pipe(Effect.provide(commerceSearchCapabilitiesLayer(withAdapters)));
      expect(foldOnlyEvidence?.analyzer).toEqual({ id: 'core.fold-only', version: 'v1' });
      expect(foldOnlyEvidence?.profileAnalyzer).toEqual({ kind: 'none' });
      expect(foldOnlyEvidence?.morphologyIdentity).toBeUndefined();
    }),
  );

  it.effect('an adapter flips its key in the same layer and the revision follows', () =>
    Effect.gen(function* servesFlippedRegistry() {
      const capabilities = yield* CommerceSearchCapabilities;
      expect(yield* capabilities.read).toEqual(withAdapters);
      expect(capabilities.revision).toContain(
        'morphology.cs=9:installed24:cs-inflection-lexicon.v119:2026-11-20.0a1b2c3d4:seed;',
      );
      expect(capabilities.revision).not.toBe(commerceSearchCapabilitiesRevision);
    }).pipe(Effect.provide(commerceSearchCapabilitiesLayer(withAdapters))),
  );

  it.effect(
    'the live host reports signed-in Retail and business-buyer discovery installed, named by their owner reads',
    () =>
      Effect.gen(function* reportsCustomerDiscovery() {
        const states = yield* (yield* CommerceSearchCapabilities).read;
        expect(states['customer.retail-discovery']).toEqual({
          adapterRevision: 'commerce.customer-context.api.signed-in-storefront-discovery-context.v1',
          kind: 'installed',
        });
        expect(states['customer.b2b-discovery']).toEqual({
          adapterRevision: 'commerce.customer-context.api.b2b-discovery-slice-basis.v1',
          kind: 'installed',
        });
      }).pipe(Effect.provide(CommerceSearchCapabilitiesLive)),
  );

  it.effect('reports a distinct registry revision on a keyed HTTP host without changing worker capabilities', () =>
    Effect.gen(function* previewIdentity() {
      const worker = yield* CommerceSearchCapabilities;
      const http = yield* withGuestPreview;
      const states = yield* http.read;
      expect(states['preview.guest-test-scope'].kind).toBe('installed');
      expect((yield* worker.read)['preview.guest-test-scope'].kind).toBe('not_installed');
      expect(capabilitiesRevisionOf(states)).toBe(http.revision);
      expect(http.revision).not.toBe(worker.revision);
      expect(http.scopeEvidence).toBe(worker.scopeEvidence);
    }).pipe(Effect.provide(CommerceSearchCapabilitiesLive)),
  );

  it('changes the revision when the lexicon data changes', () => {
    const fullLexicon: CommerceSearchCapabilityStates = {
      ...withAdapters,
      'morphology.cs': {
        adapterRevision: 'cs-inflection-lexicon.v1',
        data: { coverage: 'full', version: '2027-01-15.9f8e7d6c' },
        kind: 'installed',
      },
    };
    expect(capabilitiesRevisionOf(fullLexicon)).not.toBe(capabilitiesRevisionOf(withAdapters));
    expect(capabilitiesRevisionOf({ ...withAdapters })).toBe(capabilitiesRevisionOf(withAdapters));
  });

  it('gives different revisions to states whose joined fields would read the same', () => {
    expect(capabilitiesRevisionOf(withMorphology('a:b', 'c'))).not.toBe(
      capabilitiesRevisionOf(withMorphology('a', 'b:c')),
    );
    expect(capabilitiesRevisionOf(withMorphology('a:b', 'seed'))).not.toBe(
      capabilitiesRevisionOf(withMorphology('a', 'b:seed')),
    );
    expect(capabilitiesRevisionOf(withRerank('a;visual.image-embedding=x'))).not.toBe(
      capabilitiesRevisionOf(withRerank('a')),
    );
  });
});

describe('capability requirements', () => {
  it('blocks a requirement on a not_installed capability with its code and path', () => {
    expect(validateCapabilityRequirements(withAdapters, [contentGroup])).toEqual({
      outcome: 'BLOCKED',
      problems: [
        {
          capability: 'content.publication',
          code: 'CAPABILITY_NOT_INSTALLED',
          path: ['fullSearch', 'groups', 'content', 'enabled'],
        },
      ],
    });
  });

  it('reports every blocked requirement in order and none for installed capabilities', () => {
    const outcome = validateCapabilityRequirements(withAdapters, [
      productSource,
      priceSort,
      czechMorphology,
      contentGroup,
    ]);
    expect(outcome).toEqual({
      outcome: 'BLOCKED',
      problems: [
        { capability: priceSort.capability, code: 'CAPABILITY_NOT_INSTALLED', path: priceSort.path },
        { capability: contentGroup.capability, code: 'CAPABILITY_NOT_INSTALLED', path: contentGroup.path },
      ],
    });
  });

  it('is READY when every required capability is installed and when nothing is required', () => {
    expect(validateCapabilityRequirements(withAdapters, [productSource, czechMorphology])).toEqual({
      outcome: 'READY',
    });
    expect(validateCapabilityRequirements(withAdapters, [])).toEqual({ outcome: 'READY' });
  });

  it('rewrites and clamps nothing: it returns problems only and leaves its inputs as given', () => {
    const requirements = [contentGroup, priceSort];
    const before = structuredClone({ requirements, states: withAdapters });
    const outcome = validateCapabilityRequirements(withAdapters, requirements);
    expect(Object.keys(outcome).toSorted()).toEqual(['outcome', 'problems']);
    expect({ requirements, states: withAdapters }).toEqual(before);
  });
});

const withCredential = (credential?: string) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown(credential === undefined ? {} : { ONTOS_GATEWAY_MODULE_API_KEY: credential }),
  );

const installation = (credential?: string) =>
  Effect.gen(function* readInstallation() {
    const context = yield* commerceSearchRequestContext;
    const keyring = Context.getOption(context, CursorKeyring);
    const registry = Context.get(context, CommerceSearchCapabilities);
    const states = yield* registry.read;
    expect(registry.revision).toBe(capabilitiesRevisionOf(states));
    return { keyring: Option.isSome(keyring), state: states['cursor.keyring'].kind };
  }).pipe(
    Effect.provide([CommerceSearchCapabilitiesLive, GatewaySearchCursorKeysLive]),
    Effect.provide(withCredential(credential)),
  );

describe('module cursor keyring', () => {
  it.effect('installs the keyring of the provisioned module credential and reports it installed', () =>
    Effect.gen(function* credentialed() {
      expect(yield* installation('synthetic-commerce-search-module-credential-0123456789')).toEqual({
        keyring: true,
        state: 'installed',
      });
    }),
  );

  it.effect('a host without a credential has no keyring and reports it not installed', () =>
    Effect.gen(function* uncredentialed() {
      expect(yield* installation()).toEqual({ keyring: false, state: 'not_installed' });
    }),
  );

  it.effect('an empty credential is no credential and never yields a generated key', () =>
    Effect.gen(function* emptyCredential() {
      expect(yield* installation('')).toEqual({ keyring: false, state: 'not_installed' });
    }),
  );
});
