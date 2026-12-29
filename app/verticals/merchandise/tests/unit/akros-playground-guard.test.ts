import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { makeTestBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { merchandiseRegistration } from '../../vertical.registration.ts';
import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { NodeCrypto } from '@effect/platform-node';
import { Layer, ConfigProvider, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  AKROS_LEGAL_ENTITY_ID,
  AKROS_PLAYGROUND_LEGAL_ENTITY_ID,
  akrosCutAvailability,
} from '../../shared/actions/command-guard.ts';
import { recordsRead } from '../../src/api/records.read.ts';

it.effect('scopes profile cutting and whole-bar confirmation to the opted-in DEV company', () =>
  Effect.gen(function* checkCutAvailability() {
    const company = '11111111-1111-4111-8111-111111111111';
    const otherCompany = '22222222-2222-4222-8222-222222222222';
    const availability = (id: string, flag: string, environment = 'stage') =>
      akrosCutAvailability(id).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            ONTOS_AKROS_CUT_TO_LENGTH: flag,
            ONTOS_AKROS_CUT_TO_LENGTH_LEGAL_ENTITY_ID: company,
            ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: environment,
          }),
        ),
      );

    expect(yield* availability(company, 'true')).toMatchObject({
      canConfirmWholeBars: true,
      cutToLengthEnabled: true,
    });
    expect(yield* availability(otherCompany, 'true')).toMatchObject({
      canConfirmWholeBars: false,
      cutToLengthEnabled: false,
    });
    expect(yield* availability(company, 'false')).toMatchObject({
      canConfirmWholeBars: false,
      cutToLengthEnabled: false,
    });
    expect(yield* availability(AKROS_PLAYGROUND_LEGAL_ENTITY_ID, 'false')).toMatchObject({
      canConfirmWholeBars: true,
      cutToLengthEnabled: false,
    });
    expect(yield* availability(AKROS_LEGAL_ENTITY_ID, 'true', 'development')).toMatchObject({
      canConfirmWholeBars: true,
      cutToLengthEnabled: true,
    });
  }),
);

it.layer(NodeCrypto.layer)('New AKROS storefront governed read boundary', (suite) => {
  // The deployed AKROS storefront key and the playground's: neither reads a guest's receipt (a card payment is opened
  // through StartStorefrontPayment instead).
  for (const legalEntityId of [AKROS_LEGAL_ENTITY_ID, AKROS_PLAYGROUND_LEGAL_ENTITY_ID]) {
    suite.effect(`rejects staff and order reads before accessing owner data (${legalEntityId})`, () =>
      Effect.gen(function* newTenantReadGuard() {
        const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
          authBindingId: '11111111-1111-4111-8111-111111111111',
          authContextRef: 'better-auth-api-key:playground-test',
          authMethod: 'api_key',
          legalEntityId,
          principalId: '22222222-2222-4222-8222-222222222222',
          tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
        });
        const gate = makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } });
        const harness = yield* makeReadTestHarness({
          access: 'allowed',
          accessDecision: gate.bound,
          executeOwnerQuery: () => Effect.die('A storefront denial must not access owner data'),
          operationTime: new Date('2026-11-02T10:00:00.000Z'),
          ownerAuthorizationDecision: 'allowed',
          ownerRegistration: merchandiseRegistration,
          permissionDecision: 'allowed',
          scope: { ...principal, correlationId: 'playground-read-guard' },
        });
        const readServices = yield* Layer.build(harness.layer).pipe(
          Effect.provideService(AccessDecisionGate, gate.accessDecision),
        );
        for (const view of [{ storefront: false }, { orderClientRequestId: 'another-order', storefront: true }]) {
          const failure = yield* harness.runtime
            .runRead({
              input: { view },
              principal,
              registration: recordsRead,
              transport: { correlationId: 'playground-read-guard' },
            })
            .pipe(Effect.provideContext(readServices), Effect.flip);
          expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
        }
        expect(harness.snapshot().ownerQueries).toEqual([]);
      }),
    );
  }
});
