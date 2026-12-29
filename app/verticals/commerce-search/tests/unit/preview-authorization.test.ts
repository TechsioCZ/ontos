import {
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
  GatewayAssertionRedemptionUnavailableError,
} from '@app/core-runtime/auth/gateway-assertion-redemption';
import {
  GuestPreviewRequestSchema,
  StaffPreviewAuthorizeRequestSchema,
} from '@app/commerce-search-contracts/domain/preview';
import { NodeCrypto } from '@effect/platform-node';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Layer, Context, DateTime, Effect, Exit, Fiber, HashSet, Redacted, Ref, Schema } from 'effect';
import { Aead, CryptoError, SecureRandom } from 'effect/crypto';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import {
  PreviewKeys,
  issuePreviewAuthorization,
  verifyPreviewAuthorization,
} from '../../src/query/preview-authorization.ts';

const tenant = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const storefrontAppId = 'kitchen-shop';
const staffId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const clientId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const scope = (
  authMethod: 'session' | 'api_key',
  tenantId = tenant,
  revision = 'a',
  principalId = authMethod === 'session' ? staffId : clientId,
  legalEntityId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  correlationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
) =>
  trustVerifiedGatewayPrincipalContext(
    {
      authBindingId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      authContextRef: 'unit:preview',
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod,
      correlationId,
      legalEntityId,
      principalId,
      tenantId,
      trustedStorefrontId: storefrontAppId,
    },
    revision.repeat(64),
    undefined,
    authMethod === 'session'
      ? undefined
      : { appId: 'commerce-storefront-api', buildMarker: 'preview-test', principalId },
  );
const generate = (length = 256, extractable = false) =>
  Effect.promise(() =>
    globalThis.crypto.subtle.generateKey({ length, name: 'AES-GCM' }, extractable, ['encrypt', 'decrypt']),
  );
const singleUse = (usage: KeyUsage) =>
  Effect.promise(() => globalThis.crypto.subtle.generateKey({ length: 256, name: 'AES-GCM' }, false, [usage]));
const withAead = Effect.provideServiceEffect(
  Aead.Aead,
  Layer.build(NodeCrypto.layerAead).pipe(Effect.map(Context.get(Aead.Aead))),
);
const withRandom = Effect.provideServiceEffect(
  SecureRandom.SecureRandom,
  Layer.build(NodeCrypto.layerSecureRandom).pipe(Effect.map(Context.get(SecureRandom.SecureRandom))),
);
const query = 'private table query';
const fixture = Effect.fnUntraced(function* fixture() {
  yield* TestClock.setTime(1000);
  const request = yield* Schema.decodeUnknownEffect(StaffPreviewAuthorizeRequestSchema)({
    executionNonce: '12345678-1234-4567-8901-123456789abc',
    intent: { kind: 'full_search', languageTag: 'en', pageSize: 12, purpose: 'text', query },
    revisionId: '99999999-9999-4999-8999-999999999999',
    storefrontAppId,
  });
  const keys = new Map([['first', Redacted.make(yield* generate())]]);
  const ring = { activeKeyId: 'first', keys };
  const staff = scope('session');
  const guest = scope('api_key');
  // Issued for a staff member the gate does not allow to manage merchandising rules.
  const proof = yield* issuePreviewAuthorization(request, staff, false).pipe(
    Effect.provideService(PreviewKeys, { open: Effect.succeed(ring) }),
  );
  return { guest, proof, request, ring, staff };
});

