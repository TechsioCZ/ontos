import { claimHostedModuleCredentials } from '../../../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
import { whileProcessIsBusy } from '@app/core-runtime/testing/busy-process';
import { GatewaySearchCursorKeysLive } from '@app/shared-contracts/gateway-context-server';
import { CoreSearchStructuredCursorSchema, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { Layer, Context, DateTime, Effect, Option, Redacted, Result, Schema } from 'effect';
import { Base64Url } from 'effect/encoding';
import { TestClock } from 'effect/testing';
import { expect, it, rs } from 'effect-rstest';

import {
  CommerceSearchCapabilities,
  CommerceSearchCapabilitiesLive,
  commerceSearchRequestContext,
} from '../../src/capabilities/registry.ts';
import {
  CURSOR_KEY_DERIVATION_INFO,
  CursorKeyring,
  CursorKeyringUnavailable,
  makeCursorKeyring,
  moduleCursorKeyring,
} from '../../src/query/cursor-keyring.ts';
import {
  CursorBindingSchema,
  CursorSealInvalid,
  CursorSealUnavailable,
  MAX_DISCOVERY_CURSOR_AGE_MS,
  RestartRequired,
  authenticateDiscoveryCursor,
  openDiscoveryCursor,
  sealDiscoveryCursor,
} from '../../src/query/cursor.ts';
import type { CursorBindingInput } from '../../src/query/cursor.ts';

const query = 'synthetic-query-canary';
const filters = [{ facet: 'material', values: ['steel'] }];
const binding = {
  group: 'product',
  intent: { filters, query, sort: 'name' },
  laneId: 'lane-1',
  languageTag: 'cs',
  operation: 'listing',
  purpose: 'query',
  scope: {
    channel: 'B2C',
    customer: { kind: 'guest' },
    marketId: 'market-1',
    sellingLegalEntityId: 'af704958-7837-42d7-a351-229856345608',
    storefrontAppId: 'shop-1',
    tenantId: 'c0143aa8-44b3-4f4b-aedd-58258382f2ac',
  },
  stamps: {
    analyzer: 'analyzer-1',
    assortmentBasis: 'assortment-1',
    catalogBasis: 'catalog-1',
    configuration: 'configuration-1',
    guestBasis: 'guest-1',
    invalidationRevision: '0',
    lexicon: 'lexicon-1',
    projectionGeneration: 'generation-1',
  },
} satisfies CursorBindingInput;
const cursorInput = {
  activeRevision: '1',
  fingerprint: 'a'.repeat(64),
  invalidationRevision: '0',
  key: { rowId: '5eed0000-0000-4000-8000-0000000c0de0' },
  scopeId: '1',
  version: 2 as const,
};
const credential = Redacted.make('synthetic-unit-module-credential-0123456789');
const oldKey = { credential, id: 'key-1' };
const newKey = { credential: Redacted.make('synthetic-rotated-unit-module-credential-0123456789'), id: 'key-2' };
const withKeyring = Effect.provideServiceEffect(
  CursorKeyring,
  makeCursorKeyring({ activeKeyId: oldKey.id, credentials: [oldKey] }),
);
const rotated = makeCursorKeyring({ activeKeyId: newKey.id, credentials: [newKey] });
const retained = makeCursorKeyring({ activeKeyId: newKey.id, credentials: [oldKey, newKey] });
const seal = () => sealDiscoveryCursor({ binding, cursor: cursorInput });
const expectTagOnlyFailure = <A, E extends object, R>(
  effect: Effect.Effect<A, E, R>,
  isExpected: (failure: E) => boolean,
) =>
  Effect.gen(function* tagOnlyFailure() {
    const result = yield* Effect.result(effect);
    const failed = Result.isFailure(result);
    expect(failed).toBe(true);
    if (failed) {
      expect(isExpected(result.failure)).toBe(true);
      expect(Object.keys(result.failure).toSorted()).toEqual(['_tag']);
    }
  });
const expectRestart = (token: string, current: CursorBindingInput = binding) =>
  expectTagOnlyFailure(openDiscoveryCursor({ binding: current, token }), Schema.is(RestartRequired));

it.effect('round trips the Core keyset with canonical object ordering and a fresh random nonce', () =>
  Effect.gen(function* roundTrip() {
    const cursor = yield* Schema.decodeUnknownEffect(CoreSearchStructuredCursorSchema)(cursorInput);
    const [first, second] = yield* Effect.all([seal(), seal()], { concurrency: 2 });
    expect(first === second).toBe(false);
    expect(first.split('.')[2] === second.split('.')[2]).toBe(false);
    expect(first.length <= 1024).toBe(true);
    const reorderedFilters = filters.map(({ values, ...rest }) => ({ values, ...rest }));
    const { sort, ...remainingIntent } = binding.intent;
    const sameMeaning = {
      ...binding,
      intent: { sort, ...remainingIntent, filters: reorderedFilters },
    };
    expect(Object.keys(sameMeaning.intent).join(',') === Object.keys(binding.intent).join(',')).toBe(false);
    expect(reorderedFilters.map(Object.keys).join(',') === filters.map(Object.keys).join(',')).toBe(false);
    const opened = yield* openDiscoveryCursor({ binding: sameMeaning, token: first });
    expect(coreSearchStableJson(opened) === coreSearchStableJson(cursor)).toBe(true);
  }).pipe(withKeyring),
);

it.effect('requires the authenticated compiled plan and rechecks expiry after filter lookup', () =>
  Effect.gen(function* compiledPlan() {
    const requestDigest = 'b'.repeat(64);
    const token = yield* sealDiscoveryCursor({ binding, cursor: cursorInput, requestDigest });
    yield* expectRestart(token);
    const open = yield* authenticateDiscoveryCursor({ binding, token });
    yield* expectTagOnlyFailure(open(cursorInput.fingerprint), Schema.is(RestartRequired));
    expect(yield* open(requestDigest)).toEqual(cursorInput);
    yield* TestClock.adjust(MAX_DISCOVERY_CURSOR_AGE_MS);
    yield* expectTagOnlyFailure(open(requestDigest), Schema.is(RestartRequired));
  }).pipe(withKeyring),
);

it.effect('exposes only version, key id, nonce and ciphertext, never plaintext title, ref, query or hash', () =>
  Effect.gen(function* opaqueEnvelope() {
    const token = yield* seal();
    const parts = token.split('.');
    expect(parts.length).toBe(4);
    expect(parts.slice(0, 2)).toEqual(['v1', oldKey.id]);
    const encodedCiphertext = parts[3] ?? '';
    const bytes = yield* Effect.fromResult(Base64Url.decode(encodedCiphertext));
    const decoded = new TextDecoder().decode(bytes);
    const sensitive = [query, cursorInput.key.rowId, cursorInput.fingerprint];
    expect(sensitive.some((value) => token.includes(value) || decoded.includes(value))).toBe(false);
  }).pipe(withKeyring),
);

const changes: readonly CursorBindingInput[] = [
  { ...binding, intent: { ...binding.intent, query: 'other-query' } },
  { ...binding, intent: { ...binding.intent, filters: [{ facet: 'material', values: ['wood'] }] } },
  { ...binding, intent: { ...binding.intent, sort: 'relevance' } },
  { ...binding, scope: { ...binding.scope, tenantId: 'af704958-7837-42d7-a351-229856345608' } },
  { ...binding, scope: { ...binding.scope, sellingLegalEntityId: binding.scope.tenantId } },
  { ...binding, scope: { ...binding.scope, marketId: 'market-2' } },
  { ...binding, scope: { ...binding.scope, storefrontAppId: 'shop-2' } },
  { ...binding, scope: { ...binding.scope, channel: 'B2B' } },
  { ...binding, laneId: 'lane-2' },
  { ...binding, languageTag: 'en' },
  { ...binding, group: 'content' },
  { ...binding, operation: 'full' },
  { ...binding, purpose: 'browse' },
  ...Object.keys(binding.stamps).map((key) => ({ ...binding, stamps: { ...binding.stamps, [key]: 'changed' } })),
  { ...binding, stamps: { ...binding.stamps, model: 'model-1' } },
];

it.effect('requires a restart for every material request, scope, lane and owner/configuration stamp change', () =>
  Effect.gen(function* changedBindings() {
    const token = yield* seal();
    yield* Effect.forEach(changes, (changed) => expectRestart(token, changed), { concurrency: 1 });
  }).pipe(withKeyring),
);

const checkSubjectBinding = Effect.fn(function* checkSubjectBinding({
  changed,
  current,
}: {
  readonly changed: readonly CursorBindingInput['scope']['customer'][];
  readonly current: CursorBindingInput;
}) {
  const cursor = yield* Schema.decodeUnknownEffect(CoreSearchStructuredCursorSchema)(cursorInput);
  const token = yield* sealDiscoveryCursor({ binding: current, cursor: cursorInput });
  const opened = yield* openDiscoveryCursor({ binding: current, token });
  expect(coreSearchStableJson(opened) === coreSearchStableJson(cursor)).toBe(true);
  yield* Effect.forEach(
    changed,
    (customer) => {
      const changedBinding = { ...current, scope: { ...current.scope, customer } };
      return Schema.decodeUnknownEffect(CursorBindingSchema)(changedBinding).pipe(
        Effect.andThen(expectRestart(token, changedBinding)),
      );
    },
    { concurrency: 1 },
  );
});

it.effect('binds every retail and B2B subject reference independently on the same tenant', () =>
  Effect.gen(function* subjectBindings() {
    const { tenantId } = binding.scope;
    const resourceId = '40128309-b479-409a-bc82-877a29de2331';
    const otherId = '0b3534dc-5a76-43f3-b640-c31ee80b13ea';
    const principal = { principalId: resourceId, tenantId };
    const otherPrincipal = { ...principal, principalId: otherId };
    const retail = {
      kind: 'retail',
      principal,
      profileBindingRef: {
        moduleId: 'commerce.customer-context',
        resourceId,
        resourceType: 'commerce.customer-context.retail-portal-profile-binding',
        tenantId,
      },
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId,
      },
    } as const;
    const b2b = {
      counterpartyRef: {
        moduleId: 'party.registry',
        resourceId,
        resourceType: 'party.registry.counterparty',
        tenantId,
      },
      kind: 'b2b',
      principal,
    } as const;
    const retailBinding = { ...binding, scope: { ...binding.scope, customer: retail } };
    const b2bBinding = { ...binding, scope: { ...binding.scope, channel: 'B2B', customer: b2b } } as const;
    const cases = [
      {
        changed: [
          { ...retail, principal: otherPrincipal },
          { ...retail, profileBindingRef: { ...retail.profileBindingRef, resourceId: otherId } },
          { ...retail, profileRef: { ...retail.profileRef, resourceId: otherId } },
          binding.scope.customer,
        ],
        current: retailBinding,
      },
      {
        changed: [
          { ...b2b, principal: otherPrincipal },
          { ...b2b, counterpartyRef: { ...b2b.counterpartyRef, resourceId: otherId } },
        ],
        current: b2bBinding,
      },
    ];
    yield* Effect.forEach(cases, checkSubjectBinding, { concurrency: 1 });
  }).pipe(withKeyring),
);

