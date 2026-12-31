import { randomUUID } from 'node:crypto';
import { admitHolder, asPortalCustomer, issueAfterAdmission } from '../support/purchase-admission.ts';

import { asStorefrontWorkload } from '../support/storefront-workload-scope.ts';

import { AssortmentPurchaseEvidenceRefSchema } from '@app/assortment-contracts/purchase-evidence-wire';
import {
  PurchasePurposeContextOutcomeSchema,
  PurchasePurposeContextRefSchema,
  PurchasePurposeContextRequestSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { PurchasePurposeScope } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import {
  ASSORTMENT_REQUEST_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  defineDatabaseIdentityEnrollment,
  loadDatabaseIdentityConnections,
} from '@app/core-runtime';
import { TransactionAborted } from '@app/core-runtime/sdk';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { AssortmentCatalogSelectionSchema } from '../../shared/domain/decision-contracts.ts';
import {
  AssortmentCatalogSelectionResolutionSchema,
  AssortmentCategoryClassificationSchema,
  AssortmentCustomerGroupMembershipSetSchema,
} from '../../shared/domain/ports/owner-evidence.ts';
import type { PurchaseContextVerifier } from '../../src/services/purchase-context-owner-evidence.ts';
import {
  issuePurchaseEligibility,
  verifyPurchaseEvidence,
} from '../../src/services/purchase-evidence-issuance.service.ts';
import type {
  PurchaseEvidencePorts,
  PurchaseEvidenceTransaction,
} from '../../src/services/purchase-evidence-issuance.service.ts';
import { admitPurchaseCandidate } from '../../src/services/purchase-admission.service.ts';
import { cannotVerify } from '../../src/services/purchase-decision-source.ts';
import type { ForeignOwnerReaders } from '../../src/services/purchase-owner-snapshot.ts';
import { guestVisibilityFixture, identityConnectionString } from '../support/guest-visibility-fixture.ts';
import type { GuestVisibilityDatabases, GuestVisibilityFixture } from '../support/guest-visibility-fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * PURCHASE evidence issued and verified as the Assortment REQUEST login (E29 #1952, #1953): the decisions and the
 * bindings are written and read under row level security and the gateway scope grant of the Tenant and Seller, not by
 * the administrative login. Customer Context, Catalog and the membership owner answer from fixtures.
 */
const connections = Effect.gen(function* requestRoleDatabases() {
  const identities = yield* loadDatabaseIdentityConnections({
    enrollment: defineDatabaseIdentityEnrollment([]),
    envPath: '/dev/null',
  });
  const adminClient = yield* makeTestPgClient(identities.admin.connectionString);
  const issuer = yield* makeTestPgClient(yield* identityConnectionString(identities, SHELL_GATEWAY_ISSUER_IDENTITY));
  const request = yield* makeTestPgClient(yield* identityConnectionString(identities, ASSORTMENT_REQUEST_IDENTITY));
  const [admin, runtime] = yield* Effect.all(
    [makeTestDatabaseFromClient(adminClient, coreRelations), makeTestDatabaseFromClient(request, coreRelations)],
    { concurrency: 1 },
  );
  const sealed: GuestVisibilityDatabases = { admin, gateway: { admin: adminClient, issuer }, runtime };
  return sealed;
});

const contextRef = Schema.decodeUnknownSync(PurchasePurposeContextRefSchema)(`ccc:purchase:${'x'.repeat(40)}`);
const evidenceRefOf = Schema.decodeUnknownSync(AssortmentPurchaseEvidenceRefSchema);

const moduleRef = (fixture: GuestVisibilityFixture, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: fixture.tenantId,
});

/** The Storefront of the purchasing context is a UUID; the database scope of the fixture is unchanged. */
const storefrontId = randomUUID();
const storefrontOf = (_fixture: GuestVisibilityFixture) => storefrontId;

const claimOf = (fixture: GuestVisibilityFixture, holder: PurchasePurposeScope['holder'], digest: string) =>
  Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
    candidateDigest: digest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder,
      marketId: fixture.marketId,
      sellingLegalEntityId: fixture.legalEntityId,
      storefrontId: storefrontOf(fixture),
      tenantId: fixture.tenantId,
    },
  });

