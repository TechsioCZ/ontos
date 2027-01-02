import { randomUUID } from 'node:crypto';

import {
  loadDatabaseConnectionPair,
  scopedRoutineInvokerFromTransaction,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { AccessPortalProjection } from '@app/core-runtime/access/portal';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { getActionHandler } from '@app/core-runtime/testing/actions';
import { sql } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { PrincipalEligibility } from '../../../../packages/core-runtime/src/permissions/principal-ref.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import { CounterpartyRefSchema } from '../../shared/domain/access-contract.ts';
import { COUNTERPARTY_AUTHORITY_GROUPS } from '../../shared/domain/permission-catalog.ts';
import { ClaimCompanyByVerifiedEmailPayloadSchema } from '../../shared/portal-auth/own-session.ts';
import {
  claimCompanyByVerifiedEmailAction,
  companyAccessForTransaction,
} from '../../src/actions/claim-company-by-verified-email.action.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import { counterpartyAccessPortForOwnerTransaction } from '../../src/persistence/access-persistence.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from '../support/counterparty-invitation-proof-capture.ts';

/*
 * The claim of a company by a verified e-mail over real PostgreSQL under the runtime role: the real Action handler, the
 * deployed grant and revoke routines and the owner's own grant rows. Every value is FICTIONAL.
 */
const envPath = new URL('../../../../.env', import.meta.url).pathname;
const compositionRevision = 'a'.repeat(64);
const tenantId = randomUUID();
const legalEntityId = randomUUID();
const storefront = randomUUID();
const customer = randomUUID();
const companies = [randomUUID(), randomUUID()] as const;
const buyerPermissions = COUNTERPARTY_AUTHORITY_GROUPS.COUNTERPARTY_BUYER;

const scope = trustVerifiedGatewayPrincipalContext(
  {
    ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId: randomUUID(),
      authContextRef: 'better-auth-api-key:company-claim',
      authMethod: 'api_key',
      legalEntityId,
      principalId: storefront,
      tenantId,
    }),
    correlationId: 'company-claim',
    legalEntityId,
  },
  compositionRevision,
);
const counterpartyRefOf = (resourceId: string) =>
  Schema.decodeUnknownSync(CounterpartyRefSchema)({
    moduleId: 'party.registry',
    resourceId,
    resourceType: 'party.registry.counterparty',
    tenantId,
  });
/** Core's portal role write is a separate owner's; this suite proves the grants. */
const noPortalWrites = {
  grant: () => Effect.succeed({ changed: false }),
  revoke: () => Effect.succeed({ changed: false }),
};
const platformLive = Layer.mergeAll(
  makeCapturingCounterpartyInvitationProofSealer().live,
  commercePortalAuthPlatformCryptoLive,
  Layer.succeed(PrincipalEligibility, {
    resolve: (principal) => Effect.succeed({ decision: 'eligible' as const, principal, reason: 'active' as const }),
  }),
  Layer.succeed(AccessPortalProjection, { project: () => Effect.die('A handler never reconciles the engine') }),
);

type OwnerOperation<Value, Failure> = (
  transaction: ReturnType<typeof scopedRoutineInvokerFromTransaction>,
  port: Effect.Success<ReturnType<typeof counterpartyAccessPortForOwnerTransaction>>,
) => Effect.Effect<Value, Failure, Layer.Success<typeof platformLive>>;