describe('Search preview authorization', () => {
  it.effect('redeems a wire proof once and gives each issuance a distinct ledger identity', () =>
    Effect.gen(function* replay() {
      const { guest, proof, request, ring, staff } = yield* fixture();
      const wire = Schema.fromJsonString(GuestPreviewRequestSchema);
      const encoded = yield* Schema.encodeEffect(wire)({ proof, request });
      const decoded = yield* Schema.decodeEffect(wire)(encoded);
      const consumed = yield* Ref.make(HashSet.empty<string>());
      const ledger = GatewayAssertionRedemptionService.of({
        consume: ({ audience, expiresAtEpochSeconds, issuer, jti }) => {
          expect({ audience, expiresAtEpochSeconds, issuer }).toEqual({
            audience: 'commerce-search',
            expiresAtEpochSeconds: 31,
            issuer: 'commerce.search.guest-preview.v2',
          });
          expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(jti)).toBe(true);
          expect(jti).not.toBe(request.executionNonce);
          return Ref.modify(consumed, (ids) => [HashSet.has(ids, jti), HashSet.add(ids, jti)] as const).pipe(
            Effect.flatMap((replayed) =>
              replayed ? Effect.fail(new GatewayAssertionReplayError({ reason: 'duplicate' })) : Effect.void,
            ),
          );
        },
      });
      yield* Effect.gen(function* redeem() {
        const first = yield* verifyPreviewAuthorization(decoded.request, guest, decoded.proof);
        expect((yield* Effect.flip(verifyPreviewAuthorization(request, guest, proof))).code).toBe(
          'read_permission_denied',
        );
        // The receipt carries the gate's answer about the merchandising rules, sealed for exactly that issuance.
        const next = yield* issuePreviewAuthorization(request, staff, true);
        const second = yield* verifyPreviewAuthorization(request, guest, next);
        expect([first.namesMerchandisingRules, second.namesMerchandisingRules]).toEqual([false, true]);
        expect(HashSet.size(yield* Ref.get(consumed))).toBe(2);
      }).pipe(
        Effect.provideService(PreviewKeys, { open: Effect.succeed(ring) }),
        Effect.provideService(GatewayAssertionRedemptionService, ledger),
      );
    }).pipe(withAead, withRandom),
  );
  it.effect('seals each member of the staff-authorized audience, and a Guest receipt to no audience', () =>
    Effect.gen(function* audienceFields() {
      const { guest, proof, request, ring, staff } = yield* fixture();
      const decode = Schema.decodeUnknownEffect(StaffPreviewAuthorizeRequestSchema);
      const profile = '11111111-1111-4111-8111-111111111111';
      const company = '22222222-2222-4222-8222-222222222222';
      const shopper = yield* decode({
        ...request,
        audience: { channel: 'B2C', marketId: 'cz', retailProfileId: profile },
      });
      const buyer = yield* decode({
        ...request,
        audience: { channel: 'B2B', counterpartyId: company, marketId: 'cz' },
      });
      const consumed = yield* Ref.make(0);
      const ledger = GatewayAssertionRedemptionService.of({
        consume: () => Ref.update(consumed, (count) => count + 1),
      });
      yield* Effect.gen(function* sealed() {
        const shopperReceipt = yield* issuePreviewAuthorization(shopper, staff, false);
        const buyerReceipt = yield* issuePreviewAuthorization(buyer, staff, false);
        const refusals = [
          // Each member of the Retail audience: the profile, the Market, the Channel, and no audience at all.
          [{ ...shopper, audience: { ...shopper.audience, retailProfileId: company } }, shopperReceipt],
          [{ ...shopper, audience: { ...shopper.audience, marketId: 'sk' } }, shopperReceipt],
          [{ ...shopper, audience: { channel: 'B2B', counterpartyId: profile, marketId: 'cz' } }, shopperReceipt],
          [request, shopperReceipt],
          // Each member of the company audience.
          [{ ...buyer, audience: { ...buyer.audience, counterpartyId: profile } }, buyerReceipt],
          [{ ...buyer, audience: { ...buyer.audience, marketId: 'sk' } }, buyerReceipt],
          [{ ...buyer, audience: { channel: 'B2C', marketId: 'cz', retailProfileId: company } }, buyerReceipt],
          [request, buyerReceipt],
          // A Guest receipt never admits a signed-in audience.
          [shopper, proof],
          [buyer, proof],
        ] as const;
        for (const [asked, receipt] of refusals) {
          const target = yield* decode(asked);
          const failure = yield* Effect.flip(verifyPreviewAuthorization(target, guest, receipt));
          expect(failure).toMatchObject({ code: 'read_permission_denied' });
        }
        expect(yield* Ref.get(consumed)).toBe(0);
        // Positive control: each receipt admits exactly its own audience, once.
        yield* verifyPreviewAuthorization(shopper, guest, shopperReceipt);
        yield* verifyPreviewAuthorization(buyer, guest, buyerReceipt);
        expect(yield* Ref.get(consumed)).toBe(2);
      }).pipe(
        Effect.provideService(PreviewKeys, { open: Effect.succeed(ring) }),
        Effect.provideService(GatewayAssertionRedemptionService, ledger),
      );
    }).pipe(withAead, withRandom),
  );
  it.effect("admits the receipt under the relay's own correlation id, which authorizes nothing", () =>
    Effect.gen(function* ownCorrelation() {
      const { proof, request, ring } = yield* fixture();
      const relayed = scope(
        'api_key',
        tenant,
        'a',
        clientId,
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        '12121212-1212-4121-8121-121212121212',
      );
      const verified = yield* verifyPreviewAuthorization(request, relayed, proof).pipe(
        Effect.provideService(PreviewKeys, { open: Effect.succeed(ring) }),
        Effect.provideService(GatewayAssertionRedemptionService, { consume: () => Effect.void }),
      );
      expect(verified.namesMerchandisingRules).toBe(false);
    }).pipe(withAead, withRandom),
  );
  it.effect('hides ledger outages and refuses completion at the exclusive deadline', () =>
    Effect.gen(function* redemptionFailure() {
      const { guest, proof, request, ring } = yield* fixture();
      const attempt = verifyPreviewAuthorization(request, guest, proof).pipe(
        Effect.provideService(PreviewKeys, { open: Effect.succeed(ring) }),
        Effect.flip,
      );
      const outage = yield* attempt.pipe(
        Effect.provideService(GatewayAssertionRedemptionService, {
          consume: () => Effect.fail(new GatewayAssertionRedemptionUnavailableError({ reason: query })),
        }),
      );
      expect(outage.code).toBe('commerce_search_unavailable');
      expect(String(outage)).not.toContain(query);
      yield* TestClock.setTime(30_999);
      const late = yield* attempt.pipe(
        Effect.provideService(GatewayAssertionRedemptionService, { consume: () => TestClock.setTime(31_000) }),
      );
      expect(late.code).toBe('read_permission_denied');
    }).pipe(withAead, withRandom),
  );
  it.effect('keeps the query and staff identity private and expires exclusively across key rotation', () =>
    Effect.gen(function* rotation() {
      const { guest, proof, request, ring } = yield* fixture();
      const token = Redacted.value(proof);
      expect(token).not.toContain(query);
      expect(token).not.toContain(staffId);
      expect(JSON.stringify(proof)).not.toContain(token);
      const keys = new Map(ring.keys).set('next', Redacted.make(yield* generate()));
      const rotated = { activeKeyId: 'next', keys };
      yield* TestClock.setTime(30_999);
      const verified = yield* verifyPreviewAuthorization(request, guest, proof).pipe(
        Effect.provideService(PreviewKeys, { open: Effect.succeed(rotated) }),
        Effect.provideService(GatewayAssertionRedemptionService, { consume: () => Effect.void }),
      );
      expect(Object.keys(verified)).toEqual(['allowsReleaseAt', 'namesMerchandisingRules']);
      expect(Object.keys(verified.allowsReleaseAt)).toEqual([]);
      expect(verified.allowsReleaseAt(DateTime.makeUnsafe(30_999))).toBe(true);
      expect(verified.allowsReleaseAt(DateTime.makeUnsafe(31_000))).toBe(false);
      keys.delete('first');
      expect(
        yield* Effect.flip(
          verifyPreviewAuthorization(request, guest, proof).pipe(
            Effect.provideService(PreviewKeys, { open: Effect.succeed(rotated) }),
          ),
        ),
      ).toMatchObject({
        code: 'read_permission_denied',
      });
      yield* TestClock.setTime(31_000);
      expect(
        yield* Effect.flip(
          verifyPreviewAuthorization(request, guest, proof).pipe(
            Effect.provideService(PreviewKeys, { open: Effect.succeed(ring) }),
          ),
        ),
      ).toMatchObject({
        code: 'read_permission_denied',
      });
    }).pipe(
      withAead,
      withRandom,
      Effect.provideService(GatewayAssertionRedemptionService, { consume: () => Effect.die('unexpected redemption') }),
    ),
  );
  it.effect('fails with typed errors for wiped receipts, wiped keys and invalid key usages', () =>
    Effect.gen(function* invalidSecrets() {
      const { guest, proof, request, ring, staff } = yield* fixture();
      const wiped = Redacted.make(Redacted.value(proof));
      Redacted.wipeUnsafe(wiped);
      expect(
        yield* Effect.flip(
          verifyPreviewAuthorization(request, guest, wiped).pipe(
            Effect.provideService(PreviewKeys, { open: Effect.succeed(ring) }),
          ),
        ),
      ).toMatchObject({
        code: 'read_permission_denied',
      });
      const key = Redacted.make(yield* generate());
      Redacted.wipeUnsafe(key);
      yield* Effect.forEach(
        [
          key,
          Redacted.make(yield* generate(128)),
          Redacted.make(yield* generate(256, true)),
          Redacted.make(yield* singleUse('encrypt')),
          Redacted.make(yield* singleUse('decrypt')),
        ],
        (entry) =>
          Effect.gen(function* invalidKey() {
            const invalid = { ...ring, keys: new Map([['first', entry]]) };
            expect(
              yield* Effect.flip(
                issuePreviewAuthorization(request, staff, false).pipe(
                  Effect.provideService(PreviewKeys, { open: Effect.succeed(invalid) }),
                ),
              ),
            ).toMatchObject({
              code: 'commerce_search_unavailable',
            });
            expect(
              yield* Effect.flip(
                verifyPreviewAuthorization(request, guest, proof).pipe(
                  Effect.provideService(PreviewKeys, { open: Effect.succeed(invalid) }),
                ),
              ),
            ).toMatchObject({
              code: 'commerce_search_unavailable',
            });
          }),
        { concurrency: 1, discard: true },
      );
    }).pipe(
      withAead,
      withRandom,
      Effect.provideService(GatewayAssertionRedemptionService, { consume: () => Effect.die('unexpected redemption') }),
    ),
  );
  it.effect('distinguishes an unavailable crypto provider from failed authentication', () =>
    Effect.gen(function* providerFailure() {
      const { guest, proof, request, ring } = yield* fixture();
      const error = new CryptoError.CryptoError({
        method: 'decrypt',
        module: 'Aead',
        reason: new CryptoError.Unsupported({ description: 'unavailable' }),
      });
      const failure = yield* verifyPreviewAuthorization(request, guest, proof).pipe(
        Effect.provideService(PreviewKeys, { open: Effect.succeed(ring) }),
        Effect.updateService(Aead.Aead, (service) => ({ ...service, decrypt: () => Effect.fail(error) })),
        Effect.flip,
      );
      expect(failure.code).toBe('commerce_search_unavailable');
    }).pipe(
      withAead,
      withRandom,
      Effect.provideService(GatewayAssertionRedemptionService, { consume: () => Effect.die('unexpected redemption') }),
    ),
  );
  it.effect('types provider timeouts while preserving defects and interruption for the HTTP boundary', () =>
    Effect.gen(function* providerExit() {
      const { guest, proof, request, ring } = yield* fixture();
      const attempt = verifyPreviewAuthorization(request, guest, proof).pipe(
        Effect.provideService(PreviewKeys, { open: Effect.succeed(ring) }),
      );
      const defect = yield* attempt.pipe(
        Effect.updateService(Aead.Aead, (service) => ({ ...service, decrypt: () => Effect.die(query) })),
        Effect.exit,
      );
      expect(Exit.hasDies(defect)).toBe(true);
      const interrupted = yield* attempt.pipe(
        Effect.updateService(Aead.Aead, (service) => ({ ...service, decrypt: () => Effect.interrupt })),
        Effect.exit,
      );
      expect(Exit.hasInterrupts(interrupted)).toBe(true);
      const slow = yield* attempt.pipe(
        Effect.updateService(Aead.Aead, (service) => ({ ...service, decrypt: () => Effect.never })),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust('2 seconds');
      expect((yield* Fiber.join(slow)).code).toBe('commerce_search_unavailable');
    }).pipe(
      withAead,
      withRandom,
      Effect.provideService(GatewayAssertionRedemptionService, { consume: () => Effect.die('unexpected redemption') }),
    ),
  );
  it.effect('rejects tampering, foreign bindings and unverified or non-independent callers', () =>
    Effect.gen(function* rejection() {
      const { guest, proof, request, ring, staff } = yield* fixture();
      const { legalEntityId, ...withoutSeller } = staff;
      expect(legalEntityId).toBe(guest.legalEntityId);
      const unselected = trustVerifiedGatewayPrincipalContext(withoutSeller, 'a'.repeat(64));
      const changed = yield* Schema.decodeUnknownEffect(StaffPreviewAuthorizeRequestSchema)({
        ...request,
        intent: { ...request.intent, query: 'other' },
        revisionId: staffId,
        storefrontAppId: 'other',
      });
      const tampered = Redacted.make(
        Redacted.value(proof).replace(/\.[^.]+$/u, (body) => `.${body[1] === 'A' ? 'B' : 'A'}${body.slice(2)}`),
      );
      const noncanonical = Redacted.make(`${Redacted.value(proof)}\r\n`);
      yield* Effect.forEach(
        [
          verifyPreviewAuthorization(request, guest, noncanonical),
          verifyPreviewAuthorization(request, guest, Redacted.make(`${Redacted.value(proof)}=`)),
          verifyPreviewAuthorization(request, guest, Redacted.make('a'.repeat(1025))),
          Effect.asVoid(issuePreviewAuthorization(request, unselected, false)),
          Effect.asVoid(issuePreviewAuthorization(request, { ...staff }, false)),
          Effect.asVoid(issuePreviewAuthorization(request, guest, false)),
          verifyPreviewAuthorization(request, guest, tampered),
          verifyPreviewAuthorization({ ...request, executionNonce: clientId }, guest, proof),
          verifyPreviewAuthorization({ ...request, intent: changed.intent }, guest, proof),
          verifyPreviewAuthorization({ ...request, revisionId: changed.revisionId }, guest, proof),
          verifyPreviewAuthorization({ ...request, storefrontAppId: changed.storefrontAppId }, guest, proof),
          verifyPreviewAuthorization(request, scope('api_key', clientId), proof),
          verifyPreviewAuthorization(request, scope('api_key', tenant, 'a', clientId, staffId), proof),
          verifyPreviewAuthorization(request, scope('api_key', tenant, 'b'), proof),
          verifyPreviewAuthorization(request, scope('api_key', tenant, 'a', staffId), proof),
          verifyPreviewAuthorization(request, { ...guest }, proof),
          verifyPreviewAuthorization(request, staff, proof),
        ],
        (attempt) =>
          Effect.gen(function* invalidAttempt() {
            const failure = yield* Effect.flip<
              Effect.Success<typeof attempt>,
              Effect.Error<typeof attempt>,
              Effect.Services<typeof attempt>
            >(attempt).pipe(Effect.provideService(PreviewKeys, { open: Effect.succeed(ring) }));
            expect(failure).toMatchObject({ code: 'read_permission_denied' });
            expect(String(failure)).not.toContain(query);
            expect(String(failure)).not.toContain(Redacted.value(proof));
          }),
        { concurrency: 1, discard: true },
      );
      const missing = { ...ring, keys: new Map<string, Redacted.Redacted<CryptoKey>>() };
      expect(
        yield* Effect.flip(
          issuePreviewAuthorization(request, staff, false).pipe(
            Effect.provideService(PreviewKeys, { open: Effect.succeed(missing) }),
          ),
        ),
      ).toMatchObject({
        code: 'commerce_search_unavailable',
      });
      expect(
        yield* Effect.flip(
          verifyPreviewAuthorization(request, guest, proof).pipe(
            Effect.provideService(PreviewKeys, { open: Effect.succeed(missing) }),
          ),
        ),
      ).toMatchObject({
        code: 'commerce_search_unavailable',
      });
    }).pipe(
      withAead,
      withRandom,
      Effect.provideService(GatewayAssertionRedemptionService, { consume: () => Effect.die('unexpected redemption') }),
    ),
  );
});
