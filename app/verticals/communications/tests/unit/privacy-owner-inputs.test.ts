import type { OperationalScope } from '@app/core-runtime';
import { CONTENT_DIGEST_KEY_VARIABLE, PROVIDER_SENDERS_VARIABLE } from '@app/messaging-adapter/configuration';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { measureOf } from './support/privacy-owner-fixtures.ts';
import { failClosedPrivacyOwnerInputs, privacyOwnerInputSourceFrom } from '../../src/services/privacy-owner-inputs.ts';
import { assessCategoryConfiguration, communicationsOwnDataInventory } from '../../shared/privacy-owner/inventory.ts';

/**
 * [audit T3-21, T3-24; R-D11; #1410 D.4 "Privacy inputs are supplied, never invented"] Both owner Reads obtain the Privacy inputs
 * through ONE source. Until an owner supplies them it is the explicit fail-closed form.
 */
const scope: OperationalScope = {
  authContextRef: 'job:communications-privacy-inputs-tests:run:1',
  authMethod: 'system',
  correlationId: 'communications-privacy-inputs-tests',
  principalId: '00000000-0000-4000-8000-0000000000b1',
  tenantId: '00000000-0000-4000-8000-0000000000a1',
};

/** FICTIONAL deployment variables given in memory; nothing is read from the process or a file. */
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const deployed = (tenantId: string) => ({
  [CONTENT_DIGEST_KEY_VARIABLE]: encodeJson({ key: 'fictional-digest-key-of-at-least-32-bytes', ref: 'digest-1' }),
  [PROVIDER_SENDERS_VARIABLE]: encodeJson([
    {
      accountRef: 'account-x',
      apiKey: 're_fictional_x',
      configurationRef: 'sender-x-1',
      environment: 'production',
      from: 'no-reply@x.example.test',
      tenantId,
    },
  ]),
});

describe('The Privacy inputs of the owner Reads come from one source that fails closed until an owner supplies them', () => {
  it.effect('supplies no Privacy reference, no eligibility, no backup evaluation and no transport key', () =>
    Effect.gen(function* nothingSupplied() {
      const { coverage } = yield* privacyOwnerInputSourceFrom({})(scope);
      expect(coverage.supplied).toEqual({});
      expect(coverage.eligibility).toEqual({});
      expect(coverage.backup).toEqual({ kind: 'UNAVAILABLE' });
      expect(coverage.externalRelationships).toBeUndefined();
      expect(coverage.currentTransportProviderKey).toBeUndefined();
    }),
  );

  it.effect("names the configured sender of the Tenant as the current transport, and no other Tenant's (#1671)", () =>
    Effect.gen(function* currentTransport() {
      const own = yield* privacyOwnerInputSourceFrom(deployed(scope.tenantId))(scope);
      expect(own.coverage.currentTransportProviderKey).toBe('resend:account-x:production');
      const foreign = yield* privacyOwnerInputSourceFrom(deployed('00000000-0000-4000-8000-0000000000a2'))(scope);
      expect(foreign.coverage.currentTransportProviderKey).toBeUndefined();
      const broken = yield* privacyOwnerInputSourceFrom({ [PROVIDER_SENDERS_VARIABLE]: 'not-json' })(scope);
      expect(broken.coverage.currentTransportProviderKey).toBeUndefined();
    }),
  );

  it.effect('leaves every persisted category a CONFIGURATION_GAP, so no retention period is ever assumed', () =>
    Effect.gen(function* gaps() {
      const { coverage } = yield* privacyOwnerInputSourceFrom({})(scope);
      const states = communicationsOwnDataInventory.map(
        (category) => assessCategoryConfiguration(category, coverage.supplied[category.id]).state,
      );
      expect(states.filter((state) => state !== 'NOT_APPLICABLE').every((state) => state === 'CONFIGURATION_GAP')).toBe(
        true,
      );
    }),
  );

  it.effect(
    'assesses no blocker and supplies no enforcement signal: a hold is never assumed absent, nothing is assumed enforced',
    () =>
      Effect.gen(function* failClosedFacts() {
        const { execution } = failClosedPrivacyOwnerInputs;
        expect(Option.isNone(yield* execution.blockers(measureOf()))).toBe(true);
        expect(Option.isNone(yield* execution.enforcement(measureOf()))).toBe(true);
      }),
  );
});
