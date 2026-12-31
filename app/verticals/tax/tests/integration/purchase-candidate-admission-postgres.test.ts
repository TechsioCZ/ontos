import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../../../../packages/core-runtime/tests/support/database-identities.ts';
import { COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context-contracts/portal-session';
import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { getReadHandler, getReadServiceFactory } from '@app/core-runtime/testing/reads';
import { Cause, Effect, Exit, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { admitPurchaseCandidateRead } from '../../src/api/admit-purchase-candidate.read.ts';
import { taxPurchaseCandidateAdmissionsFor } from '../../src/persistence/purchase-candidate-admission-persistence.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * The signed-in customer's own admission at TAX (E29 Q2, ADR-0041) against a real PostgreSQL, as the request
 * role (`ontos_runtime`) under row level security: the production Read handler and service factory write the row, and
 * the production reader the first hop asks answers from it. Nothing is faked but the verified principal context.
 */
// Fixed identifiers: each test removes the rows of this Tenant first, so a rerun never meets an earlier run.
const tenantId = '50000000-0000-4000-8000-000000000001';
const legalEntityId = '50000000-0000-4000-8000-000000000002';
const otherLegalEntityId = '50000000-0000-4000-8000-000000000003';
const customerA = '50000000-0000-4000-8000-0000000000a1';
const customerB = '50000000-0000-4000-8000-0000000000b1';
const bindingId = '50000000-0000-4000-8000-0000000000c1';
const storefront = 'shop-cz';
const CANDIDATE = 'a'.repeat(64);
const OTHER_CANDIDATE = 'b'.repeat(64);
const CONTEXT_REF = `ccc:purchase:${'x'.repeat(60)}`;
const OTHER_CONTEXT_REF = `ccc:purchase:${'y'.repeat(60)}`;

const base = (principalId: string, overrides: { readonly legalEntityId?: string } = {}) =>
  Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: bindingId,
    authContextRef: 'portal-session:admission-test',
    authenticationNamespaceId: COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'session',
    legalEntityId: overrides.legalEntityId ?? legalEntityId,
    principalId,
    tenantId,
    trustedStorefrontId: storefront,
  });

/** A signed-in customer's own first-hop session, no module acting for it (with `appId`, an app acting for it: refused). */
const customerSession = (
  principalId: string,
  options: { readonly appId?: string; readonly legalEntityId?: string; readonly storefrontId?: string } = {},
): OperationalScope => {
  const own = {
    ...base(principalId, options),
    correlationId: 'admission-test',
    trustedStorefrontId: options.storefrontId ?? storefront,
  };
  return options.appId === undefined
    ? own
    : trustVerifiedGatewayPrincipalContext(own, 'c'.repeat(64), undefined, {
        appId: options.appId,
        buildMarker: 'test-build',
        principalId,
      });
};

const workload = (
  options: { readonly legalEntityId?: string; readonly storefrontId?: string } = {},
): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...base(customerA, options),
      authContextRef: 'api-key:storefront-client',
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key',
      correlationId: 'admission-test',
      trustedStorefrontId: options.storefrontId ?? storefront,
    },
    'c'.repeat(64),
    undefined,
    { appId: 'commerce-storefront-api', buildMarker: 'test-build', principalId: customerA },
  );

const staffSession = (): OperationalScope => ({
  ...base(customerA),
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  correlationId: 'admission-test',
});

const database = Effect.gen(function* openDatabase() {
  const { runtime } = yield* testDatabaseClients;
  return yield* makeTestDatabaseFromClient(runtime, coreRelations);
});

/** One transaction under the request role, scoped as the operation is. */
const inScope = <A, E>(
  scope: OperationalScope,
  body: (transaction: Effect.Success<ReturnType<typeof installOperationalScope>>) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* run() {
    const db = yield* database;
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(Effect.flatMap(body)),
    );
  });

const admit = (scope: OperationalScope, input: { readonly candidateDigest: string; readonly contextRef: string }) =>
  inScope(scope, (transaction) =>
    Effect.gen(function* handle() {
      const services = yield* getReadServiceFactory(admitPurchaseCandidateRead)(transaction, scope, 'a'.repeat(64));
      return yield* getReadHandler(admitPurchaseCandidateRead)(input, {
        readKey: admitPurchaseCandidateRead.descriptor.readKey,
        scope,
        services,
      });
    }),
  );

const isAdmitted = (
  scope: OperationalScope,
  key: { readonly candidateDigest: string; readonly contextRef: string; readonly principalId: string },
) => inScope(scope, (transaction) => taxPurchaseCandidateAdmissionsFor(transaction, scope).isAdmitted(key));

const rowCount = Effect.gen(function* count() {
  const { admin } = yield* testDatabaseClients;
  const rows = yield* admin.unsafe<{ readonly count: string }>(
    `select count(*)::text as count from tax.purchase_candidate_admissions where tenant_id = '${tenantId}'`,
  );
  return Number(rows[0]?.count);
});

const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.exit(effect).pipe(
    Effect.map(
      (exit) =>
        Exit.isFailure(exit) && Cause.findErrorOption(exit.cause).pipe(Option.exists(Schema.is(ReadPermissionDenied))),
    ),
  );

const own = { candidateDigest: CANDIDATE, contextRef: CONTEXT_REF };

