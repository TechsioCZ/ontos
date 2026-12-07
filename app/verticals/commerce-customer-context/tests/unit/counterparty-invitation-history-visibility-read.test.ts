import type { OwnerAuthorizationDecision, OwnerAuthorizationInput } from '@app/core-runtime';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { counterpartyInvitationHistoryVisibilityRead } from '../../src/api/counterparty-invitation-history-visibility.read.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/**
 * [#1405 AC-09, HR-42] The visibility Read through Core's REAL Read lifecycle with a scripted gate: the declaration the
 * gate decides, the owner facts the owner rule is handed, and that nothing but an admitted caller is ever answered. The
 * owner rule over the grant rows is `owner-authorization-overlay.test.ts`; the deployed API with real access decisions is
 * `scripts/integration/invitation-history-visibility.test.mts`.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const compositionRevision = 'a'.repeat(64);
const principal = {
  authBindingId: '55555555-5555-4555-8555-555555555555',
  authContextRef: 'better-auth-session:history-visibility',
  authMethod: 'session' as const,
  legalEntityId,
  principalId: '66666666-6666-4666-8666-666666666666',
  tenantId,
};
const scope = { ...principal, correlationId: 'history-visibility' };
const operationTime = DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-05T10:00:00.000Z'));
const DECLARATION = 'commerce.customer-context.counterparty-invitation-history-visibility.read';

const harnessWith = (
  access: 'allowed' | 'denied' | 'unavailable',
  owner: (input: OwnerAuthorizationInput) => OwnerAuthorizationDecision,
) =>
  makeReadTestHarness({
    access: { [DECLARATION]: access },
    compositionRevision,
    executeOwnerQuery: () => Effect.die('the visibility Read reads no owner rows'),
    onOwnerAuthorization: owner,
    operationTime,
    ownerRegistration: commerceCustomerContextRegistration,
    scope,
  });

const ask = (harness: Effect.Success<ReturnType<typeof harnessWith>>, input: Readonly<Record<string, string>>) =>
  harness.runtime.runRead({
    input,
    principal,
    registration: counterpartyInvitationHistoryVisibilityRead,
    transport: { correlationId: scope.correlationId },
  });

it.layer(NodeCrypto.layer)('the Counterparty history visibility Read (#1405 AC-09)', (suite) => {
  suite.effect('hands the owner rule exactly the Counterparty and Storefront asked about, and answers visible', () =>
    Effect.gen(function* admitted() {
      const owners: OwnerAuthorizationInput[] = [];
      const harness = yield* harnessWith('allowed', (input) => {
        owners.push(input);
        return 'allowed';
      });
      expect(yield* ask(harness, { counterpartyId: 'counterparty-1' })).toEqual({ visibility: 'VISIBLE' });
      expect(yield* ask(harness, { counterpartyId: 'counterparty-1', storefrontId: 'storefront-1' })).toEqual({
        visibility: 'VISIBLE',
      });
      expect(owners.map(({ ownerFacts }) => ownerFacts)).toEqual([
        { counterpartyId: 'counterparty-1' },
        { counterpartyId: 'counterparty-1', storefrontId: 'storefront-1' },
      ]);
      expect(
        owners.every(({ operationKey }) => operationKey.endsWith('counterparty-invitation-history-visibility')),
      ).toBe(true);
      expect(harness.snapshot().ownerQueries).toEqual([]);
    }),
  );

  suite.effect('a caller the owner rule refuses is denied before the handler, never answered not visible by it', () =>
    Effect.gen(function* ownerRefused() {
      const harness = yield* harnessWith('allowed', () => 'denied');
      const failure = yield* Effect.flip(ask(harness, { counterpartyId: 'counterparty-1' }));
      expect(Predicate.isTagged(failure, 'ReadPermissionDenied')).toBe(true);
      expect(harness.snapshot().stages).not.toContain('handler_executed');
    }),
  );

  for (const decision of ['denied', 'unavailable'] as const) {
    suite.effect(`the gate ${decision} for the declaration stops before the owner rule or the handler`, () =>
      Effect.gen(function* gateStops() {
        const owners: OwnerAuthorizationInput[] = [];
        const harness = yield* harnessWith(decision, (input) => {
          owners.push(input);
          return 'allowed';
        });
        const failure = yield* Effect.flip(ask(harness, { counterpartyId: 'counterparty-1' }));
        expect(
          Predicate.isTagged(failure, decision === 'denied' ? 'ReadPermissionDenied' : 'ReadPermissionUnavailable'),
        ).toBe(true);
        expect(owners).toEqual([]);
        expect(harness.snapshot().stages).not.toContain('handler_executed');
      }),
    );
  }

  suite.effect('a request that names a person, a Tenant or a company is refused before anyone decides', () =>
    Effect.gen(function* namesSomeone() {
      const owners: OwnerAuthorizationInput[] = [];
      const harness = yield* harnessWith('allowed', (input) => {
        owners.push(input);
        return 'allowed';
      });
      for (const extra of [{ principalId: principal.principalId }, { tenantId }, { legalEntityId }]) {
        const failure = yield* Effect.flip(ask(harness, { counterpartyId: 'counterparty-1', ...extra }));
        expect(Predicate.isTagged(failure, 'ReadInputValidationError')).toBe(true);
      }
      expect(owners).toEqual([]);
    }),
  );
});