it.effect('rejects tampering, malformed encoding, truncation, version/key substitution and a foreign valid token', () =>
  Effect.gen(function* tamper() {
    const token = yield* seal();
    const [version = '', id = '', nonce = '', ciphertext = ''] = token.split('.');
    const flipped = `${ciphertext.startsWith('A') ? 'B' : 'A'}${ciphertext.slice(1)}`;
    const tokens = [
      '',
      'not-a-token',
      token.slice(0, -8),
      `${version}.${id}.${nonce}.${flipped}`,
      `${version}.${id}.${'A'.repeat(16)}.${ciphertext}`,
      token.replace('v1.', 'v2.'),
      token.replace('.key-1.', '.key-2.'),
      `${token}=`,
      `${token}.${ciphertext}`,
    ];
    yield* Effect.forEach(tokens, (value) => expectRestart(value), { concurrency: 1 });
    const foreign = yield* sealDiscoveryCursor({ binding: changes[0] ?? binding, cursor: cursorInput });
    yield* expectRestart(foreign);
  }).pipe(withKeyring),
);

it.effect('expires exactly at the bounded lifetime and rejects a cursor issued in the future', () =>
  Effect.gen(function* expiry() {
    const token = yield* seal();
    yield* TestClock.adjust(MAX_DISCOVERY_CURSOR_AGE_MS - 1);
    yield* openDiscoveryCursor({ binding, token });
    yield* TestClock.adjust(1);
    yield* expectRestart(token);
    const future = yield* seal();
    yield* TestClock.setTime(0);
    yield* expectRestart(future);
  }).pipe(withKeyring),
);

