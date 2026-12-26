import { sql } from 'drizzle-orm';
import { Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';

/*
 * E29 #2000, #898 against a real PostgreSQL: the routine behind the purchase-purpose Quotation lookup names only the
 * Quotations of the asked subject that are inside their half-open validity interval, inside the operation's own Tenant
 * and company, and refuses any other scope.
 */

const tenantId = 'e2000000-0000-4000-8000-000000000901';
const otherTenantId = 'e2000000-0000-4000-8000-000000000991';
const legalEntityId = 'e2000000-0000-4000-8000-000000000902';
const principalId = 'e2000000-0000-4000-8000-000000000903';
const commandFingerprint = 'c'.repeat(64);

const quotationOf = (options: {
  readonly guestSessionRef?: string;
  readonly profileResourceId?: string;
  readonly ref: string;
  readonly tenant?: string;
  readonly validFrom: string;
  readonly validUntil: string;
}) => ({
  binding: {
    commercialScope: { sellingLegalEntityId: legalEntityId },
    currencyCode: 'CZK',
    monetaryBoundary: 'PRE_TAX',
    subject:
      options.profileResourceId === undefined
        ? {
            guestEvidenceRef: 'guest-evidence:a',
            guestSessionRef: options.guestSessionRef ?? 'guest-session:a',
            kind: 'GUEST',
          }
        : { kind: 'AUTHENTICATED', subjectRef: { resourceId: options.profileResourceId } },
    tenantId: options.tenant ?? tenantId,
  },
  issuedAt: options.validFrom,
  kind: 'PRICING_QUOTATION',
  materialEvidence: { evidenceRef: 'material-evidence:original' },
  quotationRef: options.ref,
  quotedResult: { exactPreTaxAmount: '100.000000000', sourceRef: 'price-revision:original' },
  validity: {
    policyEvidence: {
      maximumValidityDurationMilliseconds: 3_600_000,
      policyRef: 'pricing-quotation-validity',
      policyVersion: '1',
    },
    validFrom: options.validFrom,
    validUntil: options.validUntil,
  },
});

type TestDatabase = Effect.Success<ReturnType<typeof makeTestDatabaseFromClient<typeof coreRelations>>>;

const setScope = (transaction: Pick<TestDatabase, 'execute'>, tenant: string) =>
  transaction.execute(sql`select set_config('ontos.tenant_id', ${tenant}, true),
    set_config('ontos.legal_entity_id', ${legalEntityId}, true)`);

interface FoundPayload {
  readonly outcome: string;
  readonly quotations: readonly { readonly quotationRef: string }[];
}

const persistQuotation = (runtime: TestDatabase, quote: ReturnType<typeof quotationOf>, invocation: number) =>
  runtime.transaction((transaction) =>
    Effect.gen(function* persist() {
      const actionId = `e2000000-0000-4000-8000-${invocation.toString().padStart(12, '0')}`;
      yield* setScope(transaction, quote.binding.tenantId);
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(quote);
      return yield* transaction.execute(
        sql`select payload from pricing.persist_pricing_quotation_v1(
          ${quote.binding.tenantId}::uuid, ${legalEntityId}::uuid, ${principalId}::uuid, ${actionId}::uuid,
          ${commandFingerprint}, ${encoded}::jsonb)`,
        'objects',
      );
    }),
  );

const findQuotations = (
  runtime: TestDatabase,
  input: { readonly at: string; readonly key: string; readonly kind: string; readonly scopeTenant?: string },
) =>
  runtime.transaction((transaction) =>
    Effect.gen(function* find() {
      yield* setScope(transaction, input.scopeTenant ?? tenantId);
      const rows = yield* transaction.execute<{ readonly payload: FoundPayload }>(
        sql`select payload from pricing.find_valid_pricing_quotations_v1(
          ${tenantId}::uuid, ${legalEntityId}::uuid, ${input.kind}, ${input.key}, ${input.at}::timestamptz)`,
        'objects',
      );
      const [first] = rows;
      if (rows.length !== 1 || first === undefined) {
        return yield* Effect.die('The Quotation lookup must answer exactly one row');
      }
      return first.payload.quotations.map(({ quotationRef }) => quotationRef);
    }),
  );

const interval = (from: string, until: string) => ({ validFrom: from, validUntil: until });
const open15 = interval('2026-09-28T12:00:00.000Z', '2026-09-28T12:15:00.000Z');

it.live('finds only the valid Quotations of the asked subject in the operation scope', () =>
  Effect.scoped(
    Effect.gen(function* findValidQuotations() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      const cleanup = admin.execute(
        sql`delete from pricing.pricing_quotations where tenant_id in (${tenantId}::uuid, ${otherTenantId}::uuid)`,
      );
      yield* cleanup;
      yield* Effect.addFinalizer(() => cleanup.pipe(Effect.orDie));

      yield* persistQuotation(runtime, quotationOf({ ref: 'q:valid', ...open15 }), 1);
      yield* persistQuotation(
        runtime,
        quotationOf({ ref: 'q:expired', ...interval('2026-09-28T10:00:00.000Z', '2026-09-28T10:15:00.000Z') }),
        2,
      );
      yield* persistQuotation(
        runtime,
        quotationOf({ guestSessionRef: 'guest-session:b', ref: 'q:other-guest', ...open15 }),
        3,
      );
      yield* persistQuotation(runtime, quotationOf({ profileResourceId: 'profile:a', ref: 'q:profile', ...open15 }), 4);
      const guest = { key: 'guest-session:a', kind: 'GUEST' };
      // Inside the interval; the start is inclusive and the end excluded.
      expect(yield* findQuotations(runtime, { ...guest, at: '2026-09-28T12:05:00.000Z' })).toEqual(['q:valid']);
      expect(yield* findQuotations(runtime, { ...guest, at: '2026-09-28T12:00:00.000Z' })).toEqual(['q:valid']);
      expect(yield* findQuotations(runtime, { ...guest, at: '2026-09-28T12:15:00.000Z' })).toEqual([]);
      expect(yield* findQuotations(runtime, { ...guest, at: '2026-09-28T11:59:59.999Z' })).toEqual([]);
      // The expired Quotation is found only while it was valid.
      expect(yield* findQuotations(runtime, { ...guest, at: '2026-09-28T10:05:00.000Z' })).toEqual(['q:expired']);
      // Another subject finds only its own Quotations: a Guest session, a Profile, and never one for the other kind.
      const at = '2026-09-28T12:05:00.000Z';
      expect(yield* findQuotations(runtime, { at, key: 'guest-session:b', kind: 'GUEST' })).toEqual(['q:other-guest']);
      expect(yield* findQuotations(runtime, { at, key: 'profile:a', kind: 'AUTHENTICATED' })).toEqual(['q:profile']);
      expect(yield* findQuotations(runtime, { at, key: 'profile:a', kind: 'GUEST' })).toEqual([]);
      expect(yield* findQuotations(runtime, { at, key: 'nobody', kind: 'GUEST' })).toEqual([]);
      // A scope the operation does not hold, and an invalid subject, are refused, never answered empty.
      const foreign = yield* Effect.exit(findQuotations(runtime, { ...guest, at, scopeTenant: otherTenantId }));
      expect(Exit.isFailure(foreign)).toBe(true);
      const invalid = yield* Effect.exit(findQuotations(runtime, { at, key: 'x', kind: 'ANYONE' }));
      expect(Exit.isFailure(invalid)).toBe(true);
    }),
  ),
);
