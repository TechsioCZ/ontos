import { ConfigProvider, DateTime, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { TaxGovernancePersistenceUnavailable } from '../../shared/domain/tax-governance-errors.ts';
import {
  BUYER_VAT_STATUS_SOURCES_CONFIG_KEY,
  buyerVatStatusSourceHandovers,
} from '../../src/services/buyer-vat-status-source-authority.ts';

const TENANT = '0b0c3a3e-8a4f-4d1c-9d5e-2f6a7b8c9d01';
const OTHER_TENANT = '2d2e5c5a-0c6b-4f3e-9f7a-4b8c9d0e1f23';

/** The configuration value as the deployment holds it: one JSON text. */
const withSources = (json: string) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnvRecord({ [BUYER_VAT_STATUS_SOURCES_CONFIG_KEY]: json }),
  );
const encoded = (entries: readonly object[]): string => JSON.stringify(entries);

const entry = (handovers: readonly { readonly since: string; readonly source: string }[]) => ({
  handovers,
  tenantId: TENANT,
});

describe('the tenant configuration of the buyer VAT status source (#2395)', () => {
  it.effect('no configuration keeps manual administration for every tenant', () =>
    Effect.gen(function* unset() {
      const handovers = yield* buyerVatStatusSourceHandovers(TENANT).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({})),
      );
      expect(handovers).toStrictEqual([]);
    }),
  );

  it.effect('names the handovers of the exact tenant only', () =>
    Effect.gen(function* configured() {
      const sources = encoded([entry([{ since: '2026-03-01T00:00:00.000Z', source: 'ERP_VIA_SYMMY' }])]);
      expect(yield* buyerVatStatusSourceHandovers(TENANT).pipe(withSources(sources))).toStrictEqual([
        { since: DateTime.makeUnsafe('2026-03-01T00:00:00.000Z'), source: 'ERP_VIA_SYMMY' },
      ]);
      expect(yield* buyerVatStatusSourceHandovers(OTHER_TENANT).pipe(withSources(sources))).toStrictEqual([]);
    }),
  );

  it.effect('a misconfiguration is unavailable and never falls back to manual administration', () =>
    Effect.gen(function* misconfigured() {
      const invalid: readonly string[] = [
        'not json',
        // A first handover that keeps manual administration hands nothing over.
        encoded([entry([{ since: '2026-03-01T00:00:00.000Z', source: 'ONTOS_MANUAL' }])]),
        // Two consecutive handovers to the same source.
        encoded([
          entry([
            { since: '2026-03-01T00:00:00.000Z', source: 'ERP_VIA_SYMMY' },
            { since: '2026-04-01T00:00:00.000Z', source: 'ERP_VIA_SYMMY' },
          ]),
        ]),
        // Not in strictly increasing time order.
        encoded([
          entry([
            { since: '2026-03-01T00:00:00.000Z', source: 'ERP_VIA_SYMMY' },
            { since: '2026-03-01T00:00:00.000Z', source: 'ONTOS_MANUAL' },
          ]),
        ]),
        // Two lists for one tenant.
        encoded([
          entry([{ since: '2026-03-01T00:00:00.000Z', source: 'ERP_VIA_SYMMY' }]),
          entry([{ since: '2026-04-01T00:00:00.000Z', source: 'ERP_VIA_SYMMY' }]),
        ]),
        // An unknown source.
        encoded([entry([{ since: '2026-03-01T00:00:00.000Z', source: 'ARES' }])]),
      ];
      for (const [index, sources] of invalid.entries()) {
        const failure = yield* Effect.flip(buyerVatStatusSourceHandovers(TENANT).pipe(withSources(sources)));
        expect(Schema.is(TaxGovernancePersistenceUnavailable)(failure), `misconfiguration ${index}`).toBe(true);
      }
    }),
  );
});
