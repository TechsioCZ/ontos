import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { SourceSyncProcessingPolicySchema } from '@app/privacy-contracts/domain/source-sync-processing-policy';
import { buildSymmySourceSyncProcessingPolicy } from './symmy-demo-customer-authority.mts';
import {
  symmyDemoAuthorityDateRefusals,
  symmyDemoCustomerWorkerCalls,
  symmyDemoDocumentedCustomers,
  symmyDemoSourceSyncPolicyDates,
  symmyDemoSourceSyncUncoveredWrites,
} from './symmy-demo-customer-readiness.mts';
import { sourceSyncOperations } from '../../verticals/privacy/src/api/source-processing-eligibility.read.ts';
import { symmyCustomerPlannedOperations } from '../../verticals/symmy-integration/src/persistence/symmy-customer-plan.ts';

it.effect('checks only the company-scoped buyer VAT call for a customer with vatPayer false', () =>
  Effect.gen(function* test() {
    const calls = symmyDemoCustomerWorkerCalls(yield* symmyDemoDocumentedCustomers);
    expect(calls.filter(({ audience }) => audience === 'tax')).toEqual([
      {
        audience: 'tax',
        company: true,
        entrypointKey: 'commerce.tax.import-buyer-vat-status',
        workloadKey: 'commerce.tax.symmy-buyer-vat-status',
      },
    ]);
  }),
);

const now = DateTime.makeUnsafe('2026-12-17T12:00:00.000Z');
const identities = {
  commerceWriterId: '72000000-0000-4000-8000-000000000003',
  integrationPrincipalId: '72000000-0000-4000-8000-000000000001',
  partyReaderId: '72000000-0000-4000-8000-000000000005',
  partyWriterId: '72000000-0000-4000-8000-000000000002',
  privacyReceiverId: '72000000-0000-4000-8000-000000000004',
};
const dated = (name: string, effectiveFrom: string, endsAt?: string) => ({
  effectiveFrom: DateTime.makeUnsafe(effectiveFrom),
  endsAt: Option.fromUndefinedOr(endsAt).pipe(Option.map((end) => DateTime.makeUnsafe(end))),
  name,
});

it('fails the boot naming an authority that ends within 30 days, has ended or is not yet effective', () => {
  expect(
    symmyDemoAuthorityDateRefusals(
      [
        dated('legal basis open', '2026-12-17T00:00:00.000Z'),
        dated('legal basis later', '2026-12-17T00:00:00.000Z', '2027-02-01T00:00:00.000Z'),
        dated('policy soon', '2026-11-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z'),
        dated('assignment ended', '2026-11-23T00:00:00.000Z', '2026-12-17T12:00:00.000Z'),
        dated('purpose future', '2026-12-18T00:00:00.000Z'),
      ],
      now,
    ),
  ).toEqual([
    'authority_ending_soon: policy soon ends at 2026-12-23T00:00:00.000Z, within 30 days',
    'authority_not_current: assignment ended ended at 2026-12-17T12:00:00.000Z',
    'authority_not_current: purpose future is effective only from 2026-12-18T00:00:00.000Z',
  ]);
});

it.effect('flags the lapsing v2-style policy and accepts the open-ended policy the bootstrap issues', () =>
  Effect.gen(function* test() {
    const issued = yield* buildSymmySourceSyncProcessingPolicy(identities);
    const encoded = yield* Schema.encodeEffect(SourceSyncProcessingPolicySchema)(issued);
    const open = symmyDemoSourceSyncPolicyDates([encoded], now);
    expect(open.refusals).toEqual([]);
    expect(symmyDemoAuthorityDateRefusals(open.dated, now)).toEqual([]);
    // The same policy with the end v2 carried: named by the self-check six days before it lapses.
    const lapsing = symmyDemoSourceSyncPolicyDates([{ ...encoded, validUntil: '2026-12-23T00:00:00.000Z' }], now);
    expect(symmyDemoAuthorityDateRefusals(lapsing.dated, now)).toEqual([
      'authority_ending_soon: source sync policy akros-symmy-source-sync-v3 ends at 2026-12-23T00:00:00.000Z, within 30 days',
    ]);
    // A deactivated policy decides nothing and is not dated; a record Privacy cannot decode refuses every request.
    expect(symmyDemoSourceSyncPolicyDates([{ ...encoded, active: false }], now)).toEqual({ dated: [], refusals: [] });
    expect(
      symmyDemoSourceSyncPolicyDates([{ ...encoded, policyId: 'akros-symmy-source-sync-v2' }], now).refusals,
    ).toEqual(['privacy_authority_not_current: the source sync policy does not decode, Privacy refuses with it']);
  }),
);

it.effect('checks the executor and the Privacy permission of the price class, and names a missing permission', () =>
  Effect.gen(function* test() {
    const customers = yield* symmyDemoDocumentedCustomers;
    const entrypointKey = 'commerce.customer-context.assign-counterparty-price-group';
    expect(symmyDemoCustomerWorkerCalls(customers).filter((call) => call.entrypointKey === entrypointKey)).toEqual([
      {
        audience: 'commerce-customer-context',
        company: true,
        entrypointKey,
        workloadKey: 'commerce.customer-context.source-write',
      },
    ]);
    const planned = symmyCustomerPlannedOperations(customers).map((operation) => operation.entrypointKey);
    expect(
      symmyDemoSourceSyncUncoveredWrites(planned, {
        ...sourceSyncOperations,
        'commerce.customer-context': sourceSyncOperations['commerce.customer-context'].filter(
          (operation) => operation !== 'PRICE_GROUP_ASSIGN',
        ),
      }),
    ).toEqual([`privacy_use_refused: the source sync policy does not answer ${entrypointKey} (PRICE_GROUP_ASSIGN)`]);
  }),
);

it.effect('the active source-sync policy answers every Party write and the price class of a documented customer', () =>
  Effect.gen(function* test() {
    const planned = symmyCustomerPlannedOperations(yield* symmyDemoDocumentedCustomers).map(
      ({ entrypointKey }) => entrypointKey,
    );
    // The organisation name update is planned and answered: before it was, every organisation ended completed_partial.
    expect(planned).toContain('party.registry.update-party');
    expect(planned).toContain('commerce.customer-context.assign-counterparty-price-group');
    expect(symmyDemoSourceSyncUncoveredWrites(planned)).toEqual([]);
    expect(symmyDemoSourceSyncUncoveredWrites(['party.registry.correct-party-fact'])).toEqual([]);
  }),
);