const cleanTenant = Effect.gen(function* clean() {
  const { admin } = yield* testDatabaseClients;
  yield* admin.unsafe(`delete from tax.purchase_candidate_admissions where tenant_id = '${tenantId}'`);
});

it.live(
  'admits the customer own session, then answers the first hop for exactly that customer, candidate and context',
  () =>
    Effect.gen(function* admitted() {
      yield* cleanTenant;
      const session = customerSession(customerA);
      const answer = yield* admit(session, own);
      expect(answer.result.status).toBe('ADMITTED');
      // The first hop asks as the workload: its own Principal is not the customer's.
      const asking = workload();
      expect(yield* isAdmitted(asking, { ...own, principalId: customerA })).toBe(true);
      // Another customer's context, another candidate, another context reference: none of them was admitted.
      expect(yield* isAdmitted(asking, { ...own, principalId: customerB })).toBe(false);
      expect(
        yield* isAdmitted(asking, {
          candidateDigest: OTHER_CANDIDATE,
          contextRef: CONTEXT_REF,
          principalId: customerA,
        }),
      ).toBe(false);
      expect(
        yield* isAdmitted(asking, {
          candidateDigest: CANDIDATE,
          contextRef: OTHER_CONTEXT_REF,
          principalId: customerA,
        }),
      ).toBe(false);
    }).pipe(withStandInDatabaseClock),
);

it.live('answers nothing for no admission and for an admission of another Storefront or company', () =>
  Effect.gen(function* scoped() {
    yield* cleanTenant;
    yield* admit(customerSession(customerA), own);
    const asking = workload();
    expect(
      yield* isAdmitted(asking, { candidateDigest: OTHER_CANDIDATE, contextRef: CONTEXT_REF, principalId: customerB }),
    ).toBe(false);
    // Another Storefront: the same customer, candidate and context asked from another trusted Storefront.
    const otherStorefront = workload({ storefrontId: 'shop-sk' });
    expect(yield* isAdmitted(otherStorefront, { ...own, principalId: customerA })).toBe(false);
    // Another company: row level security hides the row from another Legal Entity of the same Tenant.
    const otherCompany = workload({ legalEntityId: otherLegalEntityId });
    expect(yield* isAdmitted(otherCompany, { ...own, principalId: customerA })).toBe(false);
  }).pipe(withStandInDatabaseClock),
);

it.live('keeps one row per customer, candidate and context and refuses an admission after its expiry', () =>
  Effect.gen(function* expiry() {
    yield* cleanTenant;
    const first = customerSession(customerB);
    const before = yield* rowCount;
    yield* admit(first, { candidateDigest: 'c'.repeat(64), contextRef: CONTEXT_REF });
    yield* admit(first, { candidateDigest: 'c'.repeat(64), contextRef: CONTEXT_REF });
    expect(yield* rowCount).toBe(before + 1);
    // An expired admission answers nothing, and the next admission of the same company purges it.
    const { admin } = yield* testDatabaseClients;
    yield* admin.unsafe(
      `update tax.purchase_candidate_admissions set admitted_at = now() - interval '400 seconds', expires_at = now() - interval '100 seconds' where tenant_id = '${tenantId}' and principal_id = '${customerB}'`,
    );
    expect(
      yield* isAdmitted(workload(), {
        candidateDigest: 'c'.repeat(64),
        contextRef: CONTEXT_REF,
        principalId: customerB,
      }),
    ).toBe(false);
    yield* admit(customerSession(customerA), { candidateDigest: 'd'.repeat(64), contextRef: CONTEXT_REF });
    const rows = yield* admin.unsafe<{ readonly count: string }>(
      `select count(*)::text as count from tax.purchase_candidate_admissions where tenant_id = '${tenantId}' and principal_id = '${customerB}'`,
    );
    expect(Number(rows[0]?.count)).toBe(0);
  }).pipe(withStandInDatabaseClock),
);

it.live('refuses the workload, a staff session and another actor, and records nothing', () =>
  Effect.gen(function* refusals() {
    yield* cleanTenant;
    const before = yield* rowCount;
    expect(yield* refused(admit(workload(), own))).toBe(true);
    expect(yield* refused(admit(staffSession(), own))).toBe(true);
    expect(yield* refused(admit(customerSession(customerA, { appId: 'commerce-cart' }), own))).toBe(true);
    expect(yield* rowCount).toBe(before);
  }).pipe(withStandInDatabaseClock),
);

it.live('stores the context only as its digest and the scope from the operation, never the payload', () =>
  Effect.gen(function* stored() {
    yield* cleanTenant;
    yield* admit(customerSession(customerA), { candidateDigest: 'e'.repeat(64), contextRef: CONTEXT_REF });
    const { admin } = yield* testDatabaseClients;
    const rows = yield* admin.unsafe<Record<string, string>>(
      `select legal_entity_id::text, principal_id::text, storefront_id, candidate_digest, context_ref_hash from tax.purchase_candidate_admissions where tenant_id = '${tenantId}' and candidate_digest = '${'e'.repeat(64)}'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      legal_entity_id: legalEntityId,
      principal_id: customerA,
      storefront_id: storefront,
    });
    expect(Object.values(rows[0] ?? {}).some((value) => value.includes(CONTEXT_REF))).toBe(false);
  }).pipe(withStandInDatabaseClock),
);
