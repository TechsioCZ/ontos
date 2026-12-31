import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { randomUUID } from 'node:crypto';

import type {
  AvailabilityCandidateUse,
  AvailabilityPurchaseContext,
} from '@app/availability-contracts/current-availability-values';
import { AvailabilityPurchaseContextSchema } from '@app/availability-contracts/current-availability-values';
import { PurchasePurposeContextOutcomeSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  PurchasePurposeContextEvidence,
  PurchasePurposeContextOutcome,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { TransactionAborted } from '@app/core-runtime/sdk';
import type { TransactionFacts } from '@app/core-runtime/sdk';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { defineRelations, eq } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, DateTime, Effect, Layer, Option, Redacted, Ref, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';

import { makeCurrentnessInput } from '../support/availability-currentness.ts';
import type { AvailabilityEvaluationInput } from '../../shared/domain/availability-decision.ts';
import type { AvailabilityPurchasingContextSchema } from '../../shared/domain/availability-subject.ts';
import type { PurchasePurposePurchasingContextRequest } from '@app/commerce-customer-context/api/purchase-purpose-purchasing-context';
import {
  AvailabilityOwnerEvidenceUnavailable,
  AvailabilityOwnerEvidenceUnverifiable,
} from '../../shared/domain/availability-owner-ports.ts';
import { AvailabilityConsumerOwner } from '../../shared/domain/availability-consumer-owner-port.ts';
import { cartEvidenceBindings } from '../../src/database/schema.ts';
import {
  availabilityConsumerContractService,
  availabilityConsumerCurrentnessLive,
} from '../../src/services/availability-consumer-contract.service.ts';
import { availabilityPurposeContextOwnerService } from '../../src/services/availability-purpose-context-owner.service.ts';
import { purposeReadOf } from '../support/availability-purpose-context.ts';
import { runAdmitPurchaseCandidate } from '../../src/api/admit-purchase-candidate.read.ts';
import { runCurrentAvailabilityOver } from '../../src/api/current-availability.read.ts';
import type { CurrentAvailabilityContext } from '../../src/api/current-availability.read.ts';
import { runVerifyCartAvailabilityEvidenceOver } from '../../src/api/verify-cart-availability-evidence.read.ts';
import type { AvailabilityCartEvidenceTransaction } from '../../src/services/availability-cart-evidence.service.ts';
import type { PurchaseContextVerifyCall } from '../../src/services/availability-purchase-context.service.ts';
import {
  cartInputOf,
  cartMarketId,
  ownerOf,
  preparationRequest,
  scope,
  seller,
} from '../support/availability-cart-preparation.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1954 against a real PostgreSQL: Availability's candidate-bound Cart evidence for a Guest, a Retail Customer and a
 * Counterparty Buyer, issued by the real issue Read (`current-availability`) and verified by the real verify Read
 * (`verify-cart-availability-evidence`), each run as the Read lifecycle runs it: the acting module and subject are the
 * Read's guard, the transaction is the request role's own, with row security and the gateway scope installed. The binding
 * table, its row security, its append-only trigger and the verification are real. Only the owners behind the Reads' ports
 * are scripted: Customer Context's verification of the context (a call of the issue Read) and the decision itself (stock,
 * Catalog and Assortment answers). The verify Read asks no other module than the stock and Catalog it rests on: it never
 * calls Customer Context or Assortment, which the Cart verifies itself. Nothing is reserved.
 */

class AdminSql extends Context.Service<AdminSql, PgClient.PgClient>()('AvailabilityCartEvidenceTests/AdminSql') {}
const envPath = new URL('../../../../.env', import.meta.url).pathname;
const relations = defineRelations({ cartEvidenceBindings });