const holderOf = (fixture: GuestVisibilityFixture, kind: 'COUNTERPARTY' | 'GUEST' | 'RETAIL') => {
  if (kind === 'GUEST') {
    return {
      continuity: {
        guestEvidenceRef: `ccc:guest-evidence:${randomUUID()}`,
        guestSessionRef: `ccc:guest-session:${randomUUID()}`,
      },
      kind: 'GUEST',
    } as const;
  }
  return kind === 'RETAIL'
    ? ({
        kind: 'PRINCIPAL',
        principalId: fixture.scope.principalId,
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: randomUUID() },
      } as const)
    : ({
        kind: 'PRINCIPAL',
        principalId: fixture.scope.principalId,
        purchasingSubject: { counterpartyResourceId: randomUUID(), kind: 'COUNTERPARTY' },
      } as const);
};

/** Customer Context verifies exactly the claim it is given. */
const verifierFor = (): PurchaseContextVerifier => (claim) => {
  const { holder } = claim.scope;
  const subjectAuthority =
    holder.kind === 'GUEST'
      ? { guestSessionRef: holder.continuity.guestSessionRef, kind: 'GUEST', revision: 1 }
      : {
          kind: 'PROFILE',
          permission: 'cart.prepare',
          principalId: holder.principalId,
          subjectResourceId:
            holder.purchasingSubject.kind === 'RETAIL_PROFILE'
              ? holder.purchasingSubject.profileResourceId
              : holder.purchasingSubject.counterpartyResourceId,
        };
  return Effect.succeed(
    Schema.decodeUnknownSync(PurchasePurposeContextOutcomeSchema)({
      _tag: 'PURCHASE_CONTEXT_VERIFIED',
      evidence: {
        candidateDigest: claim.candidateDigest,
        contextRef,
        contextRevision: 'purchase-purpose.v1',
        currentness: {
          evaluatedAt: '2030-02-01T00:00:00.000Z',
          validFrom: '2030-02-01T00:00:00.000Z',
          validTo: '2099-02-01T00:05:00.000Z',
        },
        operation: claim.operation,
        purpose: claim.purpose,
        scope: claim.scope,
        subjectAuthority,
      },
    }),
  );
};

const readersOf = (fixture: GuestVisibilityFixture): ForeignOwnerReaders => {
  const profileRef = moduleRef(
    fixture,
    'commerce.customer-context',
    'commerce.customer-context.retail-customer-profile',
    randomUUID(),
  );
  return {
    resolveCatalogSelection: ({ selection }) =>
      Effect.succeed(
        Schema.decodeUnknownSync(AssortmentCatalogSelectionResolutionSchema)({
          selection,
          source: {
            evidenceRef: moduleRef(fixture, 'commerce.catalog', 'commerce.catalog.selection-evidence', 'selection'),
            ownerModuleId: 'commerce.catalog',
          },
        }),
      ),
    resolveCategoryClassification: ({ productRef: asked }) =>
      Effect.succeed(
        Schema.decodeUnknownSync(Schema.toType(AssortmentCategoryClassificationSchema))({
          ancestries: [],
          classifications: [],
          completeness: {
            predicate: 'all current product category classifications',
            proof: { evidenceRef: asked, ownerModuleId: 'commerce.catalog' },
            scope: 'catalog.product-classification',
            state: 'COMPLETE',
          },
          currentness: [],
          productRef: asked,
        }),
      ),
    resolveCustomerGroupMemberships: ({ asOf }) =>
      Effect.succeed(
        Schema.decodeUnknownSync(AssortmentCustomerGroupMembershipSetSchema)({
          asOf: DateTime.formatIso(asOf),
          completeness: {
            predicate: 'all current customer-group memberships',
            proof: { evidenceRef: profileRef, ownerModuleId: 'commerce.customer-context' },
            scope: 'customer-context.memberships',
            state: 'COMPLETE',
          },
          items: [],
          profileRef,
        }),
      ),
    resolveSetComposition: () => Effect.fail(cannotVerify()),
  };
};