it.effect('caps expiry at the owner horizon and refuses to seal an already expired safe basis', () =>
  Effect.gen(function* ownerHorizon() {
    const now = yield* DateTime.now;
    const validUntil = DateTime.add(now, { milliseconds: 1000 });
    const token = yield* sealDiscoveryCursor({ binding, cursor: cursorInput, validUntil });
    yield* TestClock.adjust(1000);
    yield* expectRestart(token);
    yield* expectTagOnlyFailure(
      sealDiscoveryCursor({ binding, cursor: cursorInput, validUntil }),
      Schema.is(CursorSealUnavailable),
    );
  }).pipe(withKeyring),
);

it.effect('binds continuation to the hosted Search credential through late delivery and rotation', () =>
  Effect.gen(function* hostedRotation() {
    const hostServices = yield* Layer.build(Layer.merge(CommerceSearchCapabilitiesLive, GatewaySearchCursorKeysLive));
    const host = yield* claimHostedModuleCredentials(['commerce-search']);
    const handOver = (value: string) =>
      host.accept({ credentials: { 'commerce-search': Redacted.make(value) }, schemaVersion: 1 });
    const snapshot = Effect.fnUntraced(function* snapshot(installed: boolean) {
      const context = yield* commerceSearchRequestContext.pipe(Effect.provideContext(hostServices));
      const states = yield* Context.get(context, CommerceSearchCapabilities).read;
      expect(states['cursor.keyring'].kind).toBe(installed ? 'installed' : 'not_installed');
      const keys = Context.getOption(context, CursorKeyring);
      expect(Option.isSome(keys)).toBe(installed);
      return keys;
    });
    const installed = snapshot(true).pipe(Effect.flatMap((keys) => Effect.fromOption(keys)));
    yield* snapshot(false);
    yield* handOver('synthetic-host-first-key');
    const [first, concurrent] = yield* Effect.all([installed, installed], { concurrency: 2 });
    expect(first).toBe(concurrent);
    expect(Redacted.value(first.active.binding).extractable).toBe(false);
    expect(Redacted.value(first.active.encryption).extractable).toBe(false);
    const token = yield* seal().pipe(Effect.provideService(CursorKeyring, first));
    const second = yield* installed;
    expect(second).toBe(first);
    const opened = yield* openDiscoveryCursor({ binding, token }).pipe(Effect.provideService(CursorKeyring, second));
    expect(opened).toEqual(cursorInput);
    yield* handOver('synthetic-host-rotated-key');
    const replacement = yield* installed;
    expect(replacement).not.toBe(first);
    yield* expectRestart(token).pipe(Effect.provideService(CursorKeyring, replacement));
    const next = yield* seal().pipe(Effect.provideService(CursorKeyring, replacement));
    yield* expectRestart(next).pipe(Effect.provideService(CursorKeyring, first));
    yield* openDiscoveryCursor({ binding, token: next }).pipe(Effect.provideService(CursorKeyring, yield* installed));
    yield* handOver('');
    yield* snapshot(false);
    yield* handOver('synthetic-host-rotated-key');
    const renewed = yield* installed;
    expect(renewed).not.toBe(replacement);
    return renewed;
  }).pipe(
    Effect.flatMap((previous) =>
      Effect.gen(function* restartedHost() {
        const separate = yield* moduleCursorKeyring.pipe(
          Effect.provideContext(yield* Layer.build(GatewaySearchCursorKeysLive)),
        );
        expect(yield* Effect.fromOption(separate)).not.toBe(previous);
      }),
    ),
  ),
);

