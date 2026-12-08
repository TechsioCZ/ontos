import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { resendWebhookConfigurationIn, resendWebhookRoutesIn } from '../../src/webhook-routes.ts';
import { capturedLogs, json, TENANT_A, TENANT_B } from '../support/provider-variables.ts';

/**
 * [#1651, #1652] The callback routes the deployment lists, read once for the inbound side and the sender cross-check. All
 * values are FICTIONAL.
 */

const secretOf = (name: string) => {
  const key = Buffer.from(`fictional-${name}`).toString('base64');
  return `whsec_${key}`;
};

const routeOf = (tenantId: string, accountRef: string, secrets: readonly string[]) => ({
  accountRef,
  environment: 'production',
  routeKey: `route-${accountRef}`,
  signingSecrets: secrets,
  tenantId,
});

const routeKeysOf = (variable: ReturnType<typeof json>) =>
  resendWebhookRoutesIn(variable).pipe(Effect.map((routes) => routes.map(({ routeKey }) => routeKey)));

// [#1651 GOLD F7] the provider's rotation keeps one previous secret valid for a limited overlap, never an open-ended list
describe('a route lists at most the current and the previous signing secret (#1651)', () => {
  it.effect.each([
    [1, ['route-account-a', 'route-account-b']],
    [2, ['route-account-a', 'route-account-b']],
    [3, ['route-account-b']],
  ] as const)('%i secrets', ([count, keys]) =>
    Effect.gen(function* capped() {
      const secrets = Array.from({ length: count }, (_, index) => secretOf(`a-${index}`));
      const logs = capturedLogs();
      const variable = json([routeOf(TENANT_A, 'account-a', secrets), routeOf(TENANT_B, 'account-b', [secretOf('b')])]);
      expect(yield* logs.capture(routeKeysOf(variable))).toStrictEqual(keys);
      expect(logs.text().includes('PROVIDER_WEBHOOK_UNUSABLE')).toBe(count > 2);
      expect(logs.text()).not.toContain('whsec_');
    }),
  );
});

// AD-9: a malformed entry stops only the Tenant it names
describe('an unusable entry names the Tenant it stops (AD-9)', () => {
  it.effect('the Tenant of an unusable entry, in lower case, and no other', () =>
    Effect.gen(function* named() {
      const broken = { ...routeOf(TENANT_A.toUpperCase(), 'account-c', [secretOf('c')]), unknown: true };
      const { refusedTenants, routes } = yield* resendWebhookConfigurationIn(
        json([broken, routeOf(TENANT_B, 'account-b', [secretOf('b')])]),
      );
      expect([...refusedTenants]).toStrictEqual([TENANT_A]);
      expect(routes.map(({ routeKey }) => routeKey)).toStrictEqual(['route-account-b']);
    }),
  );

  it.effect('a text that is no list stops everything and names nobody', () =>
    Effect.gen(function* unreadable() {
      const { refusedTenants, routes } = yield* resendWebhookConfigurationIn(json({ not: 'a list' }));
      expect([...refusedTenants]).toStrictEqual([]);
      expect(routes).toStrictEqual([]);
    }),
  );
});
