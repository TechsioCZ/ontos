import {
  PricingCommercialFeeCatalogTargetEvidenceSchema,
  PricingCommercialFeeIdentityKeySchema,
  PricingCommercialFeeRefSchema,
  PricingCommercialFeeRevisionIdSchema,
} from '@app/pricing-contracts/domain/commercial-fee';
import type { PricingCommercialFeeFamily } from '@app/pricing-contracts/domain/commercial-fee';
import { PriceRevisionIdSchema } from '@app/pricing-contracts/domain/price-definition';
import type { PriceIdentityKey } from '@app/pricing-contracts/domain/price-definition';
import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import type { PriceSourceAssertionInput } from '@app/pricing-contracts/domain/price-source-provenance';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { preparePriceSourceEvidence } from '../../src/services/price-source-provenance.service.ts';

/**
 * One invocation claims its command for the whole Tenant before a Price or a Commercial Fee is written, and every Price
 * keeps the source fact that stated it. Each proof runs in one transaction that is rolled back.
 */
type PricingTestDatabase = TestDatabaseFromClient<typeof coreRelations>;
type PricingTransaction = Parameters<Parameters<PricingTestDatabase['transaction']>[0]>[0];
const JsonObjectSchema = Schema.Record(Schema.String, Schema.Json);
type JsonObject = typeof JsonObjectSchema.Type;
type Command = JsonObject & { readonly actionInvocationId: string };

