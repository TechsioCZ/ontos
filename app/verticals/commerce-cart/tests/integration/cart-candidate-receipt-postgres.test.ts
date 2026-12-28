import { randomUUID } from 'node:crypto';

import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import { candidateDigestOf, newOccurrenceIdsOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import { CartAdditionSchema, CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartPreWriteBase, CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartChangeCandidateMaterial, CartReadiness } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { defineDatabaseIdentityEnrollment, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Clock, ConfigProvider, Context, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { carts, cartRevisions, populationCartHeads } from '../../src/database/schema.ts';
import type { CartChange } from '../../src/services/cart-candidate.ts';
import {
  catalogEntryKey,
  sealCartCandidateReceipt,
  openCartCandidateReceipt,
} from '../../src/services/cart-candidate-receipt.ts';
import type { CartCandidateAnswers } from '../../src/services/cart-candidate-receipt.ts';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { verifyPurchaseCandidate } from '../../src/services/cart-candidate-verification.service.ts';
import type { CandidateOwnerCalls } from '../../src/services/cart-candidate-verification.service.ts';
import type { CartCustomerChangeService } from '../../src/services/cart-customer-change.service.ts';
import {
  cartOwnerAuthorizationOverlay,
  customerCartChangeOwnerFacts,
} from '../../src/policies/cart-draft-authority.policy.ts';
import { liveCartOwnerPorts, makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartPopulationService } from '../../src/services/cart-population.service.ts';
import { answered, contextRef, pricedTermsOf, readyAnswer, verdict } from '../support/cart-owner-fixtures.ts';
import { TERMS_REF, ownerEvidenceOf, scriptedOwners } from '../support/cart-owner-wire.ts';
import type { OwnerModes, OwnerWorld, PricingNow } from '../support/cart-owner-wire.ts';
import type { VerifyChangeCandidateRequest } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import { cartCandidateStateService } from '../../src/services/cart-candidate-state.service.ts';

/*
 * E29 AD-1 (ADR-0041) against a real PostgreSQL with the owner schema, RLS and the runtime role: the customer's write
 * Action decides on the sealed candidate receipt alone. Its own owner ports are the production ones (every owner
 * unavailable), so what is written below is written only because a valid receipt said the owners verified it.
 */

class AdminSql extends Context.Service<AdminSql, PgClient.PgClient>()('CartCandidateReceiptTests/AdminSql') {}
const envPath = new URL('../../../../.env', import.meta.url).pathname;
const runtimeClientLive = Layer.unwrap(
  loadDatabaseConnectionPair({ envPath }).pipe(
    Effect.map((pair) => PgClient.layer({ maxConnections: 8, url: Redacted.make(pair.runtime.connectionString) })),
  ),
);
const adminClientLive = Layer.effect(
  AdminSql,
  loadDatabaseConnectionPair({ envPath }).pipe(
    Effect.flatMap((pair) => PgClient.makeClient({ url: Redacted.make(pair.admin.connectionString) })),
  ),
);
const testLive = Layer.mergeAll(runtimeClientLive, adminClientLive, NodeCrypto.layer).pipe(
  Layer.provide(Reactivity.layer),
);

const keyBytes = new Uint8Array(32).fill(5);
const key = Redacted.make(keyBytes);
const withKey = ConfigProvider.fromUnknown({
  ONTOS_CART_CANDIDATE_RECEIPT_KEY: Buffer.from(keyBytes).toString('base64'),
});
const withoutKey = ConfigProvider.fromUnknown({});
const principalA = '20000000-0000-4000-8000-0000000000a1';
const principalB = '20000000-0000-4000-8000-0000000000b2';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const marketId = '60000000-0000-4000-8000-000000000001';
const storefrontId = '70000000-0000-4000-8000-000000000001';
const productId = '55555555-5555-4555-8555-555555555555';
const unitId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const noCart: CartPreWriteBase = { kind: 'NO_OPEN_CART' };
const relations = defineRelations({ cartRevisions, carts, populationCartHeads });
const decodeSelection = Schema.decodeUnknownSync(CatalogSelectionSchema);
const decodeUnit = Schema.decodeUnknownSync(ProductUnitRefSchema);
const decodeAddition = Schema.decodeUnknownSync(CartAdditionSchema);
const decodeScope = Schema.decodeUnknownSync(CartScopeSchema);
const variant = (n: number) => `66666666-6666-4666-8666-${n.toString().padStart(12, '0')}`;

const currentVerdicts = (owner: 'ASSORTMENT' | 'AVAILABILITY' | 'QUANTITY_RESOLUTION', ids: readonly string[]) =>
  answered(ids.map((id) => verdict(owner, id, 'CURRENT')));

/** What every owner answered for these occurrence identities: all current, at one price. */
const ownerAnswers = Effect.fn('receiptHarness.ownerAnswers')(function* answersFor(
  picked: CatalogSelection,
  amount: string,
  ids: readonly string[],
) {
  return {
    assortment: currentVerdicts('ASSORTMENT', ids),
    availability: currentVerdicts('AVAILABILITY', ids),
    catalog: [{ answer: readyAnswer(picked, amount), key: yield* catalogEntryKey(amount, picked) }],
    disclosure: 'CONTENT',
    pricing: {
      coveredOccurrenceIds: ids,
      currencyCode: 'CZK',
      merchandiseTax: 'VERIFIED',
      status: 'PRICED',
      terms: pricedTermsOf(ids),
    },
    quantityResolution: currentVerdicts('QUANTITY_RESOLUTION', ids),
  } satisfies CartCandidateAnswers;
});

const productionService = (operational: OperationalScope) => (executor: Parameters<typeof cartPopulationService>[0]) =>
  makeCartCustomerChange({ portsFor: liveCartOwnerPorts, scope: operational, transaction: executor });

/** The open Cart the verification judges a candidate against, read by the Cart's own population service. */
const heldIn =
  (operational: OperationalScope, scope: CartScope) => (executor: Parameters<typeof cartPopulationService>[0]) =>
    cartPopulationService(executor, operational).pipe(
      Effect.flatMap((service) => service.readOpenCart(scope)),
      Effect.map(Option.getOrUndefined),
    );

const harness = () =>
  Effect.gen(function* makeReceiptHarness() {
    const database = yield* makeWithDefaults({ relations });
    const admin = yield* AdminSql;
    const tenantId = randomUUID();
    const ref = (resourceType: string, resourceId: string) => ({
      moduleId: 'commerce.catalog',
      resourceId,
      resourceType,
      tenantId,
    });
    const selection = (variantId: string) =>
      decodeSelection({
        productRef: ref('commerce.catalog.product', productId),
        variantRef: ref('commerce.catalog.variant', variantId),
      });
    const addition = (variantId: string, amount: string) =>
      decodeAddition({
        quantity: { amount, unitRef: decodeUnit(ref('commerce.catalog.product-unit', unitId)) },
        selection: selection(variantId),
      });
    const operationScope = (principalId: string): OperationalScope => ({
      authContextRef: 'cart-receipt-test',
      authMethod: 'session',
      correlationId: 'cart-receipt-test',
      legalEntityId,
      principalId,
      tenantId,
      trustedStorefrontId: storefrontId,
    });
    const principalScope = (principalId: string): CartScope =>
      decodeScope({
        channelId: 'B2C',
        holder: {
          kind: 'PRINCIPAL',
          principalId,
          purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: `profile-${principalId}` },
        },
        marketId,
        sellingLegalEntityId: legalEntityId,
        storefrontId,
        tenantId,
      });
    const inService = <Value, Failure, Requirements>(
      actor: string,
      run: (
        service: Effect.Success<ReturnType<typeof makeCartCustomerChange>>,
      ) => Effect.Effect<Value, Failure, Requirements>,
    ) => {
      const operational = operationScope(actor);
      return database.transaction((transaction) =>
        installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap(productionService(operational)),
          Effect.flatMap(run),
        ),
      );
    };
    const initialize = database.transaction((transaction) => {
      const operational = operationScope(principalA);
      const { legalEntityId: _company, ...withoutCompany } = operational;
      return installOperationalScope(transaction, withoutCompany, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => cartPopulationService(executor, withoutCompany)),
        Effect.flatMap((service) => service.initialize(randomUUID())),
      );
    });
    /** The receipt the Cart would seal after its owners verified an addition: every owner answered for these ids. */
    const additionReceipt = Effect.fn('receiptHarness.additionReceipt')(function* sealAddition(
      scope: CartScope,
      base: CartPreWriteBase,
      variantNumber: number,
      amount: string,
      overrides: {
        readonly notAfter?: number;
        readonly operation?: 'PREPARE' | 'READ';
      } = {},
    ) {
      const change: CartChange = { additions: [addition(variant(variantNumber), amount)], kind: 'ADD' };
      const material = {
        base,
        change,
        operation: overrides.operation ?? 'PREPARE',
        scope,
        version: 'cart-change-candidate.v1',
      } as const satisfies CartChangeCandidateMaterial;
      const digest = yield* candidateDigestOf(material);
      const ids = yield* newOccurrenceIdsOf(digest, 1);
      const picked = selection(variant(variantNumber));
      const answers = yield* ownerAnswers(picked, amount, ids);
      const sealed = yield* sealCartCandidateReceipt(
        key,
        { sellingLegalEntityId: legalEntityId, storefrontId, tenantId },
        {
          answers,
          contextRef,
          digest,
          notAfter: overrides.notAfter,
          operation: overrides.operation ?? 'PREPARE',
        },
      );
      return { change, ids, receipt: sealed.candidateReceipt };
    });
    const submit = (
      actor: string,
      scope: CartScope,
      base: CartPreWriteBase,
      change: CartChange,
      receipt: string,
      invocation: string = randomUUID(),
      provider: ConfigProvider.ConfigProvider = withKey,
    ) =>
      inService(actor, (service) =>
        service.submit({ base, candidateReceipt: receipt, contextRef, scope }, change, invocation, 'rev-1'),
      ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider));
    /** The same write with no receipt: the production owner ports alone, every owner unavailable. */
    const submitBare = (
      actor: string,
      scope: CartScope,
      base: CartPreWriteBase,
      change: CartChange,
      invocation: string = randomUUID(),
    ) =>
      inService(actor, (service) => service.submit({ base, contextRef, scope }, change, invocation, 'rev-1')).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, withKey),
      );
    /** Runs in the scoped transaction of one actor, as the owner overlay of the Core does for a replay. */
    const inExecutor = <Value, Failure, Requirements>(
      actor: string,
      run: (
        executor: Parameters<typeof cartPopulationService>[0],
        operational: OperationalScope,
      ) => Effect.Effect<Value, Failure, Requirements>,
    ) => {
      const operational = operationScope(actor);
      const runIn = (executor: Parameters<typeof cartPopulationService>[0]) => run(executor, operational);
      return database.transaction((transaction) =>
        installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap(runIn),
        ),
      );
    };
    /** The Cart read as an owner Read the edge calls: under the receipt it presents, for the revision it states. */
    const read = (actor: string, request: Parameters<CartCustomerChangeService['read']>[0]) =>
      inService(actor, (service) => service.read(request, 'rev-1')).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, withKey),
      );
    const confirmPrice = (
      actor: string,
      request: Parameters<CartCustomerChangeService['confirmPrice']>[0],
      termsRef: string,
    ) =>
      inService(actor, (service) => service.confirmPrice(request, { termsRef }, randomUUID(), 'rev-1')).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, withKey),
      );
    const held = (actor: string, scope: CartScope) => {
      const operational = operationScope(actor);
      return database.transaction((transaction) =>
        installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap(heldIn(operational, scope)),
        ),
      );
    };
    const counts = Effect.gen(function* countRows() {
      const [cartCount] = yield* admin<{
        readonly n: number;
      }>`select count(*)::int as n from commerce_cart.carts where tenant_id = ${tenantId}`;
      const [revisions] = yield* admin<{
        readonly n: number;
      }>`select count(*)::int as n from commerce_cart.cart_revisions where tenant_id = ${tenantId}`;
      return { carts: cartCount?.n ?? -1, revisions: revisions?.n ?? -1 };
    });
    const entryIds = (cartId: string) =>
      admin<{
        readonly selection_id: string;
      }>`select selection_id from commerce_cart.cart_revision_selections where tenant_id = ${tenantId} and cart_id = ${cartId}`;
    const unit = decodeUnit(ref('commerce.catalog.product-unit', unitId));
    return {
      addition,
      additionReceipt,
      confirmPrice,
      counts,
      entryIds,
      held,
      inExecutor,
      initialize,
      principalScope,
      read,
      selection,
      submit,
      submitBare,
      tenantId,
      unit,
    };
  });

