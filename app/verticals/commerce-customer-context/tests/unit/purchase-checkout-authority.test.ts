import { purchasingContextAt } from '../support/storefront-purchasing-context.fixture.ts';

import { Effect, Option, Schema } from 'effect';

import { describe, expect, it } from 'effect-rstest';
import { PurchasePurposeContextEvidenceSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  PurchasePurposeContextEvidence,
  PurchasePurposeContextIssued,
  PurchasePurposeContextOutcome,
  PurchasePurposeContextRequest,
  PurchasePurposeOperation,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';

import { guestEvidenceRefOf, guestSessionRefOf } from '../../shared/domain/guest-session.ts';
import type { GuestSessionRecord } from '../../src/persistence/guest-session-persistence.ts';
import {
  PurchasePurposeOwnerUnavailable,
  purchasePurposeContextAuthority,
} from '../../src/services/purchase-purpose-context.service.ts';
import type {
  PurchasePurposeMarketEligibility,
  PurchasePurposeRights,
  PurchasePurposeRightsAnswer,
} from '../../src/services/purchase-purpose-context.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * The Checkout authority a `READ` purchase-purpose context states (E33 #2111–#2115): read freshly from the owner facts
 * at every verification, for the exact profile or Counterparty, and never sealed.
 */

const NOW = 1_800_000_000_000;
const TENANT = '20000000-0000-4000-8000-000000000001';
const SELLER = '30000000-0000-4000-8000-000000000001';
const STOREFRONT = '40000000-0000-4000-8000-000000000001';
const MARKET = '50000000-0000-4000-8000-000000000001';
const BUYER = '60000000-0000-4000-8000-000000000001';
const SESSION_ID = '70000000-0000-4000-8000-000000000001';
const DIGEST = 'a'.repeat(64);

const setup = purchasingContextAt(NOW, 7);

const RETAIL_READ = 'retail.cart.read';
const RETAIL_PREPARE = 'retail.cart.prepare';
const RETAIL_SUBMIT = 'retail.purchase.submit';
const COUNTERPARTY_READ = 'counterparty.cart.read';
const COUNTERPARTY_PREPARE = 'counterparty.purchase.prepare';
const COUNTERPARTY_SUBMIT = 'counterparty.purchase.submit';

/** Owner facts read afresh at every call; `unavailable` names the permissions whose read fails. */
const makeRights = () => {
  const asked: string[] = [];
  const facts = {
    asked,
    counterparty: new Map<string, PurchasePurposeRightsAnswer>(),
    guestSession: Option.some<GuestSessionRecord>({
      expiresAt: NOW + 3_600_000,
      issuedAt: NOW - 1000,
      revision: 3,
      revoked: false,
    }),
    retail: new Map<string, PurchasePurposeRightsAnswer>(),
    unavailable: new Set<string>(),
  };
  const answer = (key: string, permission: string) => {
    facts.asked.push(permission);
    return facts.unavailable.has(permission)
      ? Effect.fail(new PurchasePurposeOwnerUnavailable({ reason: 'OWNER_UNAVAILABLE' }))
      : Effect.succeed(
          (permission.startsWith('retail.') ? facts.retail : facts.counterparty).get(key) ??
            ('PERMISSION_NOT_HELD' as const),
        );
  };
  const rights: PurchasePurposeRights = {
    counterparty: ({ counterpartyId, permission, principalId }) =>
      answer(`${principalId}|${counterpartyId}|${permission}`, permission),
    guestSession: () => Effect.succeed(facts.guestSession),
    retail: ({ permission, principalId, profileId }) => answer(`${principalId}|${profileId}|${permission}`, permission),
  };
  const grantRetail = (profileId: string, ...permissions: string[]) => {
    for (const permission of permissions) {
      facts.retail.set(`${BUYER}|${profileId}|${permission}`, 'ALLOWED');
    }
  };
  const grantCounterparty = (counterpartyId: string, ...permissions: string[]) => {
    for (const permission of permissions) {
      facts.counterparty.set(`${BUYER}|${counterpartyId}|${permission}`, 'ALLOWED');
    }
  };
  return { facts, grantCounterparty, grantRetail, rights };
};

const eligible: PurchasePurposeMarketEligibility = { verify: () => Effect.succeed('ELIGIBLE') };
const authorityOf = (rights: PurchasePurposeRights) =>
  purchasePurposeContextAuthority(
    { market: eligible, rights },
    {
      legalEntityId: SELLER,
      principalId: BUYER,
      relayedShopCustomer: false,
      storefrontId: STOREFRONT,
      tenantId: TENANT,
    },
  );

const baseScope = { marketId: MARKET, sellingLegalEntityId: SELLER, storefrontId: STOREFRONT, tenantId: TENANT };
const retailRequest = (
  operation: PurchasePurposeOperation = 'READ',
  profileResourceId = 'profile-1',
): PurchasePurposeContextRequest => ({
  candidateDigest: DIGEST,
  operation,
  purpose: 'PURCHASE',
  scope: {
    ...baseScope,
    channelId: 'B2C',
    holder: { kind: 'PRINCIPAL', principalId: BUYER, purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId } },
  },
});
const counterpartyRequest = (
  counterpartyResourceId: string,
  operation: PurchasePurposeOperation = 'READ',
): PurchasePurposeContextRequest => ({
  candidateDigest: DIGEST,
  operation,
  purpose: 'PURCHASE',
  scope: {
    ...baseScope,
    channelId: 'B2B',
    holder: {
      kind: 'PRINCIPAL',
      principalId: BUYER,
      purchasingSubject: { counterpartyResourceId, kind: 'COUNTERPARTY' },
    },
  },
});
const guestRequest = (operation: PurchasePurposeOperation = 'READ'): PurchasePurposeContextRequest => ({
  candidateDigest: DIGEST,
  operation,
  purpose: 'PURCHASE',
  scope: {
    ...baseScope,
    channelId: 'B2C',
    holder: {
      continuity: { guestEvidenceRef: guestEvidenceRefOf(SESSION_ID), guestSessionRef: guestSessionRefOf(SESSION_ID) },
      kind: 'GUEST',
    },
  },
});