it.effect('requires a restart on rotation even when the previous credential is configured', () =>
  Effect.gen(function* rotation() {
    const token = yield* seal();
    yield* expectRestart(token).pipe(Effect.provideServiceEffect(CursorKeyring, rotated));
    yield* expectRestart(token).pipe(Effect.provideServiceEffect(CursorKeyring, retained));
    const next = yield* seal().pipe(Effect.provideServiceEffect(CursorKeyring, retained));
    expect(next.startsWith('v1.key-2.')).toBe(true);
    yield* expectRestart(next);
    yield* openDiscoveryCursor({ binding, token: next }).pipe(Effect.provideServiceEffect(CursorKeyring, retained));
    const replaced = makeCursorKeyring({ activeKeyId: oldKey.id, credentials: [{ ...newKey, id: oldKey.id }] });
    yield* expectRestart(token).pipe(Effect.provideServiceEffect(CursorKeyring, replaced));
    const alias = makeCursorKeyring({ activeKeyId: 'alias', credentials: [{ ...oldKey, id: 'alias' }] });
    yield* expectRestart(token.replace('.key-1.', '.alias.')).pipe(Effect.provideServiceEffect(CursorKeyring, alias));
  }).pipe(withKeyring),
);

it.effect('keeps derived keys non-extractable and never installs a missing, empty or ambiguous credential', () =>
  Effect.gen(function* keySafety() {
    expect(CURSOR_KEY_DERIVATION_INFO).toBe('commerce.search.cursor.v1');
    const { active } = yield* CursorKeyring;
    expect(Redacted.value(active.encryption).algorithm.name).toBe('AES-GCM');
    expect(Redacted.value(active.encryption).extractable).toBe(false);
    expect(Redacted.value(active.binding).extractable).toBe(false);
    const invalid = [
      { activeKeyId: oldKey.id, credentials: [] },
      { activeKeyId: 'missing', credentials: [oldKey] },
      { activeKeyId: oldKey.id, credentials: [oldKey, oldKey] },
      { activeKeyId: oldKey.id, credentials: [{ ...oldKey, credential: Redacted.make('') }] },
      { activeKeyId: 'bad.id', credentials: [{ ...oldKey, id: 'bad.id' }] },
    ];
    yield* Effect.forEach(
      invalid,
      (configuration) =>
        Effect.gen(function* invalidConfiguration() {
          const build: Effect.Effect<void, CursorKeyringUnavailable> = Effect.asVoid(makeCursorKeyring(configuration));
          yield* expectTagOnlyFailure(build, Schema.is(CursorKeyringUnavailable));
        }),
      { concurrency: 1 },
    );
  }).pipe(withKeyring),
);