const openOwner = Effect.fnUntraced(function* openOwner() {
  const connections = yield* loadDatabaseConnectionPair({ envPath });
  const admin = yield* makeTestPgClient(connections.admin.connectionString);
  const runtime = yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 2 });
  const adminDatabase = yield* makeTestDatabaseFromClient(admin, commerceCustomerContextRelations);
  const runtimeDatabase = yield* makeTestDatabaseFromClient(runtime, commerceCustomerContextRelations);
  const installScope = (transaction: Pick<typeof adminDatabase, 'execute'>) =>
    transaction.execute(
      sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
      'objects',
    );
  yield* adminDatabase.transaction((transaction) =>
    Effect.gen(function* seedCompanies() {
      yield* installScope(transaction);
      for (const company of companies) {
        const profile = randomUUID();
        yield* transaction.execute(
          sql`insert into commerce_customer_context.customer_profiles
                (customer_profile_id, tenant_id, legal_entity_id, profile_kind, lifecycle, revision)
              values (${profile}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, 'COUNTERPARTY', 'ACTIVE', 1)`,
          'objects',
        );
        yield* transaction.execute(
          sql`insert into commerce_customer_context.counterparty_purchasing_profiles
                (counterparty_purchasing_profile_id, tenant_id, legal_entity_id, counterparty_resource_id)
              values (${profile}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, ${company})`,
          'objects',
        );
      }
    }),
  );
  const platform = yield* Layer.build(platformLive);
  type Transaction = Parameters<Parameters<typeof runtimeDatabase.transaction>[0]>[0];
  const runOwnerOperation = Effect.fnUntraced(function* runOwnerOperation<Value, Failure>(
    transaction: Transaction,
    operation: OwnerOperation<Value, Failure>,
  ) {
    yield* installScope(transaction);
    const invoker = scopedRoutineInvokerFromTransaction((statement) => transaction.execute(statement, 'objects'), {
      legalEntityId,
      tenantId,
    });
    const port = yield* counterpartyAccessPortForOwnerTransaction(invoker, { ...scope, legalEntityId }, noPortalWrites);
    return yield* operation(invoker, port);
  }, Effect.provideContext(platform));
  /** One owner transaction on the runtime role, with the port the governed Actions call. */
  const inTransaction = <Value, Failure>(operation: OwnerOperation<Value, Failure>) =>
    runtimeDatabase.transaction((transaction) => runOwnerOperation(transaction, operation)).pipe(Effect.orDie);
  const grantRows = adminDatabase
    .execute(
      sql`select counterparty.counterparty_resource_id as company, held.lifecycle, held.permission_code as permission,
            held.storefront_resource_id as storefront
          from commerce_customer_context.counterparty_commerce_access_grants held
          join commerce_customer_context.counterparty_purchasing_profiles counterparty
            using (tenant_id, legal_entity_id, counterparty_purchasing_profile_id)
          where held.tenant_id = ${tenantId}::uuid and held.principal_id = ${customer}::uuid
          order by held.permission_code collate "C"`,
      'objects',
    )
    .pipe(Effect.orDie);
  return { grantRows, inTransaction };
});

it.live('grants the whole buyer set once, never beside another company and never again after it was taken away', () =>
  Effect.gen(function* claimOnce() {
    const [company, otherCompany] = companies;
    const { grantRows, inTransaction } = yield* openOwner();
    const claim = (counterpartyId: string) =>
      inTransaction((transaction, port) =>
        Effect.gen(function* runClaim() {
          const collector = createActionCollector(
            claimCompanyByVerifiedEmailAction.descriptor.domainEvents,
            'commerce.customer-context',
            claimCompanyByVerifiedEmailAction.descriptor.accessEvidencePolicy,
            claimCompanyByVerifiedEmailAction.descriptor.auditEvidenceSchema,
          );
          const payload = yield* Schema.decodeUnknownEffect(ClaimCompanyByVerifiedEmailPayloadSchema)({
            counterpartyRef: counterpartyRefOf(counterpartyId),
            session: {
              authBindingId: randomUUID(),
              customerPrincipalId: customer,
              partyId: randomUUID(),
              providerSubjectId: 'portal-user-1',
              sessionRefDigest: 'd'.repeat(64),
            },
          });
          const result = yield* getActionHandler(claimCompanyByVerifiedEmailAction)(payload, {
            actionInvocationId: randomUUID(),
            addDomainEvent: collector.addDomainEvent,
            addOutboxMessage: collector.addOutboxMessage,
            compositionRevision,
            recordAuditEvidence: collector.recordAuditEvidence,
            recordDataAccess: collector.recordDataAccess,
            scope,
            services: { access: companyAccessForTransaction(transaction, scope), grant: port.grant },
          });
          return { material: collector.snapshot(), result };
        }),
      );

    const first = yield* claim(company);
    expect(first.result).toEqual({ outcome: 'GRANTED' });
    expect(first.material.auditEvidence).toMatchObject({ outcome: 'GRANTED', targetPrincipalId: customer });
    expect(first.material.domainEvents).toHaveLength(buyerPermissions.length);
    const active = buyerPermissions
      .toSorted()
      .map((permission) => ({ company, lifecycle: 'ACTIVE', permission, storefront: null }));
    expect(yield* grantRows).toEqual(active);

    for (const counterpartyId of companies) {
      const again = yield* claim(counterpartyId);
      expect(again.result).toEqual({ outcome: 'COMPANY_HELD' });
      expect(again.material.domainEvents).toHaveLength(0);
    }

    for (const permission of buyerPermissions) {
      yield* inTransaction((_transaction, port) =>
        port.revoke({
          actionInvocationId: randomUUID(),
          actor: { principalId: storefront, tenantId },
          counterpartyRef: counterpartyRefOf(company),
          legalEntityId,
          permission,
          reason: 'FICTIONAL former employee',
          recipient: { principalId: customer, tenantId },
          scope: { kind: 'counterparty' },
        }),
      );
    }
    expect((yield* claim(company)).result).toEqual({ outcome: 'REVOKED_BEFORE' });
    expect(yield* grantRows).toEqual(active.map((row) => ({ ...row, lifecycle: 'REVOKED' })));
    // Another company was never taken away.
    expect((yield* claim(otherCompany)).result).toEqual({ outcome: 'GRANTED' });
  }).pipe(Effect.scoped),
);