const uuid = (n: number) => `10000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const guestEvidence = 'ccc:guest-evidence:11111111-1111-4111-8111-111111111111';
const guestSession = 'ccc:guest-session:22222222-2222-4222-8222-222222222222';
const contextRef = `ccc:purchase:${'x'.repeat(40)}`;

/** One candidate decision (a Cart preparation unless another use is named) of `requested` units against `available` units. */
const cartInput = (available: string, requested: string, use: AvailabilityCandidateUse = 'CART_PREPARATION') =>
  cartInputOf(makeCurrentnessInput([available], requested), use);

const holders = {
  Counterparty: {
    kind: 'PRINCIPAL',
    principalId: uuid(3),
    purchasingSubject: { counterpartyResourceId: 'counterparty-1', kind: 'COUNTERPARTY' },
  },
  Guest: { continuity: { guestEvidenceRef: guestEvidence, guestSessionRef: guestSession }, kind: 'GUEST' },
  Retail: {
    kind: 'PRINCIPAL',
    principalId: uuid(2),
    purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
  },
} as const;
type HolderName = keyof typeof holders;

const contextOf = (
  holder: (typeof holders)[HolderName],
  digest: string,
  operation: 'PREPARE' | 'READ' = 'PREPARE',
  tenantId: string = scope.tenantId,
): AvailabilityPurchaseContext =>
  Schema.decodeUnknownSync(AvailabilityPurchaseContextSchema)({
    claim: {
      candidateDigest: digest,
      operation,
      purpose: 'PURCHASE',
      scope: {
        channelId: 'B2C',
        holder,
        marketId: cartMarketId,
        sellingLegalEntityId: seller,
        storefrontId: uuid(9),
        tenantId,
      },
    },
    contextRef,
  });

/** The instants of a context Customer Context verified: valid far beyond this test, whatever the clock says. */
const verifiedInstants = {
  evaluatedAt: '2026-12-22T00:00:00.000Z',
  validFrom: '2026-12-01T00:00:00.000Z',
  validTo: '2099-01-01T00:00:00.000Z',
} as const;

/** Customer Context as it verifies a context for exactly the claim it is asked about. */
const verifiedFor = (context: AvailabilityPurchaseContext): PurchasePurposeContextOutcome => {
  const { claim } = context;
  const { holder } = claim.scope;
  return Schema.decodeUnknownSync(PurchasePurposeContextOutcomeSchema)({
    _tag: 'PURCHASE_CONTEXT_VERIFIED',
    evidence: {
      candidateDigest: claim.candidateDigest,
      contextRef: context.contextRef,
      contextRevision: 'purchase-purpose.v1',
      currentness: verifiedInstants,
      operation: claim.operation,
      purpose: 'PURCHASE',
      scope: claim.scope,
      subjectAuthority:
        holder.kind === 'GUEST'
          ? { guestSessionRef: holder.continuity.guestSessionRef, kind: 'GUEST', revision: 1 }
          : {
              kind: 'PROFILE',
              permission: 'commerce.cart.prepare',
              principalId: holder.principalId,
              subjectResourceId: 'profile-1',
            },
    },
  });
};

/** Customer Context as the issue Read's one call reaches it: it verifies the claim, refuses it, or cannot answer. */
const verifierOf =
  (answer: 'REFUSED' | 'UNAVAILABLE' | 'VERIFIED' = 'VERIFIED'): PurchaseContextVerifyCall =>
  ({ contextRef: ref, request }) => {
    if (answer === 'UNAVAILABLE') {
      return Effect.succeed(Option.none());
    }
    if (answer === 'REFUSED') {
      return Effect.succeed(
        Option.some({ _tag: 'PURCHASE_CONTEXT_MISMATCH' as const, reason: 'CANDIDATE_MISMATCH' as const }),
      );
    }
    return Effect.succeed(Option.some(verifiedFor({ claim: request, contextRef: ref })));
  };

/** One decision over scripted owners: what the Read binds to the declared calls of the real owners. */
const decideWith =
  (input: AvailabilityEvaluationInput, owner = ownerOf(input)) =>
  (request: Parameters<typeof availabilityConsumerContractService>[0]) =>
    Effect.scoped(
      Effect.gen(function* decide() {
        const ports = yield* Layer.build(
          availabilityConsumerCurrentnessLive.pipe(Layer.provideMerge(Layer.succeed(AvailabilityConsumerOwner, owner))),
        );
        return yield* availabilityConsumerContractService(request, scope).pipe(Effect.provideContext(ports));
      }),
    );

const operational = (tenantId: string = scope.tenantId): OperationalScope => ({
  ...scope,
  tenantId,
  trustedStorefrontId: uuid(9),
});

/** The Cart (verifier) or the storefront edge (issue) acting for the storefront client of the request. */
const relayedBy = (appId: 'commerce-cart' | 'commerce-storefront-api', tenantId: string = scope.tenantId) =>
  trustVerifiedGatewayPrincipalContext({ ...operational(tenantId), authMethod: 'api_key' }, 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'test-build',
    principalId: uuid(40),
  });

/** The signed-in customer's own Commerce Portal first-hop session (no module acting for it): the admission Read's caller. */
const customerOf = (where: OperationalScope, principalId: string, appId?: string): OperationalScope => {
  const own = {
    ...where,
    authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
    authMethod: 'session' as const,
    principalId,
  };
  return appId === undefined
    ? own
    : trustVerifiedGatewayPrincipalContext(own, 'c'.repeat(64), undefined, {
        appId,
        buildMarker: 'test-build',
        principalId: uuid(40),
      });
};

/** The body of one owner transaction, with the trusted scope installed in the session first. */
const scopedBody =
  <A, E>(where: OperationalScope, body: (services: AvailabilityCartEvidenceTransaction) => Effect.Effect<A, E>) =>
  (transaction: Parameters<typeof installOperationalScope>[0]) =>
    installOperationalScope(transaction, where, defineDatabaseIdentityEnrollment([])).pipe(
      Effect.flatMap((executor) => body({ scope: where, transaction: executor })),
    );

const databaseOf = makeWithDefaults({ relations });
type Database = Effect.Success<typeof databaseOf>;
const transactionFacts = { operationAt: DateTime.makeUnsafe('2026-12-22T00:00:00.000Z'), sequence: 1 };

/** The Read lifecycle's transaction: this execution's own, on the request role, with the trusted scope installed. */
const transactionOf =
  (database: Database, where: OperationalScope): CurrentAvailabilityContext['transaction'] =>
  <A, E, R>(
    body: (services: AvailabilityCartEvidenceTransaction, facts: TransactionFacts) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | TransactionAborted, R> =>
    Effect.context<R>().pipe(
      Effect.flatMap((requirements) =>
        database
          .transaction(
            scopedBody(where, (services) => body(services, transactionFacts).pipe(Effect.provideContext(requirements))),
          )
          .pipe(Effect.mapError(() => new TransactionAborted({ reason: 'database_unavailable' }))),
      ),
    );

/** A Read's execution context over the real transaction; the Reads' own declared calls are never made by these tests. */
const readContextOf = (database: Database, where: OperationalScope, readKey: string) => ({
  access: {},
  call: () => Effect.die(`${readKey} called another module`),
  execution: {
    compositionRevision: 'test-composition',
    identity: { _tag: 'Request' as const, via: 'workload' as const },
    operationKey: readKey,
    owningModuleKey: 'commerce.availability',
  },
  readKey,
  scope: where,
  transaction: transactionOf(database, where),
});

/**
 * The issue Read's decision over the scripted owners, with the purchasing context Customer Context states for the holder
 * it verified (the Read's own owner, over Customer Context's published Read): no display context is opened.
 */
const decidedFor =
  (
    input: AvailabilityEvaluationInput,
    owner?: ReturnType<typeof ownerOf>,
    answer?: Parameters<typeof purposeReadOf>[1],
    seen: PurchasePurposePurchasingContextRequest[] = [],
  ) =>
  (asked: Parameters<ReturnType<typeof decideWith>>[0], verified: Option.Option<PurchasePurposeContextEvidence>) =>
    Effect.gen(function* decided() {
      const resolved = Ref.makeUnsafe(Option.none<typeof AvailabilityPurchasingContextSchema.Type>());
      const context = asked.purchaseContext;
      const stated =
        Option.isSome(verified) && context !== undefined
          ? yield* availabilityPurposeContextOwnerService(
              purposeReadOf(input, answer, seen),
              context,
              verified.value,
              operational(),
              resolved,
            )
              .resolve({ contextResolutionRef: asked.contextResolutionRef, scope: operational() })
              .pipe(Effect.option)
          : Option.none();
      const result = yield* decideWith(input, owner)(asked);
      return { result, snapshot: Option.isSome(stated) ? yield* Ref.get(resolved) : Option.none() };
    });

const harness = Effect.gen(function* makeHarness() {
  const pair = yield* loadDatabaseConnectionPair({ envPath });
  const clients = yield* Layer.build(
    Layer.merge(
      PgClient.layer({ maxConnections: 4, url: Redacted.make(pair.runtime.connectionString) }),
      Layer.effect(AdminSql, PgClient.makeClient({ url: Redacted.make(pair.admin.connectionString) })),
    ).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* databaseOf.pipe(Effect.provideContext(clients));
  const admin = Context.get(clients, AdminSql);
  /** The customer's own admission of this context's candidate, through the real admission Read. */
  const admit = (context: AvailabilityPurchaseContext, as: OperationalScope) =>
    runAdmitPurchaseCandidate(
      { candidateDigest: context.claim.candidateDigest, contextRef: context.contextRef },
      readContextOf(database, as, 'commerce.availability.api.admit-purchase-candidate'),
    );
  const prepare = (
    input: AvailabilityEvaluationInput,
    amounts: readonly string[],
    context: AvailabilityPurchaseContext,
    options: {
      /** Whether the signed-in holder admitted the candidate first (the edge does, on the customer's own session). */
      readonly admit?: boolean;
      readonly answer?: 'REFUSED' | 'UNAVAILABLE' | 'VERIFIED';
      readonly owner?: ReturnType<typeof ownerOf>;
      /** What Customer Context states of the holder's purchasing context. */
      readonly purpose?: Parameters<typeof purposeReadOf>[1];
      readonly seen?: PurchasePurposePurchasingContextRequest[];
      /** The candidate use asked about: a Cart preparation unless the checkout submission is named (#2148). */
      readonly use?: AvailabilityCandidateUse;
      readonly where?: OperationalScope;
    } = {},
  ) => {
    const where = options.where ?? relayedBy('commerce-storefront-api');
    const { holder } = context.claim.scope;
    const admission =
      options.admit === false || holder.kind === 'GUEST'
        ? Effect.void
        : admit(context, customerOf({ ...where, authMethod: 'api_key' }, holder.principalId));
    return admission
      .pipe(
        Effect.andThen(
          runCurrentAvailabilityOver(
            preparationRequest(input, amounts, context, options.use),
            readContextOf(database, where, 'commerce.availability.api.current-availability'),
            {
              decideOf: () => decidedFor(input, options.owner, options.purpose, options.seen),
              verifyContextOf: () => verifierOf(options.answer),
            },
          ),
        ),
      )
      .pipe(Effect.map(({ result }) => result));
  };
  const verify = (
    evidenceRef: string,
    context: AvailabilityPurchaseContext,
    now: AvailabilityEvaluationInput,
    options: {
      readonly digest?: string;
      readonly owner?: ReturnType<typeof ownerOf>;
      readonly where?: OperationalScope;
    } = {},
  ) => {
    const where = options.where ?? relayedBy('commerce-cart');
    return runVerifyCartAvailabilityEvidenceOver(
      {
        candidateDigest: options.digest ?? context.claim.candidateDigest,
        evidenceRef: Schema.decodeUnknownSync(Schema.String.check(Schema.isPattern(/^availability:cart:/u)))(
          evidenceRef,
        ),
        purchaseContext: context,
      },
      readContextOf(database, where, 'commerce.availability.api.verify-cart-availability-evidence'),
      (request) => decideWith(now, options.owner ?? ownerOf(now))(request),
    ).pipe(Effect.map(({ result }) => result));
  };
  const rows = admin<{
    readonly n: number;
  }>`select count(*)::int as n from availability.cart_evidence_bindings where tenant_id = ${scope.tenantId}`.pipe(
    Effect.map(([row]) => row?.n ?? 0),
  );
  const expire = (evidenceRef: string) =>
    admin.withTransaction(
      Effect.gen(function* rewriteValidity() {
        yield* admin`alter table availability.cart_evidence_bindings disable trigger user`;
        yield* admin`update availability.cart_evidence_bindings set issued_at = now() - interval '2 minutes', valid_until = now() - interval '1 minute' where cart_evidence_binding_id = ${evidenceRef.slice('availability:cart:'.length)}::uuid`;
        yield* admin`alter table availability.cart_evidence_bindings enable trigger user`;
      }),
    );
  return { admin, admit, database, expire, prepare, rows, verify };
});

const subjectKindOf = { Counterparty: 'COUNTERPARTY', Guest: 'GUEST', Retail: 'RETAIL_PROFILE' } as const;

const digestOf = (n: number) => n.toString(16).padStart(64, '0');

const prepareWithOutage = (
  h: Effect.Success<typeof harness>,
  input: AvailabilityEvaluationInput,
  context: AvailabilityPurchaseContext,
) =>
  h.prepare(input, ['1'], context, {
    owner: {
      ...ownerOf(input),
      readCurrent: () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'INVENTORY' })),
    },
  });

const admissionRows = (h: Effect.Success<typeof harness>) =>
  h.admin<{
    readonly n: number;
  }>`select count(*)::int as n from availability.purchase_admissions where tenant_id = ${scope.tenantId}`.pipe(
    Effect.map(([row]) => row?.n ?? 0),
  );

const mustRefuse = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.matchEffect({
      onFailure: (failure) => Effect.succeed(failure),
      onSuccess: () => Effect.die(new Error(`${label} was not refused`)),
    }),
  );

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  for (const name of ['Guest', 'Retail', 'Counterparty'] as const) {
    suite.effect(`binds the five acceptance rows through the issue and verify Reads for a ${name} (#1954)`, () =>
      Effect.gen(function* acceptanceRows() {
        const h = yield* harness;
        const context = contextOf(holders[name], digestOf(['Guest', 'Retail', 'Counterparty'].indexOf(name) + 1));
        const before = yield* h.rows;
        // 5 coverable, 4 held, +1: the whole 5 fits
        const fits = cartInput('5', '5');
        const fitting = yield* h.prepare(fits, ['4', '1'], context);
        expect(fitting.currentDecision.outcome).toBe('AVAILABLE');
        expect(fitting.currentDecision.useBoundary.kind).toBe('CART_PREPARATION');
        expect(fitting.cartEvidence).toMatchObject({ candidateDigest: context.claim.candidateDigest });
        // the binding keeps the purchasing context Customer Context stated for the holder, never a display context
        const [kept] = yield* h.admin<{
          readonly request: {
            readonly purchasingContext: {
              readonly contextVerification: { readonly request: { readonly actor: { readonly kind: string } } };
            };
          };
          readonly subject_kind: string;
        }>`select request, subject_kind from availability.cart_evidence_bindings where cart_evidence_binding_id = ${(fitting.cartEvidence?.evidenceRef ?? '').slice('availability:cart:'.length)}::uuid`;
        expect(kept?.request.purchasingContext.contextVerification.request.actor.kind).toBe(
          name === 'Guest' ? 'GUEST' : 'AUTHENTICATED_CUSTOMER',
        );
        expect(kept?.subject_kind).toBe(subjectKindOf[name]);
        const current = yield* h.verify(fitting.cartEvidence?.evidenceRef ?? '', context, fits);
        expect(current).toMatchObject({ outcome: 'AVAILABLE', status: 'CURRENT' });
        // 5 coverable, 4 held, +3: refused as 7 (the held 4 stays the Cart's), and the refusal is bound too
        const over = cartInput('5', '7');
        const refusing = yield* h.prepare(over, ['4', '3'], context);
        expect(refusing.currentDecision.outcome).toBe('UNAVAILABLE');
        expect(refusing.currentDecision.quantity.amount).toBe('7');
        expect(yield* h.verify(refusing.cartEvidence?.evidenceRef ?? '', context, over)).toMatchObject({
          outcome: 'UNAVAILABLE',
          status: 'CURRENT',
        });
        // 5 coverable, nothing held, +6: refused, no partial quantity is offered
        const first = cartInput('5', '6');
        const refusedFirst = yield* h.prepare(first, ['6'], context);
        expect(refusedFirst.currentDecision.outcome).toBe('UNAVAILABLE');
        expect(refusedFirst.currentDecision.quantity.amount).toBe('6');
        // stock cannot be verified, nothing held, +1: INDETERMINATE and nothing is bound, never a fabricated shortage
        const unknown = cartInput('5', '1');
        const unverifiable = yield* prepareWithOutage(h, unknown, context);
        expect(unverifiable.currentDecision.outcome).toBe('INDETERMINATE');
        expect(unverifiable.currentDecision.reasons).toEqual(['SOURCE_UNAVAILABLE']);
        expect(unverifiable.cartEvidence).toBeUndefined();
        // 2 coverable, 4 held, nothing added: the held 4 is kept and now known UNAVAILABLE, while the evidence that
        // said AVAILABLE at 5 no longer verifies against 2
        const held = cartInput('2', '4');
        const keptHeld = yield* h.prepare(held, ['4'], context);
        expect(keptHeld.currentDecision.outcome).toBe('UNAVAILABLE');
        expect(keptHeld.currentDecision.quantity.amount).toBe('4');
        expect(keptHeld.currentDecision.reservationProof).toBe('NOT_PROVIDED');
        const earlier = cartInput('5', '4');
        const wasFitting = yield* h.prepare(earlier, ['4'], context);
        expect(wasFitting.currentDecision.outcome).toBe('AVAILABLE');
        expect(yield* h.verify(wasFitting.cartEvidence?.evidenceRef ?? '', context, held)).toEqual({ status: 'STALE' });
        // five bindings were issued (the unverifiable row issued none) and no other row of any kind was written
        expect((yield* h.rows) - before).toBe(5);
      }),
    );
  }

  for (const name of ['Guest', 'Retail', 'Counterparty'] as const) {
    suite.effect(`binds and verifies a checkout submission for exactly its own use for a ${name} (#2148)`, () =>
      Effect.gen(function* checkoutSubmission() {
        const h = yield* harness;
        const context = contextOf(
          holders[name],
          digestOf(['Guest', 'Retail', 'Counterparty'].indexOf(name) + 41),
          'READ',
        );
        // Two independent occurrences of 3 against 5 coverable: the summed 6 is refused for the submission, and bound so.
        const over = cartInput('5', '6', 'CHECKOUT_SUBMISSION');
        const refused = yield* h.prepare(over, ['3', '3'], context, { use: 'CHECKOUT_SUBMISSION' });
        expect(refused.currentDecision).toMatchObject({
          authority: 'CURRENT_EXACT_USE',
          currentness: 'OWNER_VERIFIED_CURRENT',
          outcome: 'UNAVAILABLE',
          quantity: { amount: '6' },
          reservationProof: 'NOT_PROVIDED',
          useBoundary: { kind: 'CHECKOUT_SUBMISSION' },
        });
        expect(yield* h.verify(refused.cartEvidence?.evidenceRef ?? '', context, over)).toMatchObject({
          outcome: 'UNAVAILABLE',
          requestedUse: 'CHECKOUT_SUBMISSION',
          status: 'CURRENT',
        });
        // Corrected to 3 + 2: the summed 5 is AVAILABLE for the submission and the evidence states that use.
        const fits = cartInput('5', '5', 'CHECKOUT_SUBMISSION');
        const fitting = yield* h.prepare(fits, ['3', '2'], context, { use: 'CHECKOUT_SUBMISSION' });
        expect(fitting.currentDecision.outcome).toBe('AVAILABLE');
        expect(fitting.currentDecision.useBoundary.kind).toBe('CHECKOUT_SUBMISSION');
        const [kept] = yield* h.admin<{
          readonly request: { readonly preparation: { readonly requestedUse?: string } };
        }>`select request from availability.cart_evidence_bindings where cart_evidence_binding_id = ${(fitting.cartEvidence?.evidenceRef ?? '').slice('availability:cart:'.length)}::uuid`;
        expect(kept?.request.preparation.requestedUse).toBe('CHECKOUT_SUBMISSION');
        expect(yield* h.verify(fitting.cartEvidence?.evidenceRef ?? '', context, fits)).toMatchObject({
          outcome: 'AVAILABLE',
          quantity: { amount: '5' },
          requestedUse: 'CHECKOUT_SUBMISSION',
          status: 'CURRENT',
        });
        // The last unit gone before the submission: the earlier AVAILABLE no longer verifies, nothing was reserved.
        expect(
          yield* h.verify(fitting.cartEvidence?.evidenceRef ?? '', context, cartInput('4', '5', 'CHECKOUT_SUBMISSION')),
        ).toEqual({ status: 'STALE' });
        // A Cart preparation of the same candidate is evidence of the preparation only, and says so.
        const prepared = cartInput('5', '5');
        const preparation = yield* h.prepare(prepared, ['3', '2'], context);
        expect(yield* h.verify(preparation.cartEvidence?.evidenceRef ?? '', context, prepared)).toMatchObject({
          outcome: 'AVAILABLE',
          requestedUse: 'CART_PREPARATION',
          status: 'CURRENT',
        });
        // A source outage is INDETERMINATE for the submission and binds nothing: no shortage is made up.
        const outage = yield* h.prepare(fits, ['3', '2'], context, {
          owner: {
            ...ownerOf(fits),
            readCurrent: () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'INVENTORY' })),
          },
          use: 'CHECKOUT_SUBMISSION',
        });
        expect(outage.currentDecision.outcome).toBe('INDETERMINATE');
        expect(outage.cartEvidence).toBeUndefined();
      }),
    );
  }

  suite.effect(
    'refuses a reference of another candidate, operation, holder or Tenant and one that has ended (#1954)',
    () =>
      Effect.gen(function* bindingChecks() {
        const h = yield* harness;
        const input = cartInput('5', '5');
        const context = contextOf(holders.Retail, digestOf(1001));
        const issued = yield* h.prepare(input, ['4', '1'], context);
        const evidenceRef = issued.cartEvidence?.evidenceRef ?? '';
        expect(yield* h.verify(evidenceRef, context, input)).toMatchObject({ status: 'CURRENT' });
        // the Retail reference presented for another candidate
        const another = contextOf(holders.Retail, digestOf(1002));
        expect(yield* h.verify(evidenceRef, another, input)).toEqual({ reason: 'CANDIDATE', status: 'MISMATCH' });
        // the same candidate digest asked for another operation
        expect(yield* h.verify(evidenceRef, contextOf(holders.Retail, digestOf(1001), 'READ'), input)).toEqual({
          reason: 'OPERATION',
          status: 'MISMATCH',
        });
        // another context reference is another context digest: what was issued is not that context's
        const otherContext = yield* Schema.decodeUnknownEffect(AvailabilityPurchaseContextSchema)({
          claim: context.claim,
          contextRef: `ccc:purchase:${'y'.repeat(40)}`,
        });
        expect(yield* h.verify(evidenceRef, otherContext, input)).toEqual({ reason: 'CONTEXT', status: 'MISMATCH' });
        // a claim of another Storefront than the one the operation carries is refused before the binding is read
        const otherStorefront = yield* Schema.decodeUnknownEffect(AvailabilityPurchaseContextSchema)({
          claim: { ...context.claim, scope: { ...context.claim.scope, storefrontId: uuid(8) } },
          contextRef,
        });
        expect(yield* h.verify(evidenceRef, otherStorefront, input)).toEqual({ reason: 'CONTEXT', status: 'MISMATCH' });
        // a Counterparty Buyer, and a Guest, cannot use what was issued to the Retail Customer
        for (const stranger of [holders.Counterparty, holders.Guest]) {
          expect(yield* h.verify(evidenceRef, contextOf(stranger, digestOf(1001)), input)).toEqual({
            reason: 'SUBJECT',
            status: 'MISMATCH',
          });
        }
        // another Tenant sees nothing of it: row security hides the binding
        const otherTenant = uuid(77);
        const foreign = contextOf(holders.Retail, digestOf(1001), 'PREPARE', otherTenant);
        expect(
          yield* h.verify(evidenceRef, foreign, input, { where: relayedBy('commerce-cart', otherTenant) }),
        ).toMatchObject({
          status: 'MISMATCH',
        });
        // only the Cart, acting for the storefront client, verifies: the edge, a session and another module are refused first
        for (const refusedActor of [relayedBy('commerce-storefront-api'), operational()]) {
          const denied = yield* Effect.flip(h.verify(evidenceRef, context, input, { where: refusedActor }));
          expect(denied).toMatchObject({ code: 'read_permission_denied' });
        }
        // a reference nobody issued
        expect(yield* h.verify(`availability:cart:${randomUUID()}`, context, input)).toEqual({
          reason: 'CANDIDATE',
          status: 'MISMATCH',
        });
        // validity ended
        yield* h.expire(evidenceRef);
        expect(yield* h.verify(evidenceRef, context, input)).toEqual({ status: 'STALE' });
      }),
  );

  suite.effect(
    'no longer verifies when an owner proof changed, and is never CURRENT when an owner cannot answer (#1954)',
    () =>
      Effect.gen(function* ownerChanges() {
        const h = yield* harness;
        const input = cartInput('5', '5');
        const context = contextOf(holders.Guest, digestOf(2001));
        const issued = yield* h.prepare(input, ['4', '1'], context);
        const evidenceRef = issued.cartEvidence?.evidenceRef ?? '';
        // stock fell short of the same use: the known outcome changed
        expect(yield* h.verify(evidenceRef, context, cartInput('2', '5'))).toEqual({ status: 'STALE' });
        // stock cannot be asked: an outage, not a shortage
        expect(
          yield* h.verify(evidenceRef, context, input, {
            owner: {
              ...ownerOf(input),
              readCurrent: () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'INVENTORY' })),
            },
          }),
        ).toEqual({ status: 'UNAVAILABLE' });
        // Assortment's evidence no longer verifies: whatever it says, the reference is not CURRENT
        const assortmentGone = yield* h.verify(evidenceRef, context, input, {
          owner: {
            ...ownerOf(input),
            verify: () => Effect.fail(new AvailabilityOwnerEvidenceUnverifiable({ owner: 'ASSORTMENT' })),
          },
        });
        expect(assortmentGone.status).not.toBe('CURRENT');
      }),
  );

  suite.effect('binds nothing for an unverifiable purchase context and never answers AVAILABLE for it (#1954)', () =>
    Effect.gen(function* unverifiedContext() {
      const h = yield* harness;
      const input = cartInput('5', '1');
      const context = contextOf(holders.Counterparty, digestOf(3001));
      const before = yield* h.rows;
      // Customer Context cannot answer: the preparation is undecided and nothing is bound
      const undecided = yield* h
        .prepare(input, ['1'], context, {
          answer: 'UNAVAILABLE',
          owner: {
            ...ownerOf(input),
            // what production does: with no holder verified, no Assortment evidence can be relied on
            verify: () => Effect.fail(new AvailabilityOwnerEvidenceUnverifiable({ owner: 'ASSORTMENT' })),
          },
        })
        .pipe(Effect.result);
      expect(Result.isSuccess(undecided) ? undecided.success.cartEvidence : 'refused').toBeUndefined();
      // A context its owner refused is a refusal of the claim, never an undecided outage and never AVAILABLE
      const refused = yield* h.prepare(input, ['1'], context, { answer: 'REFUSED' }).pipe(Effect.result);
      expect(Result.isFailure(refused)).toBe(true);
      expect(yield* h.rows).toBe(before);
    }),
  );

  suite.effect('keeps the binding append-only and invisible to another Tenant for the runtime role (#1954)', () =>
    Effect.gen(function* appendOnly() {
      const h = yield* harness;
      const input = cartInput('5', '5');
      const issued = yield* h.prepare(input, ['5'], contextOf(holders.Retail, digestOf(4001)));
      const bindingId = (issued.cartEvidence?.evidenceRef ?? '').slice('availability:cart:'.length);
      const change = h.database.transaction((transaction) =>
        installOperationalScope(transaction, operational(), defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap((executor) =>
            executor
              .update(cartEvidenceBindings)
              .set({ outcome: 'UNAVAILABLE' })
              .where(eq(cartEvidenceBindings.cartEvidenceBindingId, bindingId)),
          ),
        ),
      );
      expect(yield* Effect.flip(change)).toBeDefined();
      const [row] = yield* h.admin<{
        readonly outcome: string;
      }>`select outcome from availability.cart_evidence_bindings where cart_evidence_binding_id = ${bindingId}::uuid`;
      expect(row?.outcome).toBe('AVAILABLE');
    }),
  );

  suite.effect('binds nothing when Customer Context states another holder or cannot state the context (#1954)', () =>
    Effect.gen(function* holderStatement() {
      const h = yield* harness;
      const input = cartInput('5', '5');
      const before = yield* h.rows;
      for (const name of ['Retail', 'Counterparty', 'Guest'] as const) {
        const context = contextOf(holders[name], digestOf(5001));
        const seen: PurchasePurposePurchasingContextRequest[] = [];
        // the context is asked of Customer Context by its claim, once to decide and not through a display reference
        const issued = yield* h.prepare(input, ['4', '1'], context, { seen });
        expect(issued.cartEvidence).toBeDefined();
        expect(seen).toStrictEqual([{ contextRef: context.contextRef, request: context.claim }]);
        // another holder stated for the verified context, a refusal and an outage each leave the answer unbound
        for (const purpose of ['OTHER_HOLDER', 'REFUSED', 'UNAVAILABLE'] as const) {
          const unbound = yield* h.prepare(input, ['4', '1'], context, { purpose });
          expect(unbound.cartEvidence).toBeUndefined();
        }
      }
      expect((yield* h.rows) - before).toBe(3);
    }),
  );

  suite.effect('decides a signed-in customer only after that customer admitted the candidate (E29 Q2)', () =>
    Effect.gen(function* admittedFirstHop() {
      const h = yield* harness;
      const input = cartInput('5', '5');
      const context = contextOf(holders.Retail, digestOf(4001));
      const holder = holders.Retail.principalId;
      const denied = { code: 'read_permission_denied' };
      // admissions outlive a run by up to their expiry, and the first claim below is that none exists
      yield* h.admin`delete from availability.purchase_admissions where tenant_id = ${scope.tenantId}`;

      // (b) no admission: refused before any decision, and no binding is written
      const before = yield* h.rows;
      expect(yield* mustRefuse('step1', h.prepare(input, ['4', '1'], context, { admit: false }))).toMatchObject(denied);
      expect(yield* h.rows).toBe(before);

      // (c) another customer's admission of the same candidate and context is not this holder's
      yield* h.admit(context, customerOf(operational(), uuid(99)));
      expect(yield* mustRefuse('step2', h.prepare(input, ['4', '1'], context, { admit: false }))).toMatchObject(denied);

      // (a) the holder's own admission: the workload's first hop answers and binds
      yield* h.admit(context, customerOf(operational(), holder));
      const answered = yield* h.prepare(input, ['4', '1'], context, { admit: false });
      expect(answered.currentDecision.outcome).toBe('AVAILABLE');
      expect(answered.cartEvidence).toMatchObject({ candidateDigest: context.claim.candidateDigest });

      // (d) another digest, another context reference, another Storefront and another company are other admissions
      const otherDigest = contextOf(holders.Retail, digestOf(4002));
      expect(yield* mustRefuse('step3', h.prepare(input, ['4', '1'], otherDigest, { admit: false }))).toMatchObject(
        denied,
      );
      const otherRef = yield* Schema.decodeUnknownEffect(AvailabilityPurchaseContextSchema)({
        claim: context.claim,
        contextRef: `ccc:purchase:${'w'.repeat(40)}`,
      });
      expect(yield* mustRefuse('step4', h.prepare(input, ['4', '1'], otherRef, { admit: false }))).toMatchObject(
        denied,
      );
      const elsewhere = { ...operational(), trustedStorefrontId: uuid(8) };
      const otherStorefront = yield* Schema.decodeUnknownEffect(AvailabilityPurchaseContextSchema)({
        claim: { ...context.claim, scope: { ...context.claim.scope, storefrontId: uuid(8) } },
        contextRef,
      });
      expect(
        yield* mustRefuse(
          'step5',
          h.prepare(input, ['4', '1'], otherStorefront, {
            admit: false,
            where: trustVerifiedGatewayPrincipalContext(
              { ...elsewhere, authMethod: 'api_key' },
              'c'.repeat(64),
              undefined,
              {
                appId: 'commerce-storefront-api',
                buildMarker: 'test-build',
                principalId: uuid(40),
              },
            ),
          }),
        ),
      ).toMatchObject(denied);
      const otherCompany = uuid(55);
      const otherCompanyContext = yield* Schema.decodeUnknownEffect(AvailabilityPurchaseContextSchema)({
        claim: { ...context.claim, scope: { ...context.claim.scope, sellingLegalEntityId: otherCompany } },
        contextRef,
      });
      expect(
        yield* mustRefuse(
          'step6',
          h.prepare(input, ['4', '1'], otherCompanyContext, {
            admit: false,
            where: trustVerifiedGatewayPrincipalContext(
              { ...operational(), authMethod: 'api_key', legalEntityId: otherCompany },
              'c'.repeat(64),
              undefined,
              { appId: 'commerce-storefront-api', buildMarker: 'test-build', principalId: uuid(40) },
            ),
          }),
        ),
      ).toMatchObject(denied);

      // (d) an expired admission is no admission; asking again moves the expiry of the one row
      const rows = yield* admissionRows(h);
      yield* h.admin`update availability.purchase_admissions set expires_at = now() - interval '1 second' where tenant_id = ${scope.tenantId}`;
      expect(yield* mustRefuse('step7', h.prepare(input, ['4', '1'], context, { admit: false }))).toMatchObject(denied);
      yield* h.admit(context, customerOf(operational(), holder));
      expect((yield* h.prepare(input, ['4', '1'], context, { admit: false })).currentDecision.outcome).toBe(
        'AVAILABLE',
      );
      expect(yield* admissionRows(h)).toBe(rows);

      // (e) the admission Read answers only the signed-in customer's own first hop, never a module acting for it
      for (const refusedScope of [
        relayedBy('commerce-storefront-api'),
        relayedBy('commerce-cart'),
        operational(),
        customerOf(operational(), holder, 'commerce-cart'),
        customerOf(operational(), holder, 'commerce-storefront-api'),
        { ...customerOf(operational(), holder), authenticationNamespaceId: 'ontos.staff.better-auth.v1' },
      ]) {
        expect(yield* mustRefuse('step8', h.admit(context, refusedScope))).toMatchObject(denied);
      }

      // (f) the workload Read on the customer's own session is refused, admitted or not
      expect(
        yield* mustRefuse(
          'step9',
          h.prepare(input, ['4', '1'], context, { admit: false, where: customerOf(operational(), holder) }),
        ),
      ).toMatchObject(denied);

      // (g) a Guest needs no admission and records none
      const guestRows = yield* admissionRows(h);
      const guest = yield* h.prepare(input, ['4', '1'], contextOf(holders.Guest, digestOf(4003)), { admit: false });
      expect(guest.currentDecision.outcome).toBe('AVAILABLE');
      expect(yield* admissionRows(h)).toBe(guestRows);
    }),
  );
});