it.effect('strictly decodes bindings and Core cursors without leaking submitted values in errors', () =>
  Effect.gen(function* strictBoundaries() {
    const upper = { ...binding, scope: { ...binding.scope, tenantId: binding.scope.tenantId.toUpperCase() } };
    const nul = { ...binding, stamps: { ...binding.stamps, catalogBasis: 'bad\u0000basis' } };
    const surrogate = { ...binding, laneId: 'bad\uD800lane' };
    yield* Effect.forEach(
      [upper, nul, surrogate],
      (changed) =>
        expectTagOnlyFailure(
          sealDiscoveryCursor({ binding: changed, cursor: cursorInput }),
          Schema.is(CursorSealInvalid),
        ),
      { concurrency: 1 },
    );
    const extra = { ...binding, unexpected: 'sensitive-input' };
    const decoded = yield* Schema.decodeUnknownEffect(CursorBindingSchema, { onExcessProperty: 'error' })(extra).pipe(
      Effect.result,
    );
    expect(Result.isFailure(decoded)).toBe(true);
    const badCursor = { ...cursorInput, key: { rowId: 'bad\u0000ref' } };
    yield* expectTagOnlyFailure(sealDiscoveryCursor({ binding, cursor: badCursor }), Schema.is(CursorSealInvalid));
  }).pipe(withKeyring),
);