const evidenceOf = (
  outcome: PurchasePurposeContextIssued | PurchasePurposeContextOutcome,
): PurchasePurposeContextEvidence | undefined => ('evidence' in outcome ? outcome.evidence : undefined);
const refOf = (outcome: PurchasePurposeContextIssued): string => ('contextRef' in outcome ? outcome.contextRef : '');
const code = (outcome: { readonly _tag: string }) =>
  'reason' in outcome ? `${outcome._tag}:${String(outcome.reason)}` : outcome._tag;

describe('Checkout authority of a READ purchase-purpose context (E33 #2111–#2115)', () => {
  it.effect('states READ, PREPARE or SUBMIT for a Retail Customer from read, prepare and submit together', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* retailLevels() {
          const { facts, grantRetail, rights } = makeRights();
          const authority = authorityOf(rights);
          grantRetail('profile-1', RETAIL_READ);
          expect(evidenceOf(yield* authority.issue(retailRequest()))?.checkoutAuthority).toBe('READ');
          // A submit grant without prepare gives no more than read.
          grantRetail('profile-1', RETAIL_SUBMIT);
          expect(evidenceOf(yield* authority.issue(retailRequest()))?.checkoutAuthority).toBe('READ');
          grantRetail('profile-1', RETAIL_PREPARE);
          const issued = yield* authority.issue(retailRequest());
          expect(evidenceOf(issued)?.checkoutAuthority).toBe('SUBMIT');
          expect(evidenceOf(issued)?.subjectAuthority).toStrictEqual({
            kind: 'PROFILE',
            permission: RETAIL_READ,
            principalId: BUYER,
            subjectResourceId: 'profile-1',
          });
          facts.retail.delete(`${BUYER}|profile-1|${RETAIL_SUBMIT}`);
          expect(evidenceOf(yield* authority.issue(retailRequest()))?.checkoutAuthority).toBe('PREPARE');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('lowers the authority of an issued context at the next verification when a grant is revoked', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* revocation() {
          const { facts, grantRetail, rights } = makeRights();
          const authority = authorityOf(rights);
          grantRetail('profile-1', RETAIL_READ, RETAIL_PREPARE, RETAIL_SUBMIT);
          const contextRef = refOf(yield* authority.issue(retailRequest()));
          expect(contextRef).not.toBe('');
          const verify = () => authority.verify({ contextRef, request: retailRequest() });
          expect(evidenceOf(yield* verify())?.checkoutAuthority).toBe('SUBMIT');

          // Only submit revoked: read and prepare stay usable, submit does not (#2113 F6).
          facts.retail.delete(`${BUYER}|profile-1|${RETAIL_SUBMIT}`);
          expect(evidenceOf(yield* verify())?.checkoutAuthority).toBe('PREPARE');
          facts.retail.delete(`${BUYER}|profile-1|${RETAIL_PREPARE}`);
          expect(evidenceOf(yield* verify())?.checkoutAuthority).toBe('READ');
          facts.retail.delete(`${BUYER}|profile-1|${RETAIL_READ}`);
          expect(code(yield* verify())).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED:PERMISSION_NOT_HELD');

          // The whole Binding revoked: no Checkout authority, never a fallback to a Guest.
          grantRetail('profile-1', RETAIL_READ, RETAIL_PREPARE, RETAIL_SUBMIT);
          facts.retail.set(`${BUYER}|profile-1|${RETAIL_SUBMIT}`, 'PROFILE_NOT_CURRENT');
          expect(code(yield* verify())).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED:PROFILE_NOT_CURRENT');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('reads the rights of the exact profile: a grant of another profile is never borrowed', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* exactProfile() {
          const { grantRetail, rights } = makeRights();
          const authority = authorityOf(rights);
          grantRetail('profile-1', RETAIL_READ);
          grantRetail('profile-2', RETAIL_READ, RETAIL_PREPARE, RETAIL_SUBMIT);
          expect(evidenceOf(yield* authority.issue(retailRequest('READ', 'profile-1')))?.checkoutAuthority).toBe(
            'READ',
          );
          expect(evidenceOf(yield* authority.issue(retailRequest('READ', 'profile-2')))?.checkoutAuthority).toBe(
            'SUBMIT',
          );
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('submits for company A only where submit is held; company B, prepare only, stays PREPARE (#2114)', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* counterparty() {
          const { facts, grantCounterparty, rights } = makeRights();
          const authority = authorityOf(rights);
          grantCounterparty('company-a', COUNTERPARTY_READ, COUNTERPARTY_PREPARE, COUNTERPARTY_SUBMIT);
          grantCounterparty('company-b', COUNTERPARTY_READ, COUNTERPARTY_PREPARE);
          const companyA = yield* authority.issue(counterpartyRequest('company-a'));
          expect(evidenceOf(companyA)?.checkoutAuthority).toBe('SUBMIT');
          expect(evidenceOf(yield* authority.issue(counterpartyRequest('company-b')))?.checkoutAuthority).toBe(
            'PREPARE',
          );

          // The last usable submit grant for A revoked: the issued context of A no longer submits.
          facts.counterparty.delete(`${BUYER}|company-a|${COUNTERPARTY_SUBMIT}`);
          const reverified = yield* authority.verify({
            contextRef: refOf(companyA),
            request: counterpartyRequest('company-a'),
          });
          expect(evidenceOf(reverified)?.checkoutAuthority).toBe('PREPARE');
          // The Retail submit code means nothing for a Counterparty.
          grantCounterparty('company-b', RETAIL_SUBMIT);
          expect(evidenceOf(yield* authority.issue(counterpartyRequest('company-b')))?.checkoutAuthority).toBe(
            'PREPARE',
          );
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('lets a Guest with verified continuity submit, and ends with its continuity', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* guest() {
          const { facts, rights } = makeRights();
          const authority = authorityOf(rights);
          const issued = yield* authority.issue(guestRequest());
          expect(evidenceOf(issued)?.checkoutAuthority).toBe('SUBMIT');
          expect(facts.asked).toStrictEqual([]);
          facts.guestSession = Option.none();
          expect(code(yield* authority.verify({ contextRef: refOf(issued), request: guestRequest() }))).toBe(
            'PURCHASE_CONTEXT_NOT_AUTHORIZED:GUEST_CONTINUITY_NOT_CURRENT',
          );
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('leaves a PREPARE context as it was: no Checkout authority and no extra owner read', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* prepareUnchanged() {
          const { facts, grantCounterparty, grantRetail, rights } = makeRights();
          const authority = authorityOf(rights);
          grantRetail('profile-1', RETAIL_READ, RETAIL_PREPARE, RETAIL_SUBMIT);
          grantCounterparty('company-a', COUNTERPARTY_READ, COUNTERPARTY_PREPARE, COUNTERPARTY_SUBMIT);
          const retail = evidenceOf(yield* authority.issue(retailRequest('PREPARE')));
          expect(retail).toBeDefined();
          expect(retail !== undefined && 'checkoutAuthority' in retail).toBe(false);
          expect(facts.asked).toStrictEqual([RETAIL_PREPARE]);
          const company = evidenceOf(yield* authority.issue(counterpartyRequest('company-a', 'PREPARE')));
          expect(company !== undefined && 'checkoutAuthority' in company).toBe(false);
          const guest = evidenceOf(yield* authority.issue(guestRequest('PREPARE')));
          expect(guest !== undefined && 'checkoutAuthority' in guest).toBe(false);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('answers an owner that cannot state prepare or submit as unavailable, never as a lower authority', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* outage() {
          const { facts, grantRetail, rights } = makeRights();
          const authority = authorityOf(rights);
          grantRetail('profile-1', RETAIL_READ, RETAIL_PREPARE, RETAIL_SUBMIT);
          for (const failing of [RETAIL_PREPARE, RETAIL_SUBMIT]) {
            facts.unavailable.clear();
            facts.unavailable.add(failing);
            const outcome = yield* authority.issue(retailRequest());
            expect(code(outcome)).toBe('PURCHASE_CONTEXT_UNAVAILABLE:OWNER_UNAVAILABLE');
            expect('retryable' in outcome && outcome.retryable).toBe(true);
          }
          facts.unavailable.clear();
          expect(evidenceOf(yield* authority.issue(retailRequest()))?.checkoutAuthority).toBe('SUBMIT');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );
});

describe('PurchasePurposeContextEvidenceSchema checkoutAuthority', () => {
  const evidence = {
    candidateDigest: DIGEST,
    contextRef: `ccc:purchase:${'x'.repeat(40)}`,
    contextRevision: 'purchase-purpose.v1',
    currentness: {
      evaluatedAt: '2027-01-15T08:00:00.000Z',
      validFrom: '2027-01-15T08:00:00.000Z',
      validTo: '2027-01-15T08:05:00.000Z',
    },
    operation: 'READ',
    purpose: 'PURCHASE',
    scope: retailRequest().scope,
    subjectAuthority: { kind: 'PROFILE', permission: RETAIL_READ, principalId: BUYER, subjectResourceId: 'profile-1' },
  };
  const decode = Schema.decodeUnknownOption(PurchasePurposeContextEvidenceSchema);

  it('still decodes evidence issued without it and decodes each stated authority', () => {
    expect(Option.isSome(decode(evidence))).toBe(true);
    for (const checkoutAuthority of ['SUBMIT', 'PREPARE', 'READ']) {
      expect(Option.map(decode({ ...evidence, checkoutAuthority }), (decoded) => decoded.checkoutAuthority)).toEqual(
        Option.some(checkoutAuthority),
      );
    }
  });

  it('refuses any other authority', () => {
    expect(Option.isNone(decode({ ...evidence, checkoutAuthority: 'APPROVE' }))).toBe(true);
    expect(Option.isNone(decode({ ...evidence, checkoutAuthority: null }))).toBe(true);
  });
});
