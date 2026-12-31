import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { DateTime, Effect, Exit } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  assortmentRetailProfileCurrentRead,
  currentRetailProfile,
  readAssortmentRetailProfileCurrent,
} from '../../src/api/assortment-retail-profile-current.read.ts';
import type {
  MarketSubjectRestrictionProfileObservation,
  MarketSubjectRestrictionsCurrentServices,
} from '../../src/api/market-subject-restrictions-current.read.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const sellingLegalEntityId = '00000000-0000-4000-8000-000000000002';
const profileId = '00000000-0000-4000-8000-000000000003';
const input = { profileId, sellingLegalEntityId, tenantId };
const scope = {
  authBindingId: '00000000-0000-4000-8000-000000000006',
  authContextRef: 'better-auth-session:assortment-staff',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session',
  correlationId: 'test',
  legalEntityId: sellingLegalEntityId,
  principalId: '00000000-0000-4000-8000-000000000004',
  tenantId,
} as const;
const observation = {
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  },
  revision: 3,
  sellerRef: {
    moduleId: 'core.identity',
    resourceId: sellingLegalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
  state: 'ACTIVE',
} as const;
const neverRead = { readRestrictionProfile: () => Effect.die('unexpected profile lookup') };
const available = (profile: MarketSubjectRestrictionProfileObservation): MarketSubjectRestrictionsCurrentServices => ({
  readRestrictionProfile: (request) => {
    expect(request).toStrictEqual({ subject: { kind: 'RETAIL_PROFILE', profileRef: observation.profileRef } });
    return Effect.succeed({ observation: profile, outcome: 'PROFILE_AVAILABLE' });
  },
});

const delegatedScope = (appId: string, namespace: string) =>
  trustVerifiedGatewayPrincipalContext({ ...scope, authenticationNamespaceId: namespace }, 'a'.repeat(64), undefined, {
    appId,
    buildMarker: 'test',
    principalId: '00000000-0000-4000-8000-000000000005',
  });

describe('Assortment Retail DENY owner proof', () => {
  it('requires both the Assortment caller and the staff member’s company permission', () => {
    expect(assortmentRetailProfileCurrentRead.descriptor).toMatchObject({
      accessActor: { callers: ['assortment'], subject: 'rights' },
      accessDeclaration: { key: 'commerce.customer-context.assortment-retail-profile-current.read' },
      evidencePolicy: { captureMode: 'metadata_only' },
      legalEntityScope: 'required',
    });
  });
  it.effect('restricts the delegated read to Assortment calling for a staff session', () =>
    Effect.gen(function* delegated() {
      const answer = yield* readAssortmentRetailProfileCurrent(input, {
        scope: delegatedScope('assortment', STAFF_AUTHENTICATION_NAMESPACE_ID),
        services: available(observation),
      });
      expect(answer).toMatchObject({
        evidence: { resultCount: 1 },
        result: { ...input, revision: 3, status: 'CURRENT' },
      });
      for (const other of [
        delegatedScope('commerce-search', STAFF_AUTHENTICATION_NAMESPACE_ID),
        delegatedScope('assortment', 'customer-portal'),
      ]) {
        const refusal = yield* Effect.flip(
          readAssortmentRetailProfileCurrent(input, { scope: other, services: neverRead }),
        );
        expect(refusal.code).toBe('read_permission_denied');
      }
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('rejects direct staff without a verified Assortment delegation before lookup', () =>
    Effect.gen(function* direct() {
      const exit = yield* Effect.exit(readAssortmentRetailProfileCurrent(input, { scope, services: neverRead }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain('read_permission_denied');
    }),
  );
  it.effect('never looks outside the verified tenant and seller', () =>
    Effect.gen(function* mismatch() {
      for (const other of [{ tenantId: profileId }, { legalEntityId: profileId }]) {
        expect(yield* currentRetailProfile(input, { ...scope, ...other }, neverRead)).toStrictEqual({
          status: 'NOT_CURRENT',
        });
      }
    }),
  );
  it.effect('returns only the exact active profile identity, revision and observation time', () =>
    Effect.gen(function* active() {
      const result = yield* currentRetailProfile(input, scope, available(observation));
      if (result.status !== 'CURRENT') {
        throw new Error('expected current profile');
      }
      expect(DateTime.isUtc(result.observedAt)).toBe(true);
      expect(result).toStrictEqual({ ...input, observedAt: result.observedAt, revision: 3, status: 'CURRENT' });
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('discloses no details for absent, inactive, invalid or mismatched profiles', () =>
    Effect.gen(function* denied() {
      const changes: Partial<MarketSubjectRestrictionProfileObservation>[] = [
        { state: 'SUSPENDED' },
        { state: 'ARCHIVED' },
        { revision: 0 },
        { revision: 1.5 },
        { counterpartyResourceId: profileId },
        { profileRef: { ...observation.profileRef, resourceId: tenantId } },
        { profileRef: { ...observation.profileRef, tenantId: profileId } },
        { sellerRef: { ...observation.sellerRef, tenantId: profileId } },
        { sellerRef: { ...observation.sellerRef, resourceId: profileId } },
      ];
      for (const change of changes) {
        expect(yield* currentRetailProfile(input, scope, available({ ...observation, ...change }))).toStrictEqual({
          status: 'NOT_CURRENT',
        });
      }
      expect(
        yield* currentRetailProfile(input, scope, {
          readRestrictionProfile: () => Effect.succeed({ outcome: 'PROFILE_UNVERIFIABLE', reason: 'reconciliation' }),
        }),
      ).toStrictEqual({ status: 'NOT_CURRENT' });
    }),
  );
});