it.effect('rejects oversized envelopes on seal and open', () =>
  Effect.gen(function* envelopeLimit() {
    const cursor = { ...cursorInput, activeRevision: '1'.repeat(1000) };
    yield* Schema.decodeUnknownEffect(CoreSearchStructuredCursorSchema)(cursor);
    yield* expectTagOnlyFailure(sealDiscoveryCursor({ binding, cursor }), Schema.is(CursorSealUnavailable));
    const token = yield* seal();
    const oversized = token.padEnd(1025, 'A');
    expect(oversized.length).toBe(1025);
    yield* Effect.acquireUseRelease(
      Effect.sync(() => ({
        decrypt: rs.spyOn(globalThis.crypto.subtle, 'decrypt'),
        sign: rs.spyOn(globalThis.crypto.subtle, 'sign'),
      })),
      ({ decrypt, sign }) =>
        Effect.gen(function* verifyOpenLimit() {
          yield* openDiscoveryCursor({ binding, token });
          expect(sign.mock.calls.length).toBe(1);
          expect(decrypt.mock.calls.length).toBe(1);
          yield* expectRestart(oversized);
          expect(sign.mock.calls.length).toBe(1);
          expect(decrypt.mock.calls.length).toBe(1);
        }),
      ({ decrypt, sign }) =>
        Effect.sync(() => {
          decrypt.mockRestore();
          sign.mockRestore();
        }),
    );
  }).pipe(withKeyring),
);

it.effect('returns a tag-only seal failure when WebCrypto cannot encrypt with the supplied key', () =>
  Effect.gen(function* encryptionFailure() {
    const { active } = yield* CursorKeyring;
    // An actual non-extractable HMAC key can sign the binding but cannot encrypt the payload.
    const operation = seal().pipe(
      Effect.provideService(CursorKeyring, { active: { ...active, encryption: active.binding } }),
    );
    yield* expectTagOnlyFailure(operation, Schema.is(CursorSealUnavailable));
  }).pipe(withKeyring),
);

const busy = (kind: 'decrypt' | 'deriveBits' | 'encrypt', count = 1) =>
  whileProcessIsBusy({ count, kinds: [kind], millis: 2500 });

it.live(
  'seals, opens and refuses a cursor as always when the process is busy for longer than two seconds meanwhile',
  () =>
    Effect.gen(function* busyProcess() {
      const keyring = yield* makeCursorKeyring({ activeKeyId: oldKey.id, credentials: [oldKey] }).pipe(
        busy('deriveBits'),
      );
      yield* Effect.gen(function* sealAndOpen() {
        const token = yield* seal().pipe(busy('encrypt'));
        const foreign = { ...binding, laneId: 'lane-2' };
        const [opened] = yield* Effect.all([openDiscoveryCursor({ binding, token }), expectRestart(token, foreign)], {
          concurrency: 2,
        }).pipe(busy('decrypt', 2));
        expect(opened).toEqual(cursorInput);
      }).pipe(Effect.provideService(CursorKeyring, keyring));
    }),
  { timeout: 30_000 },
);