const portsOf = (fixture: GuestVisibilityFixture): PurchaseEvidencePorts => ({
  inTransaction: <Value, Failure>(body: (services: PurchaseEvidenceTransaction) => Effect.Effect<Value, Failure>) =>
    fixture
      .asRuntime((transaction) => body({ scope: fixture.scope, transaction }))
      .pipe(
        Effect.catchTag(['OperationContextUnavailable', 'SqlError'], () =>
          Effect.fail(new TransactionAborted({ reason: 'database_unavailable' })),
        ),
      ),
  readers: readersOf(fixture),
  scope: asStorefrontWorkload({ ...fixture.scope, trustedStorefrontId: storefrontOf(fixture) }),
  verifyContext: verifierFor(),
});

type SelectionFacets = Partial<
  Pick<typeof AssortmentCatalogSelectionSchema.Encoded, 'configuration' | 'packageOption'>
>;
const selectionOf = (fixture: GuestVisibilityFixture, extra: SelectionFacets = {}) =>
  Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
    configuration: { kind: 'NONE' },
    productRef: moduleRef(fixture, 'commerce.catalog', 'commerce.catalog.product', randomUUID()),
    variantKind: 'ATOMIC',
    variantRef: moduleRef(fixture, 'commerce.catalog', 'commerce.catalog.variant', randomUUID()),
    ...extra,
  });

it.live(
  'issues and verifies PURCHASE evidence for a Retail profile, a Counterparty and a Guest as the request login',
  () =>
    Effect.scoped(
      Effect.gen(function* requestRoleFlow() {
        const databases = yield* connections;
        const fixture = guestVisibilityFixture(databases);
        yield* fixture.bind({ effect: 'ALLOW', purpose: 'PURCHASE' });
        const ports = portsOf(fixture);
        const selection = selectionOf(fixture);

        for (const [index, kind] of (['RETAIL', 'COUNTERPARTY', 'GUEST'] as const).entries()) {
          const claim = claimOf(fixture, holderOf(fixture, kind), String(index + 1).repeat(64));
          const issued = yield* issueAfterAdmission({ claim, contextRef, selection }, ports);
          if (issued.status !== 'ANSWERED') {
            throw new Error(`Expected an answered ${kind} decision, got ${issued.status}`);
          }
          expect(issued.outcome).toBe('ELIGIBLE');
          const verified = yield* verifyPurchaseEvidence(
            {
              candidateDigest: claim.candidateDigest,
              claim,
              contextRef,
              evidenceRef: evidenceRefOf(issued.evidenceRef),
            },
            ports,
          );
          expect(verified).toMatchObject({
            issuedTo:
              kind === 'GUEST'
                ? { guestEvidenceRef: expect.stringMatching(/^ccc:guest-evidence:/u), kind: 'GUEST' }
                : { kind: 'PRINCIPAL', principalId: fixture.scope.principalId },
            outcome: 'ELIGIBLE',
            status: 'CURRENT',
          });
        }
      }),
    ).pipe(withStandInDatabaseClock),
);