it.live('writes the first addition on a valid receipt with the occurrence identity the receipt was sealed for', () =>
  Effect.gen(function* validReceipt() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    const sealed = yield* h.additionReceipt(scope, noCart, 1, '2');
    const ack = yield* h.submit(principalA, scope, noCart, sealed.change, sealed.receipt);
    expect(ack).toMatchObject({ outcome: 'CREATED', revision: 1 });
    expect(yield* h.counts).toEqual({ carts: 1, revisions: 1 });
    const stored = yield* h.entryIds(ack.cartRef.resourceId);
    expect(stored.map(({ selection_id }) => selection_id)).toEqual(sealed.ids);
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('writes nothing without a receipt, and nothing on a receipt of another holder, change, operation or base', () =>
  Effect.gen(function* refusedReceipts() {
    const h = yield* harness();
    yield* h.initialize;
    const holderA = h.principalScope(principalA);
    const holderB = h.principalScope(principalB);
    const sealed = yield* h.additionReceipt(holderA, noCart, 1, '2');
    const refuse = (
      actor: string,
      scope: CartScope,
      change: CartChange,
      receipt: string,
      base: CartPreWriteBase = noCart,
    ) => h.submit(actor, scope, base, change, receipt).pipe(Effect.flip);
    // No receipt: every owner of the production ports is unavailable.
    expect(yield* h.submitBare(principalA, holderA, noCart, sealed.change).pipe(Effect.flip)).toMatchObject({
      code: 'cart_authority_unavailable',
    });
    // The receipt of holder A presented in holder B's own Action.
    expect(yield* refuse(principalB, holderB, sealed.change, sealed.receipt)).toMatchObject({
      code: 'cart_authority_unavailable',
    });
    // Another change under the same receipt.
    const otherChange: CartChange = { additions: [h.addition(variant(1), '3')], kind: 'ADD' };
    expect(yield* refuse(principalA, holderA, otherChange, sealed.receipt)).toMatchObject({
      code: 'cart_authority_unavailable',
    });
    // A READ receipt for the same candidate is no PREPARE receipt.
    const readReceipt = yield* h.additionReceipt(holderA, noCart, 1, '2', { operation: 'READ' });
    expect(yield* refuse(principalA, holderA, sealed.change, readReceipt.receipt)).toMatchObject({
      code: 'cart_authority_unavailable',
    });
    // Another base revision: the first receipt was sealed for no Cart.
    expect(yield* h.counts).toEqual({ carts: 0, revisions: 0 });
    const ack = yield* h.submit(principalA, holderA, noCart, sealed.change, sealed.receipt);
    const moved = yield* refuse(principalA, holderA, sealed.change, sealed.receipt, {
      cartRef: ack.cartRef,
      kind: 'OPEN_CART',
      revision: ack.revision,
    });
    expect(moved).toMatchObject({ code: 'cart_authority_unavailable' });
    expect(yield* h.counts).toEqual({ carts: 1, revisions: 1 });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live(
  'refuses a write that states another Storefront than the one Shell proved for the acting application (#1972)',
  () =>
    Effect.gen(function* storefrontMustBeTheTrustedOne() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const foreign: CartScope = { ...scope, storefrontId: '70000000-0000-4000-8000-000000000002' };
      const sealed = yield* h.additionReceipt(foreign, noCart, 1, '2');
      const refused = yield* h.submit(principalA, foreign, noCart, sealed.change, sealed.receipt).pipe(Effect.flip);
      expect(refused).toMatchObject({ code: 'cart_authority_denied' });
      expect(yield* h.counts).toEqual({ carts: 0, revisions: 0 });
      // The Storefront the application is proven for writes as before.
      const own = yield* h.additionReceipt(scope, noCart, 1, '3');
      expect(yield* h.submit(principalA, scope, noCart, own.change, own.receipt)).toMatchObject({ outcome: 'CREATED' });
    }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('writes nothing on an expired receipt or when the deployment has no receipt key', () =>
  Effect.gen(function* expiredOrKeyless() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    const soon = yield* h.additionReceipt(scope, noCart, 1, '2', { notAfter: (yield* Clock.currentTimeMillis) + 150 });
    const fresh = yield* h.additionReceipt(scope, noCart, 2, '1');
    expect(
      yield* h
        .submit(principalA, scope, noCart, fresh.change, fresh.receipt, randomUUID(), withoutKey)
        .pipe(Effect.flip),
    ).toMatchObject({
      code: 'cart_authority_unavailable',
    });
    yield* Effect.sleep('300 millis');
    expect(yield* h.submit(principalA, scope, noCart, soon.change, soon.receipt).pipe(Effect.flip)).toMatchObject({
      code: 'cart_authority_unavailable',
    });
    expect(yield* h.counts).toEqual({ carts: 0, revisions: 0 });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('answers a retried invocation only with a valid receipt again', () =>
  Effect.gen(function* replayNeedsReceipt() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    const sealed = yield* h.additionReceipt(scope, noCart, 1, '2');
    const invocation = randomUUID();
    const first = yield* h.submit(principalA, scope, noCart, sealed.change, sealed.receipt, invocation);
    expect(first).toMatchObject({ outcome: 'CREATED' });
    // The same invocation with no receipt gets no stored reply.
    const bare = yield* h.submitBare(principalA, scope, noCart, sealed.change, invocation).pipe(Effect.flip);
    expect(bare).toMatchObject({ code: 'cart_authority_unavailable' });
    // With the valid receipt it is the same effect, not a second Cart.
    const replay = yield* h.submit(principalA, scope, noCart, sealed.change, sealed.receipt, invocation);
    expect(replay).toEqual(first);
    expect(yield* h.counts).toEqual({ carts: 1, revisions: 1 });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('answers a retry sent after the context window with a new receipt for the Cart the first send created', () =>
  Effect.gen(function* retryAcrossTheWindow() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    const sealed = yield* h.additionReceipt(scope, noCart, 1, '2');
    const invocation = randomUUID();
    const first = yield* h.submit(principalA, scope, noCart, sealed.change, sealed.receipt, invocation);
    expect(first).toMatchObject({ outcome: 'CREATED', revision: 1 });
    // The retry is verified afresh: the Cart it now reads is at revision 1, and the owners judged that candidate.
    const heldBase: CartPreWriteBase = { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision };
    const again = yield* h.additionReceipt(scope, heldBase, 1, '2');
    const retried = yield* h.submit(principalA, scope, heldBase, again.change, again.receipt, invocation);
    // It is the same effect: no second revision, and no second Cart.
    expect(retried).toEqual(first);
    expect(yield* h.counts).toEqual({ carts: 1, revisions: 1 });
    // A receipt that does not open still gets no stored reply, whatever the key.
    const refused = yield* h.submitBare(principalA, scope, heldBase, again.change, invocation).pipe(Effect.flip);
    expect(refused).toMatchObject({ code: 'cart_authority_unavailable' });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('judges the replay of a stored reply on the receipt of the retry, in production, and on no other (#1973)', () =>
  Effect.gen(function* replayAuthorizationOnReceipt() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    const sealed = yield* h.additionReceipt(scope, noCart, 1, '2');
    const first = yield* h.submit(principalA, scope, noCart, sealed.change, sealed.receipt);
    const heldBase: CartPreWriteBase = { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision };
    const retry = yield* h.additionReceipt(scope, heldBase, 1, '2');
    const stated = { base: heldBase, contextRef, scope };
    const decide = (actor: string, receipt: string | null, provider = withKey) =>
      h
        .inExecutor(
          actor,
          (executor, operational) =>
            cartOwnerAuthorizationOverlay.authorizeReplay?.(executor, {
              capabilityKey: 'commerce.cart.cart-item.add',
              operation: 'action',
              operationAt: DateTime.makeUnsafe('2026-12-22T10:00:00.000Z'),
              operationKey: 'commerce.cart.add-cart-item',
              ownerFacts: customerCartChangeOwnerFacts(
                receipt === null ? stated : { ...stated, candidateReceipt: receipt },
                () => retry.change,
              ),
              owningModuleKey: 'commerce.cart',
              scope: operational,
              targets: [],
            }) ?? Effect.succeed('allowed' as const),
        )
        .pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider));
    // The retry's own receipt, sealed after the first send's window ended, authorizes the replay of the stored reply.
    expect(yield* decide(principalA, retry.receipt)).toBe('allowed');
    // The first send's receipt is another candidate's, and a replay with none cannot be judged by the production port.
    expect(yield* decide(principalA, sealed.receipt)).toBe('denied');
    expect(yield* decide(principalA, null)).toBe('unavailable');
    // No key, no verification: the replay waits, it is never allowed.
    expect(yield* decide(principalA, retry.receipt, withoutKey)).toBe('unavailable');
    // Another Principal never reaches the holder's recorded effect.
    expect(yield* decide(principalB, retry.receipt)).toBe('denied');
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('removes an occurrence on a context-only receipt while every other owner is unavailable', () =>
  Effect.gen(function* removalNeedsOnlyAuthority() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    const sealed = yield* h.additionReceipt(scope, noCart, 1, '2');
    const added = yield* h.submit(principalA, scope, noCart, sealed.change, sealed.receipt);
    const [occurrenceId] = sealed.ids;
    const base: CartPreWriteBase = { cartRef: added.cartRef, kind: 'OPEN_CART', revision: added.revision };
    const change: CartChange = { kind: 'REMOVE', occurrenceId: occurrenceId ?? '' };
    const digest = yield* candidateDigestOf({
      base,
      change,
      operation: 'PREPARE',
      scope,
      version: 'cart-change-candidate.v1',
    });
    const contextOnly = yield* sealCartCandidateReceipt(
      key,
      { sellingLegalEntityId: legalEntityId, storefrontId, tenantId: h.tenantId },
      { answers: { catalog: [], disclosure: 'CONTENT' }, contextRef, digest, operation: 'PREPARE' },
    );
    const removed = yield* h.submit(principalA, scope, base, change, contextOnly.candidateReceipt);
    expect(removed).toMatchObject({ outcome: 'EMPTIED', revision: 2 });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

/** The Customer Context answer for a purchase-purpose context issued to one profile, scripted at the port boundary. */
const contextCallsFor =
  (principalId: string): CandidateOwnerCalls['context'] =>
  (verifyRequest) =>
    Effect.succeed({
      _tag: 'Ok',
      value: {
        _tag: 'PURCHASE_CONTEXT_VERIFIED',
        evidence: {
          candidateDigest: verifyRequest.request.candidateDigest,
          contextRef: verifyRequest.contextRef,
          contextRevision: 'purchase-purpose.v1',
          currentness: {
            evaluatedAt: '2026-12-22T10:00:00.000Z',
            validFrom: '2026-12-22T10:00:00.000Z',
            validTo: '2999-12-31T00:00:00.000Z',
          },
          operation: verifyRequest.request.operation,
          purpose: 'PURCHASE',
          scope: verifyRequest.request.scope,
          subjectAuthority: {
            kind: 'PROFILE',
            permission: 'retail.cart.read',
            principalId,
            subjectResourceId: `profile-${principalId}`,
          },
        },
      },
    });
const unavailableCall = () => Effect.succeed({ _tag: 'Unavailable', reason: 'test', retryable: true } as const);
const scriptedCalls = (context: CandidateOwnerCalls['context']): CandidateOwnerCalls => ({
  assortment: unavailableCall,
  availability: unavailableCall,
  catalog: unavailableCall,
  context,
  currency: unavailableCall,
  paymentTerms: unavailableCall,
  pricing: unavailableCall,
  quantity: unavailableCall,
  tax: unavailableCall,
});

it.live(
  'writes a removal on the receipt the verification service sealed, and on no other holder, change or replay without it',
  () =>
    Effect.gen(function* serviceSealedReceipt() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const sealed = yield* h.additionReceipt(scope, noCart, 1, '2');
      const added = yield* h.submit(principalA, scope, noCart, sealed.change, sealed.receipt);
      const base: CartPreWriteBase = { cartRef: added.cartRef, kind: 'OPEN_CART', revision: added.revision };
      const change: CartChange = { kind: 'REMOVE', occurrenceId: sealed.ids[0] ?? '' };
      const asked = { base, change, contextRef, operation: 'PREPARE', ownerEvidence: {}, scope } as const;
      // The context owner verified another holder: no receipt exists for this candidate.
      expect(
        yield* verifyPurchaseCandidate({
          calls: scriptedCalls(contextCallsFor(principalB)),
          key,
          request: asked,
          state: {},
        }),
      ).toEqual({ owner: 'PURCHASING_CONTEXT', status: 'REJECTED' });
      const verified = yield* verifyPurchaseCandidate({
        calls: scriptedCalls(contextCallsFor(principalA)),
        key,
        request: asked,
        state: {},
      });
      const candidateReceipt =
        verified.status === 'VERIFIED'
          ? verified.candidateReceipt
          : yield* Effect.die('The own context of the holder must verify the removal');
      // Another holder's Action cannot use it, and neither can another change on the same base.
      expect(
        yield* h.submit(principalB, h.principalScope(principalB), base, change, candidateReceipt).pipe(Effect.flip),
      ).toMatchObject({ code: 'cart_authority_unavailable' });
      const otherChange: CartChange = { kind: 'REMOVE', occurrenceId: '99999999-9999-4999-8999-0000000000ff' };
      expect(yield* h.submit(principalA, scope, base, otherChange, candidateReceipt).pipe(Effect.flip)).toMatchObject({
        code: 'cart_authority_unavailable',
      });
      const invocation = randomUUID();
      const removed = yield* h.submit(principalA, scope, base, change, candidateReceipt, invocation);
      expect(removed).toMatchObject({ outcome: 'EMPTIED', revision: 2 });
      // The retried invocation is answered only with the receipt again.
      expect(yield* h.submitBare(principalA, scope, base, change, invocation).pipe(Effect.flip)).toMatchObject({
        code: 'cart_authority_unavailable',
      });
      expect(yield* h.submit(principalA, scope, base, change, candidateReceipt, invocation)).toEqual(removed);
    }).pipe(Effect.provide(testLive), Effect.scoped),
);

/*
 * W2: the read of an open Cart. The first read states no open Cart (it has yet to learn the revision) and is fenced by
 * no state; the verified read states the held revision. Each is opened only by the receipt the Cart verified for that
 * very candidate, and a revision that is no longer the held one shows nothing.
 */
const readReceiptFor = Effect.fn('readHarness.receipt')(function* sealRead(
  h: Effect.Success<ReturnType<typeof harness>>,
  scope: CartScope,
  base: CartPreWriteBase,
  principalId: string,
) {
  const held = yield* h.held(principalId, scope);
  return yield* verifyPurchaseCandidate({
    calls: scriptedCalls(contextCallsFor(principalId)),
    key,
    request: { base, change: { kind: 'READ' }, contextRef, operation: 'READ', ownerEvidence: {}, scope },
    state: held === undefined ? {} : { held },
  });
});

it.live('reads an open Cart under a receipt of the held revision, and of the first read that learns it', () =>
  Effect.gen(function* readsOpenCart() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    const sealed = yield* h.additionReceipt(scope, noCart, 1, '2');
    const added = yield* h.submit(principalA, scope, noCart, sealed.change, sealed.receipt);
    const heldBase: CartPreWriteBase = { cartRef: added.cartRef, kind: 'OPEN_CART', revision: added.revision };
    const readWith = (base: CartPreWriteBase | undefined, candidateReceipt: string) => {
      const request = { candidateReceipt, contextRef, scope };
      return h.read(principalA, base === undefined ? request : { ...request, base });
    };
    const receiptOf = (answer: Effect.Success<ReturnType<typeof readReceiptFor>>) =>
      answer.status === 'VERIFIED' ? Effect.succeed(answer.candidateReceipt) : Effect.die('The READ must verify');
    // The first read: no open Cart is stated, nothing is judged, and the Cart it shows is the one that is held.
    const discovery = yield* receiptOf(yield* readReceiptFor(h, scope, noCart, principalA));
    expect(yield* readWith(undefined, discovery)).toMatchObject({ revision: added.revision, state: 'OPEN_CART' });
    // The verified read states the held revision, which the Cart verified against its own state.
    const verified = yield* receiptOf(yield* readReceiptFor(h, scope, heldBase, principalA));
    expect(yield* readWith(heldBase, verified)).toMatchObject({ revision: added.revision, state: 'OPEN_CART' });
    // A receipt of one candidate opens no read of the other: the base is part of what was verified.
    expect(yield* readWith(undefined, verified).pipe(Effect.flip)).toMatchObject({
      code: 'cart_authority_unavailable',
    });
    expect(yield* readWith(heldBase, discovery).pipe(Effect.flip)).toMatchObject({
      code: 'cart_authority_unavailable',
    });
    // A revision that is not the held one is a conflict at the verification and shows nothing at the read.
    const moved: CartPreWriteBase = { ...heldBase, revision: added.revision + 1 };
    expect(yield* readReceiptFor(h, scope, moved, principalA)).toEqual({ status: 'CONFLICT' });
    const forged = yield* h.additionReceipt(scope, moved, 1, '2').pipe(Effect.map(({ receipt }) => receipt));
    expect(yield* readWith(moved, forged).pipe(Effect.flip)).toMatchObject({ code: 'cart_authority_unavailable' });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

/*
 * E29 G3: the add path through the REAL verification and the REAL write Action, with every owner scripted only at its
 * published-client boundary. A receipt exists only when every owner the Cart needs answered CURRENT for this candidate
 * and this holder; one that did not stops the add with the typed refusal and nothing is written.
 */
const askedBinding = (tenantId: string) => ({ sellingLegalEntityId: legalEntityId, storefrontId, tenantId });

const verifyAddition = Effect.fn('consumptionHarness.verifyAddition')(function* verifyAdd(
  h: Effect.Success<ReturnType<typeof harness>>,
  scope: CartScope,
  modes: OwnerModes,
  amount = '2',
) {
  const change: CartChange = { additions: [h.addition(variant(1), amount)], kind: 'ADD' };
  const material = {
    base: noCart,
    change,
    operation: 'PREPARE',
    scope,
    version: 'cart-change-candidate.v1',
  } as const satisfies CartChangeCandidateMaterial;
  const candidateDigest = yield* candidateDigestOf(material);
  const ids = yield* newOccurrenceIdsOf(candidateDigest, 1);
  const holder = scope.holder.kind === 'PRINCIPAL' ? scope.holder : undefined;
  if (holder === undefined || holder.purchasingSubject.kind !== 'RETAIL_PROFILE') {
    return yield* Effect.die('The scenarios hold a signed-in retail holder');
  }
  const world: OwnerWorld = {
    amount,
    candidateDigest,
    contextRef,
    ids,
    marketId,
    principalId: holder.principalId,
    profileResourceId: holder.purchasingSubject.profileResourceId,
    scope,
    selection: h.selection(variant(1)),
    tenantId: h.tenantId,
    unitRef: h.unit,
  };
  const verified = yield* verifyPurchaseCandidate({
    calls: scriptedOwners(world, modes),
    key,
    request: { base: noCart, change, contextRef, operation: 'PREPARE', ownerEvidence: ownerEvidenceOf(world), scope },
    state: {},
  });
  return { candidateDigest, change, ids, verified };
});

it.live('admits an add on the receipt the real verification sealed from CURRENT owners, with the TAX it verified', () =>
  Effect.gen(function* admittedOnVerifiedOwners() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    const { candidateDigest, change, ids, verified } = yield* verifyAddition(h, scope, {});
    expect(verified.status).toBe('VERIFIED');
    if (verified.status !== 'VERIFIED') {
      return;
    }
    const opened = yield* openCartCandidateReceipt(key, askedBinding(h.tenantId), {
      contextRef,
      digest: candidateDigest,
      operation: 'PREPARE',
      receipt: verified.candidateReceipt,
    });
    expect(Option.isSome(opened) ? opened.value.pricing : undefined).toMatchObject({
      merchandiseTax: 'VERIFIED',
      status: 'PRICED',
      taxStatement: { displayMode: 'GROSS', tax: { amount: '21.00', currencyCode: 'CZK', kind: 'TAX_AMOUNT' } },
    });
    const invocation = randomUUID();
    const ack = yield* h.submit(principalA, scope, noCart, change, verified.candidateReceipt, invocation);
    expect(ack).toMatchObject({ outcome: 'CREATED', revision: 1 });
    expect(yield* h.counts).toEqual({ carts: 1, revisions: 1 });
    expect((yield* h.entryIds(ack.cartRef.resourceId)).map(({ selection_id }) => selection_id)).toEqual(ids);
    // The same key without a receipt gets no stored reply; with the receipt it is the same effect, not a second Cart.
    expect(yield* h.submitBare(principalA, scope, noCart, change, invocation).pipe(Effect.flip)).toMatchObject({
      code: 'cart_authority_unavailable',
    });
    expect(yield* h.submit(principalA, scope, noCart, change, verified.candidateReceipt, invocation)).toEqual(ack);
    expect(yield* h.counts).toEqual({ carts: 1, revisions: 1 });
  }).pipe(
    Effect.catchTag('CartChangeRejected', (failure) =>
      Effect.die(JSON.stringify({ code: failure.code, reason: failure.reason, verdicts: failure.verdicts })),
    ),
    Effect.provide(testLive),
    Effect.scoped,
  ),
);

const refusals = [
  ['context', 'UNAVAILABLE', { owner: 'PURCHASING_CONTEXT', status: 'UNVERIFIABLE' }],
  ['context', 'MISMATCH', { owner: 'PURCHASING_CONTEXT', status: 'REJECTED' }],
  ['context', 'WRONG_HOLDER', { owner: 'PURCHASING_CONTEXT', status: 'REJECTED' }],
  ['quantity', 'UNAVAILABLE', { owner: 'QUANTITY_RESOLUTION', status: 'UNVERIFIABLE' }],
  ['quantity', 'STALE', { owner: 'QUANTITY_RESOLUTION', status: 'UNVERIFIABLE' }],
  ['quantity', 'MISMATCH', { owner: 'QUANTITY_RESOLUTION', status: 'REJECTED' }],
  ['quantity', 'WRONG_HOLDER', { owner: 'QUANTITY_RESOLUTION', status: 'REJECTED' }],
  ['quantity', 'REFUSED', { owner: 'QUANTITY_RESOLUTION', status: 'REJECTED' }],
  ['assortment', 'UNAVAILABLE', { owner: 'ASSORTMENT', status: 'UNVERIFIABLE' }],
  ['assortment', 'STALE', { owner: 'ASSORTMENT', status: 'UNVERIFIABLE' }],
  ['assortment', 'MISMATCH', { owner: 'ASSORTMENT', status: 'REJECTED' }],
  ['assortment', 'WRONG_HOLDER', { owner: 'ASSORTMENT', status: 'REJECTED' }],
  ['assortment', 'REFUSED', { owner: 'ASSORTMENT', status: 'REJECTED' }],
  ['availability', 'UNAVAILABLE', { owner: 'AVAILABILITY', status: 'UNVERIFIABLE' }],
  ['availability', 'STALE', { owner: 'AVAILABILITY', status: 'UNVERIFIABLE' }],
  ['availability', 'MISMATCH', { owner: 'AVAILABILITY', status: 'REJECTED' }],
  ['availability', 'WRONG_HOLDER', { owner: 'AVAILABILITY', status: 'REJECTED' }],
  ['availability', 'REFUSED', { owner: 'AVAILABILITY', status: 'REJECTED' }],
  ['pricing', 'UNAVAILABLE', { owner: 'PRICING', status: 'UNVERIFIABLE' }],
  ['pricing', 'STALE', { owner: 'PRICING', status: 'UNVERIFIABLE' }],
  ['pricing', 'MISMATCH', { owner: 'PRICING', status: 'REJECTED' }],
  // Terms Pricing issued to another holder are a known refusal, as every other owner's wrong holder is (not an outage).
  ['pricing', 'WRONG_HOLDER', { owner: 'PRICING', status: 'REJECTED' }],
] as const;

it.live('stops the add with the typed refusal of the owner that is not current, and writes nothing', () =>
  Effect.gen(function* oneOwnerStopsTheAdd() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.principalScope(principalA);
    for (const [owner, mode, expected] of refusals) {
      const { verified } = yield* verifyAddition(h, scope, { [owner]: mode });
      expect({ case: `${owner}:${mode}`, verified }).toEqual({ case: `${owner}:${mode}`, verified: expected });
    }
    expect(yield* h.counts).toEqual({ carts: 0, revisions: 0 });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live(
  'establishes no merchandise Tax unless TAX is current for these terms and this holder, and still admits the add',
  () =>
    Effect.gen(function* taxNotEstablished() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      for (const mode of ['UNAVAILABLE', 'STALE', 'WRONG_HOLDER'] as const) {
        const { candidateDigest, verified } = yield* verifyAddition(h, scope, { tax: mode });
        // Tax is a condition of continuing to Checkout, not of putting a purchase into the Cart: the add is admitted...
        expect({ mode, status: verified.status }).toEqual({ mode, status: 'VERIFIED' });
        if (verified.status !== 'VERIFIED') {
          return;
        }
        const opened = yield* openCartCandidateReceipt(key, askedBinding(h.tenantId), {
          contextRef,
          digest: candidateDigest,
          operation: 'PREPARE',
          receipt: verified.candidateReceipt,
        });
        // ...but its Tax and display mode are never stated: the sealed answer names TAX as not established.
        expect(Option.isSome(opened) ? opened.value.pricing : undefined).toMatchObject({
          merchandiseTax: 'NOT_ESTABLISHED',
          status: 'PRICED',
        });
        expect(Option.isSome(opened) && opened.value.pricing?.status === 'PRICED').toBe(true);
        expect(
          Option.isSome(opened) && opened.value.pricing?.status === 'PRICED' ? opened.value.pricing.taxStatement : 'x',
        ).toBeUndefined();
      }
    }).pipe(Effect.provide(testLive), Effect.scoped),
);

/*
 * E29 #898, #1955: price reconfirmation end to end at the Cart's owner level. The Cart adds a line at the price Pricing
 * stood behind, then reads the held Cart: the verification Read asks Pricing about the terms the Cart itself holds (never
 * the edge's claim), seals Pricing's own classification, and the Read Action judges readiness on that receipt alone.
 */
const PRICE_UP = { amount: '120', termsRef: `pricing:terms:${'e'.repeat(64)}` } as const;
const PRICE_DOWN = { amount: '80', termsRef: `pricing:terms:${'f'.repeat(64)}` } as const;
const UNCHANGED = { amount: '100', termsRef: TERMS_REF } as const;

const readWithPricing = Effect.fn('reconfirmationHarness.readWithPricing')(function* readHeldCart(
  pricingNow: Omit<PricingNow, 'asked'>,
  claim?: Parameters<typeof ownerEvidenceOf>[1],
) {
  const h = yield* harness();
  yield* h.initialize;
  const scope = h.principalScope(principalA);
  const added = yield* verifyAddition(h, scope, {});
  if (added.verified.status !== 'VERIFIED') {
    return yield* Effect.die('The addition must verify');
  }
  const ack = yield* h.submit(principalA, scope, noCart, added.change, added.verified.candidateReceipt);
  const heldBase: CartPreWriteBase = { cartRef: ack.cartRef, kind: 'OPEN_CART', revision: ack.revision };
  const ids = (yield* h.entryIds(ack.cartRef.resourceId)).map(({ selection_id }) => selection_id);
  const holder = scope.holder.kind === 'PRINCIPAL' ? scope.holder : undefined;
  if (holder === undefined || holder.purchasingSubject.kind !== 'RETAIL_PROFILE') {
    return yield* Effect.die('The scenarios hold a signed-in retail holder');
  }
  const { principalId } = holder;
  const { profileResourceId } = holder.purchasingSubject;
  const asked: PricingNow['asked'] = [];
  /** The real verification of one candidate on the held Cart, against the state the Cart itself holds now. */
  const verifyHeld = Effect.fn('reconfirmationHarness.verifyHeld')(function* verifyOnHeld(
    change: VerifyChangeCandidateRequest['change'],
    operation: 'PREPARE' | 'READ',
    now: Omit<PricingNow, 'asked'>,
    claimed?: Parameters<typeof ownerEvidenceOf>[1],
  ) {
    const material = {
      base: heldBase,
      change,
      operation,
      scope,
      version: 'cart-change-candidate.v1',
    } as const satisfies CartChangeCandidateMaterial;
    const candidateDigest = yield* candidateDigestOf(material);
    const world: OwnerWorld = {
      amount: '2',
      candidateDigest,
      contextRef,
      ids,
      marketId,
      operation,
      principalId,
      profileResourceId,
      scope,
      selection: h.selection(variant(1)),
      tenantId: h.tenantId,
      unitRef: h.unit,
    };
    const state = yield* h.inExecutor(principalA, (executor, operational) =>
      cartCandidateStateService(executor, operational).pipe(Effect.flatMap((service) => service.stateOf(scope))),
    );
    const verified = yield* verifyPurchaseCandidate({
      calls: scriptedOwners(world, {}, { ...now, asked }),
      key,
      request: {
        base: heldBase,
        change,
        contextRef,
        operation,
        ownerEvidence: ownerEvidenceOf(world, { termsRef: now.termsRef, ...claimed }),
        scope,
      },
      state,
    });
    if (verified.status !== 'VERIFIED') {
      return yield* Effect.die(`The candidate must verify: ${JSON.stringify(verified)}`);
    }
    return { held: state.baseline, receipt: verified.candidateReceipt };
  });
  const readNow = Effect.fn('reconfirmationHarness.readNow')(function* readOnReceipt(
    now: Omit<PricingNow, 'asked'>,
    claimed?: Parameters<typeof ownerEvidenceOf>[1],
  ) {
    const { held, receipt } = yield* verifyHeld({ kind: 'READ' }, 'READ', now, claimed);
    const view = yield* h.read(principalA, { base: heldBase, candidateReceipt: receipt, contextRef, scope });
    return { held, view };
  });
  const { held, view } = yield* readNow(pricingNow, claim);
  // The customer confirms the terms shown: the confirmation rests on Pricing alone and moves the Cart's held terms.
  const confirmThenRead = Effect.gen(function* confirmShownTerms() {
    const confirmation = yield* verifyHeld(
      { kind: 'CONFIRM_PRICE', termsRef: pricingNow.termsRef },
      'PREPARE',
      pricingNow,
    );
    const confirmed = yield* h.confirmPrice(
      principalA,
      { base: heldBase, candidateReceipt: confirmation.receipt, contextRef, scope },
      pricingNow.termsRef,
    );
    return { after: (yield* readNow(pricingNow)).view, confirmed };
  });
  return { asked, confirmThenRead, held, view };
});

const readinessOf = (view: { readonly readiness?: CartReadiness; readonly state: string }) => view.readiness;

it.live('reads the held Cart as READY when Pricing states the held terms unchanged', () =>
  Effect.gen(function* unchangedIsReady() {
    const { asked, held, view } = yield* readWithPricing(UNCHANGED);
    expect(readinessOf(view)).toMatchObject({ blockers: [], state: 'READY' });
    // Pricing was asked about exactly the terms the Cart holds: its own state, as Pricing's published terms state them.
    expect(asked.map((request) => request.previousTerms)).toEqual([{ result: held?.result, termsRef: held?.termsRef }]);
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('requires the customer to reconfirm a price that went up, and one that went down', () =>
  Effect.gen(function* changedRequiresReconfirmation() {
    for (const now of [PRICE_UP, PRICE_DOWN]) {
      const { view } = yield* readWithPricing(now);
      const readiness = readinessOf(view);
      expect({ amount: now.amount, state: readiness?.state }).toEqual({ amount: now.amount, state: 'NOT_READY' });
      expect(readiness?.blockers).toContainEqual(
        expect.objectContaining({ code: 'PRICE_RECONFIRMATION', reason: 'PRICE_RECONFIRMATION_REQUIRED' }),
      );
    }
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('lets the customer confirm a changed price on Pricing alone, after which the Cart is READY at that price', () =>
  Effect.gen(function* confirmThenReady() {
    const run = yield* readWithPricing(PRICE_UP);
    expect(readinessOf(run.view)?.state).toBe('NOT_READY');
    const { after, confirmed } = yield* run.confirmThenRead;
    expect(confirmed).toMatchObject({ outcome: 'CONFIRMED' });
    expect(readinessOf(after)).toMatchObject({ blockers: [], state: 'READY' });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live("ignores the previous terms the edge claims and asks Pricing about the Cart's own held terms", () =>
  Effect.gen(function* edgeClaimIgnored() {
    const claimedIds = ['claimed-occurrence'];
    const claimed = pricedTermsOf(claimedIds, '999');
    const { asked, held, view } = yield* readWithPricing(UNCHANGED, {
      previousTerms: { result: claimed.result, termsRef: `pricing:terms:${'9'.repeat(64)}` },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.previousTerms).toEqual({ result: held?.result, termsRef: held?.termsRef });
    expect(readinessOf(view)).toMatchObject({ state: 'READY' });
  }).pipe(Effect.provide(testLive), Effect.scoped),
);

it.live('never takes a classification of other terms than the held ones: the price is unproven, not ready', () =>
  Effect.gen(function* misboundIsUnproven() {
    const { view } = yield* readWithPricing({ ...PRICE_UP, misbound: true });
    const readiness = readinessOf(view);
    expect(readiness?.state).not.toBe('READY');
    expect(readiness?.blockers).toContainEqual(expect.objectContaining({ code: 'PRICE_RECONFIRMATION' }));
  }).pipe(Effect.provide(testLive), Effect.scoped),
);
