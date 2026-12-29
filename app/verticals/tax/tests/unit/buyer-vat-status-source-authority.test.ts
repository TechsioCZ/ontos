import { ConfigProvider, DateTime, Effect, Exit, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ImportBuyerVatStatusPayloadSchema } from '../../shared/actions/buyer-vat-status-import.ts';
import { TaxGovernancePersistenceUnavailable } from '../../shared/domain/tax-governance-errors.ts';
import { buyerVatStatusAt, evaluateBuyerVatStatusIntent } from '../../src/domain/buyer-vat-status-timeline.ts';
import {
  BUYER_VAT_STATUS_SOURCES_CONFIG_KEY,
  buyerVatImportAuthority,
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

describe('buyer VAT receipt admission across a tenant handover', () => {
  const binding = { issuerId: 'issuer-a', routeId: 'customers', sourceNamespace: 'erp-a' };
  const since = '2026-03-01T00:00:00.000Z';
  const at = DateTime.makeUnsafe(since);

  it.effect('admits only the bound issuer, namespace and route, starting at the handover instant', () =>
    Effect.gen(function* admission() {
      const sources = withSources(encoded([entry([{ ...binding, since, source: 'ERP_VIA_SYMMY' }])]));
      const before = DateTime.makeUnsafe('2026-02-28T23:59:59.999Z');
      const after = DateTime.makeUnsafe('2026-03-01T00:00:00.001Z');
      expect(yield* buyerVatImportAuthority(TENANT, binding, before).pipe(sources)).toEqual({ state: 'manual' });
      expect(yield* buyerVatImportAuthority(OTHER_TENANT, binding, after).pipe(sources)).toEqual({ state: 'manual' });
      for (const instant of [at, after]) {
        expect(yield* buyerVatImportAuthority(TENANT, binding, instant).pipe(sources)).toEqual({
          since: at,
          state: 'ready',
        });
        for (const change of [{ issuerId: 'issuer-b' }, { routeId: 'other' }, { sourceNamespace: 'erp-b' }]) {
          expect(yield* buyerVatImportAuthority(TENANT, { ...binding, ...change }, instant).pipe(sources)).toEqual({
            state: 'source_mismatch',
          });
        }
      }
    }),
  );

  it.effect('an incomplete binding closes manual declarations without admitting an ERP receipt', () =>
    Effect.gen(function* incomplete() {
      const sources = withSources(encoded([entry([{ since, source: 'ERP_VIA_SYMMY' }])]));
      const handovers = yield* buyerVatStatusSourceHandovers(TENANT).pipe(sources);
      expect(yield* buyerVatImportAuthority(TENANT, binding, at).pipe(sources)).toEqual({ state: 'source_mismatch' });
      expect(
        evaluateBuyerVatStatusIntent({
          handovers,
          intent: {
            action: 'declare',
            expectedCurrentRevision: 0,
            validFrom: at,
            validTo: DateTime.add(at, { days: 1 }),
          },
          operationTime: at,
          revisions: [],
        }),
      ).toEqual({ reason: 'SOURCE_NOT_AUTHORITATIVE', verdict: 'REJECTED' });
      expect(buyerVatStatusAt([], at, handovers)).toEqual({ reason: 'NOT_DELIVERED_BY_SOURCE', state: 'MISSING' });
    }),
  );

  it('distinguishes an explicit false from an unknown payer status at the import boundary', () => {
    const decode = Schema.decodeUnknownExit(ImportBuyerVatStatusPayloadSchema);
    const receipt = {
      ...binding,
      counterpartyRef: 'counterparty-a',
      observedAt: since,
      sourceEffectId: '1c0c3a3e-8a4f-4d1c-9d5e-2f6a7b8c9d01',
      sourceRecordId: 'customer-a',
      sourceRevision: '1',
    };
    for (const vatPayer of [true, false]) {
      expect(Exit.isSuccess(decode({ ...receipt, vatPayer }))).toBe(true);
    }
    for (const status of [{}, { vatPayer: null }, { vatPayer: 'false' }, { vatPayer: 'UNKNOWN' }]) {
      expect(Exit.isFailure(decode({ ...receipt, ...status }))).toBe(true);
    }
  });
});