it.live('keeps a PURCHASE evidence of one Tenant invisible to another Tenant under row level security', () =>
  Effect.scoped(
    Effect.gen(function* tenantIsolation() {
      const databases = yield* connections;
      const owner = guestVisibilityFixture(databases);
      const foreign = guestVisibilityFixture(databases);
      yield* owner.bind({ effect: 'ALLOW', purpose: 'PURCHASE' });
      yield* foreign.bind({ effect: 'ALLOW', purpose: 'PURCHASE' });
      const claim = claimOf(owner, holderOf(owner, 'RETAIL'), 'a'.repeat(64));
      const issued = yield* issueAfterAdmission({ claim, contextRef, selection: selectionOf(owner) }, portsOf(owner));
      if (issued.status !== 'ANSWERED') {
        throw new Error(`Expected an answered decision, got ${issued.status}`);
      }
      // The foreign Tenant presents the owner's reference for its own claim: the row is not visible to it.
      const foreignClaim = claimOf(foreign, holderOf(foreign, 'RETAIL'), 'a'.repeat(64));
      expect(
        yield* verifyPurchaseEvidence(
          {
            candidateDigest: foreignClaim.candidateDigest,
            claim: foreignClaim,
            contextRef,
            evidenceRef: evidenceRefOf(issued.evidenceRef),
          },
          portsOf(foreign),
        ),
      ).toEqual({ reason: 'CANDIDATE', status: 'MISMATCH' });
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('decides a Package Option and a Configuration the same way, and keeps the rule of its Variant', () =>
  Effect.scoped(
    Effect.gen(function* packagedSelections() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      yield* fixture.bind({ effect: 'ALLOW', purpose: 'PURCHASE' });
      const ports = portsOf(fixture);
      const sourceRef = (resourceType: string) => moduleRef(fixture, 'commerce.catalog', resourceType, randomUUID());
      const revision = (resourceType: string) => {
        const ref = sourceRef(resourceType);
        return { ownerModuleId: 'commerce.catalog', revision: '1', sourceRef: ref };
      };
      const packaged = selectionOf(fixture, {
        packageOption: {
          contentRevision: revision('commerce.catalog.package-content'),
          packageOptionRef: sourceRef('commerce.catalog.package-option'),
        },
      });
      const configured = selectionOf(fixture, {
        configuration: {
          definitionRevision: revision('commerce.catalog.product-configuration-definition'),
          kind: 'CONFIGURED',
          value: { engraving: 'ONTOS' },
        },
      });
      for (const [index, selection] of [packaged, configured].entries()) {
        const claim = claimOf(fixture, holderOf(fixture, 'RETAIL'), String(index + 5).repeat(64));
        const issued = yield* issueAfterAdmission({ claim, contextRef, selection }, ports);
        if (issued.status !== 'ANSWERED') {
          throw new Error(`Expected an answered decision, got ${issued.status}`);
        }
        expect(
          yield* verifyPurchaseEvidence(
            {
              candidateDigest: claim.candidateDigest,
              claim,
              contextRef,
              evidenceRef: evidenceRefOf(issued.evidenceRef),
            },
            ports,
          ),
        ).toMatchObject({ outcome: 'ELIGIBLE', selection: { variantRef: selection.variantRef }, status: 'CURRENT' });
      }
    }),
  ).pipe(withStandInDatabaseClock),
);

const adminOf = (databases: GuestVisibilityDatabases) =>
  databases.gateway === undefined
    ? Effect.die(new Error('The admin login is needed to read and change rows'))
    : Effect.succeed(databases.gateway.admin);

const rowCount = (databases: GuestVisibilityDatabases, table: string, tenantId: string) =>
  Effect.gen(function* count() {
    const admin = yield* adminOf(databases);
    const [row] = yield* admin.unsafe<{ readonly n: string }>(
      `select count(*)::text as n from assortment.${table} where tenant_id = $1::uuid`,
      [tenantId],
    );
    return Number(row?.n);
  }).pipe(Effect.orDie);

it.live('decides a signed-in customer only after that customer admitted the candidate, as the request login', () =>
  Effect.scoped(
    Effect.gen(function* admittedFirstHop() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      yield* fixture.bind({ effect: 'ALLOW', purpose: 'PURCHASE' });
      const ports = portsOf(fixture);
      const selection = selectionOf(fixture);
      const claim = claimOf(fixture, holderOf(fixture, 'RETAIL'), 'c'.repeat(64));
      const input = { claim, contextRef, selection };
      const refused = { reason: 'CONTEXT_MISMATCH', status: 'REJECTED' };
      const bindings = () => rowCount(databases, 'assortment_purchase_evidence_bindings', fixture.tenantId);
      const decisions = () => rowCount(databases, 'assortment_decision_evidence', fixture.tenantId);

      // (b) no admission: refused, and nothing is computed or written
      const before = [yield* bindings(), yield* decisions()];
      expect(yield* issuePurchaseEligibility(input, ports)).toEqual(refused);
      expect([yield* bindings(), yield* decisions()]).toEqual(before);

      // (c) another customer's admission of the same candidate and context is not this holder's
      const stranger = asPortalCustomer(ports.scope, randomUUID());
      yield* ports.inTransaction(({ transaction }) =>
        admitPurchaseCandidate(
          { candidateDigest: claim.candidateDigest, contextRef },
          { scope: stranger, transaction },
        ),
      );
      expect(yield* issuePurchaseEligibility(input, ports)).toEqual(refused);

      // (a) the holder's own admission: the workload's first hop answers
      yield* admitHolder(ports, claim, contextRef);
      expect(yield* issuePurchaseEligibility(input, ports)).toMatchObject({ outcome: 'ELIGIBLE', status: 'ANSWERED' });

      // (d) another digest, another context reference and another Storefront are other admissions
      const otherDigest = claimOf(fixture, claim.scope.holder, 'd'.repeat(64));
      expect(yield* issuePurchaseEligibility({ ...input, claim: otherDigest }, ports)).toEqual(refused);
      const otherContext = yield* Schema.decodeUnknownEffect(PurchasePurposeContextRefSchema)(
        `ccc:purchase:${'z'.repeat(40)}`,
      );
      expect(yield* issuePurchaseEligibility({ ...input, contextRef: otherContext }, ports)).toEqual(refused);
      const otherStorefront = randomUUID();
      const otherStorefrontClaim = yield* Schema.decodeUnknownEffect(PurchasePurposeContextRequestSchema)({
        ...claim,
        scope: { ...claim.scope, storefrontId: otherStorefront },
      });
      expect(
        yield* issuePurchaseEligibility(
          { ...input, claim: otherStorefrontClaim },
          { ...ports, scope: asStorefrontWorkload({ ...fixture.scope, trustedStorefrontId: otherStorefront }) },
        ),
      ).toEqual(refused);

      // (d) another company: the row of one company is invisible to the request login of another
      const foreign = guestVisibilityFixture(databases);
      yield* foreign.bind({ effect: 'ALLOW', purpose: 'PURCHASE' });
      const foreignClaim = claimOf(foreign, holderOf(foreign, 'RETAIL'), 'c'.repeat(64));
      expect(
        yield* issuePurchaseEligibility(
          { claim: foreignClaim, contextRef, selection: selectionOf(foreign) },
          portsOf(foreign),
        ),
      ).toEqual(refused);

      // (d) an expired admission is no admission; asking again moves the expiry of the one row
      const admin = yield* adminOf(databases);
      yield* admin.unsafe(
        `update assortment.assortment_purchase_admissions set expires_at = now() - interval '1 second' where tenant_id = $1::uuid`,
        [fixture.tenantId],
      );
      expect(yield* issuePurchaseEligibility(input, ports)).toEqual(refused);
      yield* admitHolder(ports, claim, contextRef);
      expect(yield* issuePurchaseEligibility(input, ports)).toMatchObject({ status: 'ANSWERED' });
      expect(yield* rowCount(databases, 'assortment_purchase_admissions', fixture.tenantId)).toBe(2);

      // (f) the customer's own session on the workload Read is still refused, admitted or not
      const customer = asPortalCustomer(ports.scope, fixture.scope.principalId);
      expect(yield* issuePurchaseEligibility(input, { ...ports, scope: customer })).toEqual(refused);

      // (g) a Guest needs no admission and records none
      const admissions = yield* rowCount(databases, 'assortment_purchase_admissions', fixture.tenantId);
      const guestClaim = claimOf(fixture, holderOf(fixture, 'GUEST'), 'e'.repeat(64));
      expect(yield* issuePurchaseEligibility({ claim: guestClaim, contextRef, selection }, ports)).toMatchObject({
        status: 'ANSWERED',
      });
      expect(yield* rowCount(databases, 'assortment_purchase_admissions', fixture.tenantId)).toBe(admissions);
    }),
  ).pipe(withStandInDatabaseClock),
);