const id = (kind: number, suffix = 1) =>
  `e7640000-0000-4000-8${String(kind).padStart(3, '0')}-${String(suffix).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const otherLegalEntityId = id(2, 2);
const principalId = id(3);
const otherPrincipalId = id(3, 2);
const catalogRef = <Type extends string>(resourceType: Type, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId,
});
const unitRef = catalogRef('commerce.catalog.product-unit', id(4));
const productRef = (variant: number) => catalogRef('commerce.catalog.product', id(5, variant));
const variantRef = (variant: number) => catalogRef('commerce.catalog.variant', id(6, variant));
const priceRef = (price: number) => ({
  moduleId: 'commerce.pricing' as const,
  resourceId: id(9, price),
  resourceType: 'commerce.pricing.price' as const,
  tenantId,
});
const commercialScope = { channelId: 'B2C' as const, marketId: 'cz-launch', sellingLegalEntityId: legalEntityId };
const priceKey = (variant: number): PriceIdentityKey => ({
  catalogSelection: { productRef: productRef(variant), variantRef: variantRef(variant) },
  commercialScope,
  currencyCode: 'CZK',
  priceGroupSelector: { kind: 'NO_GROUP' },
  unitBasis: { quantity: '1.000000000', unitRef },
});

const at = (hour: number) => `2026-09-27T${String(hour).padStart(2, '0')}:00:00.000Z`;
const instant = (value: string) => DateTime.toDateUtc(DateTime.makeUnsafe(value));

/** What a source states for one amount. `fact` names the source's own change and `assertion` this statement of it. */
const sourceEvidence = (input: {
  readonly amount: string;
  readonly assertion: number;
  readonly effectiveFrom: string;
  readonly fact?: number;
  readonly lineage?: PriceSourceAssertionInput['lineage'];
  readonly recordedAt: string;
  readonly variant: number;
}) => {
  const {
    amount,
    assertion,
    effectiveFrom,
    fact = assertion,
    lineage = { kind: 'INITIAL' },
    recordedAt,
    variant,
  } = input;
  const monetaryAmount = { amount, currencyCode: 'CZK' };
  const prepared = preparePriceSourceEvidence({
    actingPrincipalId: principalId,
    effectiveFrom,
    identityKey: priceKey(variant),
    monetaryAmount,
    sourceAssertion: Schema.decodeSync(PriceSourceAssertionInputSchema)({
      lineage,
      mapping: { mappingContractRef: 'erp-price', mappingContractVersion: '1' },
      originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis: priceKey(variant).unitBasis },
      sourceAssertionId: id(7, assertion),
      sourceAuthority: { sourceAuthorityRef: 'abra', sourceAuthorityVersion: '1' },
      sourceRecord: {
        sourceChangeCorrelation: `change-${fact}`,
        sourceRecordRef: `price-${fact}`,
        sourceRecordVersion: '1',
        sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'abra' },
      },
      timing: { importedAt: recordedAt, ownerBusinessEffectiveAt: effectiveFrom, sourceEffectiveAt: effectiveFrom },
    }),
    tenantId,
    trustedOperationAt: instant(recordedAt),
  });
  if (prepared.outcome !== 'READY_FOR_CANONICAL_WRITE') {
    throw new Error(`Expected ready source evidence, received ${prepared.outcome}`);
  }
  return prepared.evidence;
};

/** A Price as an import defines it; `call` names the invocation, the source assertion and a new Price. */
const definePrice = (input: {
  readonly amount: string;
  readonly call: number;
  readonly effectiveFrom: string;
  readonly fact?: number;
  readonly recordedAt: string;
  readonly variant: number;
}): Command => ({
  actingPrincipalId: principalId,
  actionInvocationId: id(8, input.call),
  effectiveFrom: input.effectiveFrom,
  identityKey: priceKey(input.variant),
  monetaryAmount: { amount: input.amount, currencyCode: 'CZK' },
  onExactKeyBound: 'SUPERSEDE_SAME_SOURCE',
  priceRef: priceRef(input.call),
  reason: 'Import the ERP Price.',
  sourceEvidence: sourceEvidence({ ...input, assertion: input.call }),
});

const feeKey = (family: PricingCommercialFeeFamily) =>
  Schema.decodeSync(PricingCommercialFeeIdentityKeySchema)({
    calculationBasis: { kind: 'FIXED_PER_LINE' },
    commercialScope,
    currencyCode: 'CZK',
    family,
    monetaryBoundary: 'PRE_TAX',
    target: { variantRef: variantRef(1) },
  });
const feeTarget = Schema.decodeSync(PricingCommercialFeeCatalogTargetEvidenceSchema)({
  capturedAt: at(8),
  catalogOwnerRevision: 'catalog:products:42',
  productRef: productRef(1),
  snapshotId: 'catalog:snapshot:42',
  targetId: 'catalog:target:42',
  variantRef: variantRef(1),
});
const defineFee = (family: PricingCommercialFeeFamily, call: number): Command => ({
  actingPrincipalId: principalId,
  actionInvocationId: id(8, call),
  catalogTargetEvidence: feeTarget,
  configuredAmount: { amount: '20', currencyCode: 'CZK' },
  effectivePeriod: { effectiveFrom: at(10), effectiveTo: null },
  identityKey: feeKey(family),
  reason: 'Define a Commercial Fee.',
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const TextSchema = Schema.Struct({ value: Schema.String });
const readText = (transaction: PricingTransaction, statement: SQL) =>
  transaction.execute(statement, 'objects').pipe(
    Effect.flatMap((rows) => Schema.decodeUnknownEffect(Schema.Tuple([TextSchema]))(rows)),
    Effect.map(([{ value }]) => value),
  );
const readJson = <Value>(transaction: PricingTransaction, schema: Schema.ConstraintDecoder<Value>, statement: SQL) =>
  readText(transaction, statement).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))));

/** One attempt: its correlation and the operation's clock are the attempt's own and no part of the claimed command. */
const attempt = (transaction: PricingTransaction, routine: string, command: Command, hour: number) => {
  const input = encodeJson({ ...command, requestCorrelationId: `attempt:${hour}`, trustedOperationAt: at(hour) });
  return readJson(
    transaction,
    JsonObjectSchema,
    sql`select payload::text as value from pricing.${sql.identifier(routine)}(
          ${tenantId}::uuid, ${legalEntityId}::uuid,
          ${input}::jsonb)`,
  );
};

const rolledBack = Effect.fn('PriceFeeInvocationClaims.rolledBack')(function* rolledBack<Value, Failure>(
  transaction: PricingTransaction,
  run: Effect.Effect<Value, Failure>,
) {
  yield* transaction.execute(sql`savepoint pricing_proof`, 'objects');
  const value = yield* run;
  yield* transaction.execute(sql`rollback to savepoint pricing_proof`, 'objects');
  // Rolling back keeps the savepoint, and an outer one of the same name stays hidden behind it until it is released.
  yield* transaction.execute(sql`release savepoint pricing_proof`, 'objects');
  return value;
});

const ownedRows = (table: string) =>
  sql`(select count(*) from pricing.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid)`;
const OwnedSchema = Schema.Record(Schema.String, Schema.Int);
/** What the owner holds; the two sets are advanced by triggers of the rows they follow. */
const owned = (transaction: PricingTransaction) =>
  readJson(
    transaction,
    OwnedSchema,
    sql`select jsonb_build_object(
          'candidateSets', ${ownedRows('price_candidate_set_revisions')},
          'deliveries', ${ownedRows('price_source_assertion_deliveries')},
          'feeRevisions', ${ownedRows('fee_revisions')},
          'feeSets', ${ownedRows('fee_set_revisions')},
          'priceRevisions', ${ownedRows('price_revisions')},
          'sources', ${ownedRows('price_source_assertions')})::text as value`,
  );

/** Runs `proof` for this Tenant and company and leaves nothing behind. */
const inCompany = <Value, Failure>(proof: (transaction: PricingTransaction) => Effect.Effect<Value, Failure>) =>
  Effect.scoped(
    Effect.gen(function* companyProof() {
      const { admin: client } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(client, coreRelations);
      return yield* admin.transaction((transaction: PricingTransaction) =>
        Effect.gen(function* undoneProof() {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                       set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
            'objects',
          );
          const value = yield* rolledBack(transaction, proof(transaction));
          // What a proof leaves is committed, and answers the commands of the next one from its receipts.
          expect(yield* owned(transaction)).toEqual({
            candidateSets: 0,
            deliveries: 0,
            feeRevisions: 0,
            feeSets: 0,
            priceRevisions: 0,
            sources: 0,
          });
          return value;
        }),
      );
    }),
  );

/** The claim and the receipt of one invocation, whichever company holds them. */
const recorded = (transaction: PricingTransaction, { actionInvocationId }: Command) =>
  readJson(
    transaction,
    Schema.Struct({ claims: Schema.Array(Schema.Unknown), receipts: Schema.Array(Schema.Unknown) }),
    sql`select jsonb_build_object(
          'claims', coalesce((select jsonb_agg(jsonb_build_object(
              'command', claim.canonical_request_payload, 'company', claim.legal_entity_id,
              'kind', claim.action_kind, 'principal', claim.acting_principal_id))
            from pricing.price_fee_action_invocation_claims as claim
            where claim.tenant_id = ${tenantId}::uuid
              and claim.action_invocation_id = ${actionInvocationId}::uuid), '[]'),
          'receipts', coalesce((select jsonb_agg(jsonb_build_object(
              'command', receipt.request_payload, 'kind', receipt.action_kind,
              'principal', receipt.acting_principal_id, 'result', receipt.result_payload))
            from pricing.price_fee_action_result_receipts as receipt
            where receipt.tenant_id = ${tenantId}::uuid
              and receipt.action_invocation_id = ${actionInvocationId}::uuid), '[]'))::text as value`,
  );

/** Whether this transaction holds the advisory lock of `subject` in this Tenant. */
const holdsLock = (transaction: PricingTransaction, subject: string) => {
  const key = `${tenantId}:${subject}`;
  return readJson(
    transaction,
    Schema.Boolean,
    sql`select exists (
          select 1 from pg_catalog.pg_locks as held
           where held.locktype = 'advisory' and held.pid = pg_catalog.pg_backend_pid() and held.granted
             and ((held.classid::bigint << 32) | held.objid::bigint)
               = pg_catalog.hashtextextended(${key}, 0))::text as value`,
  );
};

interface Claim {
  readonly command: JsonObject;
  readonly company: string;
  readonly kind: string;
  readonly principal: string;
}
const claimBefore = (transaction: PricingTransaction, actionInvocationId: string, claim: Claim) =>
  transaction.execute(
    sql`insert into pricing.price_fee_action_invocation_claims
          (tenant_id, legal_entity_id, action_invocation_id, acting_principal_id, action_kind, canonical_request_payload)
        values (${tenantId}::uuid, ${claim.company}::uuid, ${actionInvocationId}::uuid, ${claim.principal}::uuid,
                ${claim.kind}, ${encodeJson(claim.command)}::jsonb)`,
    'objects',
  );

interface ClaimedAction {
  readonly accepted: string;
  readonly advanced: { readonly candidateSets: number; readonly feeSets: number };
  readonly command: Command;
  readonly conflict: JsonObject;
  readonly kind: string;
  readonly otherKind: string;
  readonly routine: string;
}

const DefinedPriceSchema = Schema.Struct({
  definition: Schema.Struct({
    revision: Schema.Struct({ revision: Schema.Int, revisionId: PriceRevisionIdSchema }),
  }),
});
const DefinedFeeSchema = Schema.Struct({
  definition: Schema.Struct({
    feeRef: PricingCommercialFeeRefSchema,
    revision: Schema.Struct({ revision: Schema.Int, revisionId: PricingCommercialFeeRevisionIdSchema }),
  }),
});
const priceConflict = { outcome: 'CONFLICT', reason: 'IDEMPOTENCY_CONFLICT' };
const feeConflict = (family: PricingCommercialFeeFamily) => ({
  identityKey: feeKey(family),
  outcome: 'COMMERCIAL_FEE_CONFLICT',
  reason: 'IDENTITY_MISMATCH',
});

/** Every Action the claim protects, on one Price and one Commercial Fee in force. */
const claimedActions = Effect.fn('PriceFeeInvocationClaims.claimedActions')(function* claimedActions(
  transaction: PricingTransaction,
) {
  const price = yield* attempt(
    transaction,
    'define_price_v3',
    definePrice({ amount: '10', call: 1, effectiveFrom: at(10), recordedAt: at(11), variant: 1 }),
    11,
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(DefinedPriceSchema)));
  const fee = yield* attempt(transaction, 'define_commercial_fee_v2', defineFee('RECYCLING_FEE', 2), 9).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(DefinedFeeSchema)),
  );
  const feeRevision = {
    actingPrincipalId: principalId,
    actionInvocationId: id(8, 3),
    catalogTargetEvidence: feeTarget,
    configuredAmount: { amount: '22', currencyCode: 'CZK' },
    identityKey: feeKey('RECYCLING_FEE'),
    reason: 'Revise a Commercial Fee.',
  };
  const lineage = {
    kind: 'SUPERSESSION' as const,
    reason: 'The ERP changed the amount.',
    supersededSourceAssertionId: id(7, 1),
  };
  const actions: readonly ClaimedAction[] = [
    {
      accepted: 'CREATED',
      // A Variant's first Price also starts the set of its Commercial Fees.
      advanced: { candidateSets: 1, feeSets: 1 },
      command: definePrice({ amount: '10', call: 3, effectiveFrom: at(10), recordedAt: at(13), variant: 2 }),
      conflict: priceConflict,
      kind: 'DEFINE_PRICE',
      otherKind: 'REVISE_PRICE',
      routine: 'define_price_v3',
    },
    {
      accepted: 'REVISED',
      advanced: { candidateSets: 1, feeSets: 0 },
      command: {
        actingPrincipalId: principalId,
        actionInvocationId: id(8, 3),
        effectiveFrom: at(12),
        expectedCurrent: {
          effectivePeriod: { effectiveFrom: at(10) },
          priceRef: priceRef(1),
          revision: price.definition.revision.revision,
          revisionId: price.definition.revision.revisionId,
          scheduleRevision: 1,
        },
        intent: 'VALUE_ONLY_CURRENT',
        monetaryAmount: { amount: '12', currencyCode: 'CZK' },
        priceRef: priceRef(1),
        reason: 'Revise a Price.',
        sourceEvidence: sourceEvidence({
          amount: '12',
          assertion: 3,
          effectiveFrom: at(12),
          lineage,
          recordedAt: at(13),
          variant: 1,
        }),
      },
      conflict: priceConflict,
      kind: 'REVISE_PRICE',
      otherKind: 'DEFINE_PRICE',
      routine: 'revise_price_v3',
    },
    {
      accepted: 'COMMERCIAL_FEE_CREATED',
      advanced: { candidateSets: 0, feeSets: 1 },
      command: defineFee('COPYRIGHT_FEE', 3),
      conflict: feeConflict('COPYRIGHT_FEE'),
      kind: 'DEFINE_COMMERCIAL_FEE',
      otherKind: 'REVISE_COMMERCIAL_FEE',
      routine: 'define_commercial_fee_v2',
    },
    {
      accepted: 'COMMERCIAL_FEE_REVISED',
      advanced: { candidateSets: 0, feeSets: 1 },
      command: {
        ...feeRevision,
        effectiveFrom: at(12),
        expectedCurrent: {
          effectivePeriod: { effectiveFrom: at(10), effectiveTo: null },
          feeRef: fee.definition.feeRef,
          identityKey: feeKey('RECYCLING_FEE'),
          revision: fee.definition.revision.revision,
          revisionId: fee.definition.revision.revisionId,
          scheduleRevision: 1,
        },
        intent: 'VALUE_ONLY_CURRENT',
      },
      conflict: feeConflict('RECYCLING_FEE'),
      kind: 'REVISE_COMMERCIAL_FEE',
      otherKind: 'MANAGE_COMMERCIAL_FEE_REVISION',
      routine: 'revise_commercial_fee_v2',
    },
    {
      accepted: 'COMMERCIAL_FEE_REVISED',
      advanced: { candidateSets: 0, feeSets: 1 },
      command: {
        ...feeRevision,
        expectedScheduleRevision: 1,
        intent: 'CORRECT_REVISION',
        targetEffectivePeriod: { effectiveFrom: at(10), effectiveTo: null },
        targetRevisionId: fee.definition.revision.revisionId,
      },
      conflict: feeConflict('RECYCLING_FEE'),
      kind: 'MANAGE_COMMERCIAL_FEE_REVISION',
      otherKind: 'REVISE_COMMERCIAL_FEE',
      routine: 'manage_commercial_fee_revision_v2',
    },
  ];
  return actions;
});

const ownClaim = ({ command, kind }: ClaimedAction): Claim => ({
  command,
  company: legalEntityId,
  kind,
  principal: principalId,
});

/** The command is written once, whether its invocation is new or was claimed for it by an attempt that kept no result. */
const provesAccepted = (transaction: PricingTransaction, action: ClaimedAction, claimed: boolean) =>
  Effect.gen(function* acceptedOnce() {
    const { accepted, advanced, command, conflict, kind, routine } = action;
    if (claimed) {
      yield* claimBefore(transaction, command.actionInvocationId, ownClaim(action));
    }
    const before = yield* owned(transaction);
    const answer = yield* attempt(transaction, routine, command, 13);
    expect(answer, kind).toMatchObject({ outcome: accepted });
    expect(yield* holdsLock(transaction, `pricing-action-result:${command.actionInvocationId}`), kind).toBe(true);

    const after = yield* owned(transaction);
    expect(
      {
        candidateSets: (after['candidateSets'] ?? 0) - (before['candidateSets'] ?? 0),
        feeSets: (after['feeSets'] ?? 0) - (before['feeSets'] ?? 0),
      },
      kind,
    ).toEqual(advanced);
    const kept = {
      claims: [ownClaim(action)],
      receipts: [{ command, kind, principal: principalId, result: answer }],
    };
    expect(yield* recorded(transaction, command), kind).toEqual(kept);

    // A later attempt has a clock and a correlation of its own and still is the same command.
    expect(yield* attempt(transaction, routine, command, 15), kind).toEqual(answer);
    expect(yield* attempt(transaction, routine, { ...command, reason: 'Another command.' }, 15), kind).toEqual(
      conflict,
    );
    expect(yield* recorded(transaction, command), kind).toEqual(kept);
    expect(yield* owned(transaction), kind).toEqual(after);
  });

/** An invocation claimed for anything else is refused before a row is written, and the claim it met stays. */
const provesRefused = (transaction: PricingTransaction, action: ClaimedAction, claim: Claim) =>
  Effect.gen(function* refusedUnwritten() {
    const { command, conflict, kind, routine } = action;
    yield* claimBefore(transaction, command.actionInvocationId, claim);
    const before = yield* owned(transaction);
    expect(yield* attempt(transaction, routine, command, 13), kind).toEqual(conflict);
    expect(yield* owned(transaction), kind).toEqual(before);
    expect(yield* recorded(transaction, command), kind).toEqual({ claims: [claim], receipts: [] });
  });

it.live('writes a claimed Price or Commercial Fee command once and refuses its invocation to every other', () =>
  inCompany((transaction) =>
    Effect.gen(function* invocationClaims() {
      for (const action of yield* claimedActions(transaction)) {
        const own = ownClaim(action);
        yield* rolledBack(transaction, provesAccepted(transaction, action, false));
        yield* rolledBack(transaction, provesAccepted(transaction, action, true));
        for (const claim of [
          { ...own, principal: otherPrincipalId },
          { ...own, kind: action.otherKind },
          { ...own, command: { ...action.command, reason: 'Another command.' } },
          // Row-level security hides this one, and the Tenant-wide key still refuses it.
          { ...own, company: otherLegalEntityId },
        ]) {
          yield* rolledBack(transaction, provesRefused(transaction, action, claim));
        }
      }
    }),
  ),
);

const instantText = (column: SQL) => sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const SourcesSchema = Schema.Array(Schema.Unknown);
/** Every delivery with the source fact it was bound to, in the order of the invocations. */
const delivered = (transaction: PricingTransaction) =>
  readJson(
    transaction,
    SourcesSchema,
    sql`select coalesce(jsonb_agg(jsonb_build_object(
          'boundTo', delivery.source_assertion_id, 'delivered', delivery.delivered_source_assertion_id,
          'effectiveAt', ${instantText(sql`source.owner_business_effective_at`)}, 'evidence', delivery.delivered_evidence,
          'importedAt', ${instantText(sql`delivery.imported_at`)}, 'invocation', delivery.action_invocation_id,
          'price', source.price_id, 'recordedAt', ${instantText(sql`delivery.recorded_at`)},
          'revision', source.price_revision_id, 'supersedes', source.superseded_source_assertion_id
        ) order by delivery.action_invocation_id), '[]')::text as value
        from pricing.price_source_assertion_deliveries as delivery
        join pricing.price_source_assertions as source
          on source.tenant_id = delivery.tenant_id and source.source_assertion_id = delivery.source_assertion_id
       where delivery.tenant_id = ${tenantId}::uuid`,
  );
const candidateSets = (transaction: PricingTransaction) =>
  readJson(
    transaction,
    SourcesSchema,
    sql`select coalesce(jsonb_agg(jsonb_build_array(generation, mutation_kind, action_invocation_id)
              order by action_invocation_id, generation), '[]')::text as value
          from pricing.price_candidate_set_revisions where tenant_id = ${tenantId}::uuid`,
  );

it.live('binds each Price to the source fact that stated it, at the times the source gave', () =>
  inCompany((transaction) =>
    Effect.gen(function* sourceFacts() {
      const define = (command: Command, hour: number) => attempt(transaction, 'define_price_v3', command, hour);
      const first = definePrice({ amount: '10', call: 1, effectiveFrom: at(10), recordedAt: at(11), variant: 1 });
      const created = yield* define(first, 11);
      expect(created).toMatchObject({ outcome: 'CREATED', provenance: { provenanceRef: id(7, 1) } });
      const createdRevision = (yield* Schema.decodeUnknownEffect(DefinedPriceSchema)(created)).definition.revision
        .revisionId;
      expect(yield* holdsLock(transaction, `price-source:${id(9, 1)}:${createdRevision}`)).toBe(true);

      // The same fact stated once more is one more delivery of the first assertion.
      const again = definePrice({
        amount: '10',
        call: 2,
        effectiveFrom: at(10),
        fact: 1,
        recordedAt: at(12),
        variant: 1,
      });
      expect(yield* define(again, 12)).toMatchObject({
        definition: { priceRef: priceRef(1), revision: { revisionId: createdRevision } },
        outcome: 'REUSED',
        provenance: { provenanceRef: id(7, 1) },
      });

      const changed = definePrice({ amount: '12', call: 3, effectiveFrom: at(13), recordedAt: at(14), variant: 1 });
      const revised = yield* define(changed, 14);
      expect(revised).toMatchObject({
        definition: { priceRef: priceRef(1), revision: { effectiveFrom: at(13), revision: 2 } },
        outcome: 'CREATED',
        provenance: { provenanceRef: id(7, 3) },
      });
      const changedRevision = (yield* Schema.decodeUnknownEffect(DefinedPriceSchema)(revised)).definition.revision
        .revisionId;
      expect(yield* holdsLock(transaction, `price-schedule:${id(9, 1)}`)).toBe(true);
      expect(yield* holdsLock(transaction, `price-source:${id(9, 1)}:${changedRevision}`)).toBe(true);

      const facts = yield* delivered(transaction);
      expect(facts).toEqual([
        {
          boundTo: id(7, 1),
          delivered: id(7, 1),
          effectiveAt: at(10),
          evidence: first['sourceEvidence'],
          importedAt: at(11),
          invocation: id(8, 1),
          price: id(9, 1),
          recordedAt: at(11),
          revision: createdRevision,
          supersedes: null,
        },
        {
          boundTo: id(7, 1),
          delivered: id(7, 2),
          effectiveAt: at(10),
          evidence: again['sourceEvidence'],
          importedAt: at(12),
          invocation: id(8, 2),
          price: id(9, 1),
          recordedAt: at(12),
          revision: createdRevision,
          supersedes: null,
        },
        expect.objectContaining({
          boundTo: id(7, 3),
          delivered: id(7, 3),
          effectiveAt: at(13),
          importedAt: at(14),
          invocation: id(8, 3),
          price: id(9, 1),
          recordedAt: at(14),
          revision: changedRevision,
          supersedes: id(7, 1),
        }),
      ]);
      // One invocation advances the candidate set once, though both its schedule and its source ask for it.
      const generations = [
        [1, 'PRICE_DEFINED', id(8, 1)],
        [2, 'PRICE_SCHEDULE_CHANGED', id(8, 3)],
      ];
      expect(yield* candidateSets(transaction)).toEqual(generations);

      const before = yield* owned(transaction);
      // The amount in force sent again changes nothing and answers the fact it already has.
      expect(
        yield* define(
          definePrice({ amount: '12', call: 4, effectiveFrom: at(15), recordedAt: at(16), variant: 1 }),
          16,
        ),
      ).toEqual({ definition: revised['definition'], outcome: 'REUSED', provenance: revised['provenance'] });
      // A fact that stated one Price states no other: the Price it was sent for is not kept.
      expect(
        yield* define(
          definePrice({ amount: '10', call: 5, effectiveFrom: at(10), fact: 1, recordedAt: at(16), variant: 2 }),
          16,
        ),
      ).toEqual({ outcome: 'CONFLICT', reason: 'SOURCE_FACT_CONFLICT' });
      expect(yield* owned(transaction)).toEqual(before);
      expect(yield* delivered(transaction)).toEqual(facts);
      expect(yield* candidateSets(transaction)).toEqual(generations);
    }),
  ),
);
