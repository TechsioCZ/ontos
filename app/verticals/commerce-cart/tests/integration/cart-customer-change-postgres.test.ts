import { randomUUID } from 'node:crypto';

import {
  CatalogSelectionRevisionSchema,
  CatalogSelectionSchema,
  ProductUnitRefSchema,
} from '@app/catalog-selection-contracts';
import type { CartOwnerVerdict } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartAdditionSchema, CartScopeSchema, cartScopeKey } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartPreWriteBase, CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { PricingMaterialChangeClassificationSchema } from '@app/pricing-contracts/domain/material-change';
import { PricingProposedTermsSnapshotSchema } from '@app/pricing-contracts/domain/price-reconfirmation';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { OperationalScope, OwnerAuthorizationInput } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { AdminSql, l1bTestLive } from '../support/cart-l1b-harness.ts';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Layer, DateTime, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { carts, cartRevisions, populationCartHeads } from '../../src/database/schema.ts';
import {
  customerCartChangeOwnerFacts,
  makeCartOwnerAuthorizationOverlay,
} from '../../src/policies/cart-draft-authority.policy.ts';
import type { CartChange } from '../../src/services/cart-candidate.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartPopulationService } from '../../src/services/cart-population.service.ts';
import type { CartOwnerPortSet } from '../../src/services/cart-owner-ports.ts';
import { approvingPorts, answered, readyAnswer, unavailableAnswer } from '../support/cart-owner-fixtures.ts';
import { scriptedPricing, termsRefOf } from '../support/cart-pricing-terms.ts';
import type { PricingScript } from '../support/cart-pricing-terms.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1946, #1949, #1951, #1955, #1956, #1971, #1972, #1973 against a real PostgreSQL with the owner schema, RLS and
 * the runtime role. The owners are scripted ports; the Cart service, the population write and the overlay are real.
 */

const principalA = '20000000-0000-4000-8000-0000000000a1';
const principalB = '20000000-0000-4000-8000-0000000000b2';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const marketId = '60000000-0000-4000-8000-000000000001';
const storefrontId = '70000000-0000-4000-8000-000000000001';
const productId = '55555555-5555-4555-8555-555555555555';
const unitId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const contextRef = 'ccc:purchase:abcdefghijklmnopqrstuvwxyz';
const relations = defineRelations({ cartRevisions, carts, populationCartHeads });
const decodeSelection = Schema.decodeUnknownSync(CatalogSelectionSchema);
const decodeRevision = Schema.decodeUnknownSync(CatalogSelectionRevisionSchema);
const decodeUnit = Schema.decodeUnknownSync(ProductUnitRefSchema);
const decodeAddition = Schema.decodeUnknownSync(CartAdditionSchema);
const decodeScope = Schema.decodeUnknownSync(CartScopeSchema);
const noCart: CartPreWriteBase = { kind: 'NO_OPEN_CART' };
const variant = (n: number) => `66666666-6666-4666-8666-${n.toString().padStart(12, '0')}`;

interface RevisionRow {
  readonly encoded_cart: {
    readonly entries: readonly { readonly selectionId: string }[];
  };
  readonly revision_number: number;
  readonly status: string;
}

const serviceFor =
  (operational: OperationalScope, overrides: PortOverrides) =>
  (executor: Parameters<typeof cartPopulationService>[0]) =>
    makeCartCustomerChange({
      portsFor: () => Effect.succeed(approvingPorts(overrides)),
      scope: operational,
      transaction: executor,
    });

const harness = () =>
  Effect.gen(function* makeCustomerChangeHarness() {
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
    const operationScope = (principalId: string, withLegalEntity = true): OperationalScope => {
      const base = {
        authContextRef: 'cart-change-test',
        authMethod: 'session' as const,
        correlationId: 'cart-change-test',
        principalId,
        tenantId,
        trustedStorefrontId: storefrontId,
      };
      return withLegalEntity ? { ...base, legalEntityId } : base;
    };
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
    const guestScope = (session: string): CartScope =>
      decodeScope({
        channelId: 'B2C',
        holder: { continuity: { guestEvidenceRef: `evidence-${session}`, guestSessionRef: session }, kind: 'GUEST' },
        marketId,
        sellingLegalEntityId: legalEntityId,
        storefrontId,
        tenantId,
      });
    const inService = <Value, Failure, Requirements>(
      actor: string,
      overrides: PortOverrides,
      run: (
        service: Effect.Success<ReturnType<typeof makeCartCustomerChange>>,
      ) => Effect.Effect<Value, Failure, Requirements>,
    ) => {
      const operational = operationScope(actor);
      return database.transaction((transaction) =>
        installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap(serviceFor(operational, overrides)),
          Effect.flatMap(run),
        ),
      );
    };
    const inScoped = <Value, Failure, Requirements>(
      actor: string,
      run: (executor: Parameters<typeof cartPopulationService>[0]) => Effect.Effect<Value, Failure, Requirements>,
    ) => {
      const operational = operationScope(actor);
      return database.transaction((transaction) =>
        installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap(run),
        ),
      );
    };
    const initialize = database.transaction((transaction) => {
      const operational = operationScope(principalA, false);
      return installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => cartPopulationService(executor, operational)),
        Effect.flatMap((service) => service.initialize(randomUUID())),
      );
    });
    const submit = (
      actor: string,
      scope: CartScope,
      base: CartPreWriteBase,
      change: CartChange,
      overrides: PortOverrides = {},
      invocation: string = randomUUID(),
    ) =>
      inService(actor, overrides, (service) =>
        service.submit({ base, contextRef, scope }, change, invocation, 'rev-1'),
      );
    const confirm = (
      actor: string,
      scope: CartScope,
      base: CartPreWriteBase,
      termsRef: string,
      overrides: PortOverrides = {},
      invocation: string = randomUUID(),
    ) =>
      inService(actor, overrides, (service) =>
        service.confirmPrice({ base, contextRef, scope }, { termsRef }, invocation, 'rev-1'),
      );
    const confirmationCount = Effect.gen(function* countConfirmations() {
      const [row] = yield* admin<{
        readonly n: number;
      }>`select count(*)::int as n from commerce_cart.cart_price_confirmations where tenant_id = ${tenantId}`;
      return row?.n ?? -1;
    });
    const read = (actor: string, scope: CartScope, overrides: PortOverrides = {}) =>
      inService(actor, overrides, (service) => service.read({ contextRef, scope }, 'rev-1'));
    const counts = Effect.gen(function* countRows() {
      const [cartCount] = yield* admin<{
        readonly n: number;
      }>`select count(*)::int as n from commerce_cart.carts where tenant_id = ${tenantId}`;
      const [revisions] = yield* admin<{
        readonly n: number;
      }>`select count(*)::int as n from commerce_cart.cart_revisions where tenant_id = ${tenantId}`;
      return { carts: cartCount?.n ?? -1, revisions: revisions?.n ?? -1 };
    });
    const preparationRows = (cartId: string) =>
      admin<{
        readonly preparation: { readonly resultingAmount: string };
      }>`select preparation from commerce_cart.cart_selection_preparations where tenant_id = ${tenantId} and cart_id = ${cartId}`;
    const revisionRows = (cartId: string) =>
      admin<RevisionRow>`select revision_number::int as revision_number, status, encoded_cart from commerce_cart.cart_revisions where tenant_id = ${tenantId} and cart_id = ${cartId} order by revision_number`;
    return {
      addition,
      admin,
      confirm,
      confirmationCount,
      counts,
      guestScope,
      initialize,
      inScoped,
      operationScope,
      preparationRows,
      principalScope,
      read,
      revisionRows,
      selection,
      submit,
      tenantId,
    };
  });
type CartPreWriteBaseRef = Extract<CartPreWriteBase, { kind: 'OPEN_CART' }>['cartRef'];
const baseOf = (ack: { readonly cartRef: CartPreWriteBaseRef; readonly revision: number }): CartPreWriteBase => ({
  cartRef: ack.cartRef,
  kind: 'OPEN_CART',
  revision: ack.revision,
});

const add = (h: Effect.Success<ReturnType<typeof harness>>, variantId: string, amount: string): CartChange => ({
  additions: [h.addition(variantId, amount)],
  kind: 'ADD',
});
const refusingAssortment = (owner: 'ASSORTMENT') => ({
  decide: (request: { readonly occurrences: readonly { readonly occurrenceId: string }[] }) =>
    Effect.succeed(
      answered(
        request.occurrences.map(({ occurrenceId }): CartOwnerVerdict => ({
          occurrenceId,
          outcome: 'REJECTED',
          owner,
          reason: 'NOT_PURCHASABLE',
        })),
      ),
    ),
});
const allUnavailable: PortOverrides = {
  assortment: { decide: unavailableAnswer },
  availability: { assess: unavailableAnswer },
  pricing: { evaluate: unavailableAnswer },
  quantityResolution: { resolve: unavailableAnswer },
};

const replayInput = (
  operational: OperationalScope,
  facts: Readonly<Record<string, string>>,
): OwnerAuthorizationInput => ({
  capabilityKey: 'commerce.cart.cart-item.add',
  operation: 'action',
  operationAt: DateTime.makeUnsafe('2026-12-21T10:00:00.000Z'),
  operationKey: 'commerce.cart.add-cart-item',
  ownerFacts: facts,
  owningModuleKey: 'commerce.cart',
  scope: operational,
  targets: [],
});

const pricedAt = (script: PricingScript): PortOverrides => ({ pricing: scriptedPricing(script) });

const occurrenceIds = (h: Effect.Success<ReturnType<typeof harness>>, scope: CartScope, script: PricingScript) =>
  h
    .read(principalA, scope, pricedAt(script))
    .pipe(
      Effect.map((read) =>
        read.state === 'OPEN_CART' ? read.occurrences.map(({ occurrenceId }) => occurrenceId) : [],
      ),
    );

const decodeTerms = Schema.decodeUnknownSync(PricingProposedTermsSnapshotSchema);

const decodeChange = Schema.decodeUnknownSync(PricingMaterialChangeClassificationSchema);

const quotationTerms = (mode: 'ORDINARY' | 'QUOTATION', covered: readonly string[]) => {
  const quoted = mode === 'QUOTATION';
  const snapshot = quoted ? 'snapshot:quotation' : 'snapshot:ordinary';
  const amount = quoted ? '100' : '150';
  return decodeTerms({
    authority: quoted
      ? {
          kind: 'VALID_QUOTATION',
          quotationRef: 'quotation:1',
          quotationValidationRef: 'validation:1',
          validUntil: '2026-01-01T00:00:00.000Z',
        }
      : { kind: 'ORDINARY_CURRENT' },
    materialSnapshotId: snapshot,
    result: {
      candidateRef: 'candidate',
      currencyCode: 'CZK',
      lines: covered.map((id) => ({ occurrenceId: id, publishedLineValue: { amount, currencyCode: 'CZK' } })),
      monetaryBoundary: 'PRE_TAX',
      pricingNetCommercialTotal: { amount: String(Number(amount) * covered.length), currencyCode: 'CZK' },
    },
    termsRef: `terms:${snapshot}`,
  });
};

const quotationPricing = (mode: 'ORDINARY' | 'QUOTATION'): PortOverrides => ({
  pricing: {
    evaluate: (request) => {
      const covered = request.occurrences.map(({ occurrenceId: id }) => id);
      const terms = quotationTerms(mode, covered);
      const priced = {
        coveredOccurrenceIds: covered,
        currencyCode: 'CZK',
        merchandiseTax: 'VERIFIED',
        status: 'PRICED',
        terms,
      } as const;
      const { previousTerms } = request;
      if (previousTerms === undefined) {
        return Effect.succeed(priced);
      }
      return Effect.succeed({
        ...priced,
        materialChange: decodeChange({
          _tag: 'NON_MATERIAL',
          currentSnapshotId: terms.materialSnapshotId,
          previousSnapshotId: previousTerms.materialSnapshotId,
          reason: 'EXACT_MATERIAL_STATE',
        }),
      });
    },
  },
});

const heldVoucher = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';

/** A Pricing whose terms reference depends on the choices the candidate holds, as the real reference binds the priced content. */
const choiceBoundPricing = (script: PricingScript): CartOwnerPortSet['pricing'] => {
  const base = scriptedPricing(script);
  return {
    evaluate: (request) =>
      base.evaluate(request).pipe(
        Effect.map((answer) => {
          if (answer.status !== 'PRICED' || answer.terms === undefined) {
            return answer;
          }
          const priced = {
            ...answer,
            terms: {
              ...answer.terms,
              termsRef: `${answer.terms.termsRef}:${JSON.stringify(request.choices ?? null)}`,
            },
          };
          return request.choices?.vouchers?.cartVoucherId === undefined
            ? priced
            : { ...priced, voucher: { kind: 'NOT_APPLIED' as const } };
        }),
      ),
  };
};

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'opens the Cart on the first admitted addition and holds requested and resulting quantity (#1946, #1949)',
    () =>
      Effect.gen(function* firstAddition() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.guestScope(`ccc:guest-session:${randomUUID()}`);
        const ack = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '2.537'), {
          catalog: {
            prepare: ({ selection }) =>
              Effect.succeed({
                equivalentSelectionKey: 'eq',
                ownerRevision: 'owner-rev-1',
                quantity: {
                  changed: true,
                  notice: 'ROUNDED',
                  requested: '2.537',
                  resulting: '2.54',
                  rounding: 'UP',
                  step: '0.01',
                  tenantId: h.tenantId,
                  unitRuleRevision: 3,
                },
                selection,
                status: 'READY',
                unitRef: {
                  moduleId: 'commerce.catalog',
                  resourceId: unitId,
                  resourceType: 'commerce.catalog.product-unit',
                  tenantId: h.tenantId,
                },
              }),
          },
        });
        expect(ack).toMatchObject({ outcome: 'CREATED', revision: 1 });
        const [row] = yield* h.revisionRows(ack.cartRef.resourceId);
        expect(row?.status).toBe('OPEN');
        expect(row?.encoded_cart.entries).toHaveLength(1);
        // The stored revision text states the purchase intent only; the preparation is evidence about the occurrence.
        expect(row?.encoded_cart.entries[0]).toMatchObject({ quantity: { amount: '2.537' } });
        expect(row?.encoded_cart.entries[0]).not.toHaveProperty('preparation');
        const prepared = yield* h.preparationRows(ack.cartRef.resourceId);
        expect(prepared).toHaveLength(1);
        expect(prepared[0]?.preparation).toMatchObject({
          changed: true,
          purpose: 'CART_VALIDATION',
          requestedAmount: '2.537',
          resultingAmount: '2.54',
          unitRuleRevision: 3,
        });
        // A read returns both quantities of the held occurrence, and a later revision keeps the same evidence.
        const view = yield* h.read(principalA, scope);
        expect(view).toMatchObject({
          occurrences: [{ preparation: { resultingAmount: '2.54' }, requested: { amount: '2.537' } }],
          state: 'OPEN_CART',
        });
      }),
  );

  suite.effect(
    'reads the requested and the resulting quantity with the Package and Set facts that tell two occurrences apart (#1971)',
    () =>
      Effect.gen(function* readsBothQuantities() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const ref = (resourceType: string, resourceId: string) => ({
          moduleId: 'commerce.catalog',
          resourceId,
          resourceType,
          tenantId: h.tenantId,
        });
        const packageId = '77777777-7777-4777-8777-777777777777';
        const compositionId = '88888888-8888-4888-8888-888888888888';
        const plain = h.addition(variant(1), '1');
        const packaged = {
          ...h.addition(variant(1), '2.537'),
          intent: 'INDEPENDENT',
          selection: decodeSelection({
            packageOption: {
              contentRevision: { resourceRef: ref('commerce.catalog.package-definition', packageId), revision: 3 },
              optionRef: ref('commerce.catalog.package-definition', packageId),
            },
            productRef: ref('commerce.catalog.product', productId),
            setComposition: { resourceRef: ref('commerce.catalog.set-composition', compositionId), revision: 5 },
            variantRef: ref('commerce.catalog.variant', variant(1)),
          }),
        } as const;
        const packagedRevision = {
          reference: decodeRevision({
            resourceRef: ref('commerce.catalog.package-definition', packageId),
            revision: 3,
          }),
          setComposition: decodeRevision({
            resourceRef: ref('commerce.catalog.set-composition', compositionId),
            revision: 5,
          }),
        };
        yield* h.submit(
          principalA,
          scope,
          noCart,
          { additions: [plain, decodeAddition(packaged)], kind: 'ADD' },
          {
            catalog: {
              prepare: ({ amount, selection }) =>
                Effect.succeed(
                  amount === '2.537'
                    ? readyAnswer(selection, amount, '2.54', { packageRevision: packagedRevision })
                    : readyAnswer(selection, amount),
                ),
            },
          },
        );
        const view = yield* h.read(principalA, scope);
        // Two occurrences of the same Variant stay two; each shows what the customer asked for, what the owner resolved and the
        // pinned Package and Set revisions that distinguish them.
        expect(view).toMatchObject({
          occurrences: [
            { requested: { amount: '1' } },
            {
              preparation: { requestedAmount: '2.537', resultingAmount: '2.54' },
              requested: { amount: '2.537' },
              selection: {
                packageOption: { contentRevision: { revision: 3 } },
                setComposition: { revision: 5 },
              },
            },
          ],
          state: 'OPEN_CART',
        });
        expect(view.state === 'OPEN_CART' ? view.occurrences : []).toHaveLength(2);
      }),
  );

  suite.effect('creates no Cart when the first addition is refused or cannot be verified (#1946)', () =>
    Effect.gen(function* firstAdditionRefused() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const refused = yield* Effect.flip(
        h.submit(principalA, scope, noCart, add(h, variant(1), '1'), { assortment: refusingAssortment('ASSORTMENT') }),
      );
      expect(refused).toMatchObject({ code: 'cart_change_rejected' });
      const unverified = yield* Effect.flip(
        h.submit(principalA, scope, noCart, add(h, variant(1), '1'), allUnavailable),
      );
      expect(unverified).toMatchObject({ code: 'cart_change_unverifiable' });
      expect(unverified).toMatchObject({
        verdicts: expect.arrayContaining([expect.objectContaining({ outcome: 'UNVERIFIABLE' })]),
      });
      expect(yield* h.counts).toEqual({ carts: 0, revisions: 0 });
    }),
  );

  suite.effect('keeps the Cart and its revision when a later addition is refused (#1946)', () =>
    Effect.gen(function* laterAdditionRefused() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'));
      const refused = yield* Effect.flip(
        h.submit(principalA, scope, baseOf(first), add(h, variant(2), '1'), {
          pricing: { evaluate: unavailableAnswer },
        }),
      );
      expect(refused).toMatchObject({ code: 'cart_change_unverifiable' });
      expect(yield* h.counts).toEqual({ carts: 1, revisions: 1 });
    }),
  );

  suite.effect(
    'adds an eligible product while a held one is out of stock, and leaves the held one unchanged (#1946)',
    () =>
      Effect.gen(function* independentAddition() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'));
        const [firstRow] = yield* h.revisionRows(first.cartRef.resourceId);
        const heldId = firstRow?.encoded_cart.entries[0]?.selectionId ?? '';
        const outOfStockHeld: PortOverrides = {
          availability: {
            assess: (request) =>
              Effect.succeed(
                answered(
                  request.occurrences.map(({ occurrenceId }): CartOwnerVerdict =>
                    occurrenceId === heldId
                      ? { occurrenceId, outcome: 'REJECTED', owner: 'AVAILABILITY', reason: 'NOT_AVAILABLE' }
                      : { occurrenceId, outcome: 'CURRENT', owner: 'AVAILABILITY' },
                  ),
                ),
              ),
          },
        };
        const second = yield* h.submit(principalA, scope, baseOf(first), add(h, variant(2), '1'), outOfStockHeld);
        expect(second).toMatchObject({ outcome: 'UPDATED', revision: 2 });
        const rows = yield* h.revisionRows(first.cartRef.resourceId);
        const ids = rows.map((row) => row.encoded_cart.entries.map((entry) => entry.selectionId));
        expect(ids[1]?.[0]).toBe(heldId);
        expect(ids[1]).toHaveLength(2);
        // The Cart is editable but not ready: the held occurrence still blocks Checkout.
        const view = yield* h.read(principalA, scope, outOfStockHeld);
        expect(view).toMatchObject({ readiness: { state: 'NOT_READY' }, state: 'OPEN_CART' });
      }),
  );

  suite.effect(
    'removes an occurrence during a Pricing and Availability outage and leaves the same empty OPEN Cart (#1946)',
    () =>
      Effect.gen(function* removalDuringOutage() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'));
        const [row] = yield* h.revisionRows(first.cartRef.resourceId);
        const heldId = row?.encoded_cart.entries[0]?.selectionId ?? '';
        const removed = yield* h.submit(
          principalA,
          scope,
          baseOf(first),
          { kind: 'REMOVE', occurrenceId: heldId },
          allUnavailable,
        );
        expect(removed).toMatchObject({ outcome: 'EMPTIED', revision: 2 });
        expect(removed.cartRef.resourceId).toBe(first.cartRef.resourceId);
        const [, emptied] = yield* h.revisionRows(first.cartRef.resourceId);
        expect(emptied).toMatchObject({ status: 'OPEN' });
        expect(emptied?.encoded_cart.entries).toHaveLength(0);
        // An empty OPEN Cart is a Cart, not a ready one, and a read never creates or changes anything.
        const before = yield* h.counts;
        const view = yield* h.read(principalA, scope);
        expect(view).toMatchObject({ readiness: { state: 'NOT_READY' }, revision: 2, state: 'OPEN_CART' });
        expect(yield* h.counts).toEqual(before);
      }),
  );

  suite.effect(
    'refuses a removal of an occurrence the Cart does not hold, and any change without verified authority (#1972)',
    () =>
      Effect.gen(function* unauthorizedChanges() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'));
        const unknown = yield* Effect.flip(
          h.submit(principalA, scope, baseOf(first), { kind: 'REMOVE', occurrenceId: randomUUID() }),
        );
        expect(unknown).toMatchObject({ code: 'cart_input_invalid' });
        const unavailable = yield* Effect.flip(
          h.submit(principalA, scope, baseOf(first), add(h, variant(2), '1'), {
            purchasingContext: { verify: () => Effect.succeed({ status: 'UNAVAILABLE' }) },
          }),
        );
        expect(unavailable).toMatchObject({ code: 'cart_authority_unavailable' });
        const refused = yield* Effect.flip(
          h.submit(
            principalA,
            scope,
            baseOf(first),
            { kind: 'REMOVE', occurrenceId: randomUUID() },
            {
              purchasingContext: { verify: () => Effect.succeed({ status: 'NOT_AUTHORIZED' }) },
            },
          ),
        );
        expect(refused).toMatchObject({ code: 'cart_authority_denied' });
        // Another principal can neither state this scope as its own nor change the Cart of another holder.
        const other = yield* Effect.flip(h.submit(principalB, scope, baseOf(first), add(h, variant(2), '1')));
        expect(other).toMatchObject({ code: 'cart_authority_denied' });
        expect(yield* h.counts).toEqual({ carts: 1, revisions: 1 });
      }),
  );

  suite.effect('conflicts a stale change and lets exactly one racing first addition open the Cart (#1973)', () =>
    Effect.gen(function* staleAndRacing() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const results = yield* Effect.all(
        [
          h.submit(principalA, scope, noCart, add(h, variant(1), '2')).pipe(Effect.result),
          h.submit(principalA, scope, noCart, add(h, variant(2), '3')).pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      const winners = results.filter((result) => Result.isSuccess(result));
      expect(winners).toHaveLength(1);
      expect(results.filter((result) => Result.isFailure(result))).toHaveLength(1);
      expect(yield* h.counts).toEqual({ carts: 1, revisions: 1 });
      const [winner] = winners;
      if (winner === undefined || Result.isFailure(winner)) {
        return;
      }
      const base = baseOf(winner.success);
      // Two tabs change revision 1: one lands, the other is told its revision is stale and writes nothing.
      const tabs = yield* Effect.all(
        [
          h.submit(principalA, scope, base, add(h, variant(3), '1')).pipe(Effect.result),
          h.submit(principalA, scope, base, add(h, variant(4), '1')).pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      expect(tabs.filter((result) => Result.isSuccess(result))).toHaveLength(1);
      const failure = tabs.find((result) => Result.isFailure(result));
      expect(failure !== undefined && Result.isFailure(failure) ? failure.failure : undefined).toMatchObject({
        code: 'cart_revision_conflict',
      });
      expect(yield* h.counts).toEqual({ carts: 1, revisions: 2 });
    }),
  );

  suite.effect(
    'answers a retried invocation from what it committed, without judging again or a second effect (#1973)',
    () =>
      Effect.gen(function* retriedInvocation() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const invocation = randomUUID();
        const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'), {}, invocation);
        // The retry would be refused if it were judged again: every owner is down and the base is stale.
        const retried = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'), allUnavailable, invocation);
        expect(retried).toEqual(first);
        expect(yield* h.counts).toEqual({ carts: 1, revisions: 1 });
        // Another holder cannot read the recorded effect by presenting the same invocation.
        const foreign = yield* Effect.flip(
          h.submit(principalB, h.principalScope(principalB), noCart, add(h, variant(1), '1'), {}, invocation),
        );
        expect(foreign).toMatchObject({ code: 'cart_authority_denied' });
      }),
  );

  suite.effect('reads no Cart, an unavailable owner, and the Cart of one holder only (#1971)', () =>
    Effect.gen(function* currentRead() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      expect(yield* h.read(principalA, scope)).toEqual({ state: 'NO_OPEN_CART' });
      expect(yield* h.counts).toEqual({ carts: 0, revisions: 0 });
      const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'));
      expect(yield* h.read(principalA, scope)).toMatchObject({
        readiness: { blockers: [], state: 'READY' },
        revision: 1,
        state: 'OPEN_CART',
      });
      const outage = yield* h.read(principalA, scope, allUnavailable);
      expect(outage).toMatchObject({ readiness: { state: 'UNVERIFIABLE' }, state: 'OPEN_CART' });
      expect(outage.state === 'OPEN_CART' ? outage.occurrences : []).toHaveLength(1);
      // Revoked or unverifiable authority reveals nothing, not even that a Cart exists.
      const denied = yield* Effect.flip(
        h.read(principalA, scope, {
          purchasingContext: { verify: () => Effect.succeed({ status: 'NOT_AUTHORIZED' }) },
        }),
      );
      expect(denied).toMatchObject({ code: 'cart_authority_denied' });
      const otherGuest = yield* h.read(principalB, h.guestScope(`ccc:guest-session:${randomUUID()}`));
      expect(otherGuest).toEqual({ state: 'NO_OPEN_CART' });
      expect(yield* h.counts).toEqual({ carts: 1, revisions: 1 });
      expect(first.revision).toBe(1);
    }),
  );

  suite.effect(
    're-verifies the purchasing context and the original holder before a stored reply is returned (#1973)',
    () =>
      Effect.gen(function* replayAuthority() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'));
        const payload = { base: baseOf(first), contextRef, scope };
        const facts = customerCartChangeOwnerFacts(payload, () => add(h, variant(1), '1'));
        const decide = (
          actor: string,
          answer: 'MISMATCH' | 'NOT_AUTHORIZED' | 'UNAVAILABLE' | 'VERIFIED',
          key = 'commerce.cart.add-cart-item',
        ) => {
          const operational = h.operationScope(actor);
          const overlay = makeCartOwnerAuthorizationOverlay({
            verify: () =>
              Effect.succeed(
                answer === 'VERIFIED' ? { disclosure: 'CONTENT', status: 'VERIFIED' } : { status: answer },
              ),
          });
          return h.inScoped(
            actor,
            (executor) =>
              overlay.authorizeReplay?.(executor, { ...replayInput(operational, facts), operationKey: key }) ??
              Effect.succeed('allowed' as const),
          );
        };
        expect(yield* decide(principalA, 'VERIFIED')).toBe('allowed');
        expect(yield* decide(principalA, 'UNAVAILABLE')).toBe('unavailable');
        expect(yield* decide(principalA, 'NOT_AUTHORIZED')).toBe('denied');
        expect(yield* decide(principalA, 'MISMATCH')).toBe('denied');
        // The same facts replayed by another Principal never reach the Cart holder's recorded effect.
        expect(yield* decide(principalB, 'VERIFIED')).toBe('denied');
        // Only a customer change opts in; the approval path keeps never being judged again on replay.
        expect(yield* decide(principalA, 'NOT_AUTHORIZED', 'commerce.cart.revise-cart-draft')).toBe('allowed');
        expect(cartScopeKey(scope)).toBe(facts['commerce.cart.candidate.scopeKey']);
      }),
  );

  suite.effect(
    'shows verified amounts and needs the customer to confirm a price change in either direction (#1955, #1971, #898)',
    () =>
      Effect.gen(function* priceReconfirmation() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const script: PricingScript = { amount: '100' };
        const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'), pricedAt(script));
        // The terms the addition was admitted on are the ones the customer has accepted.
        expect(yield* h.confirmationCount).toBe(1);
        const accepted = yield* h.read(principalA, scope, pricedAt(script));
        expect(accepted).toMatchObject({
          amounts: { currencyCode: 'CZK', termsRef: termsRefOf('100', 1), total: '100' },
          // The terms the customer accepted are what the edge hands Pricing as its previous terms (#898).
          heldTerms: { termsRef: termsRefOf('100', 1) },
          readiness: { blockers: [], state: 'READY' },
        });
        // Pricing now proposes more: the Cart cannot continue until exactly those terms are confirmed.
        script.amount = '110';
        const raised = yield* h.read(principalA, scope, pricedAt(script));
        expect(raised).toMatchObject({
          amounts: { termsRef: termsRefOf('110', 1), total: '110' },
          // The held terms stay the accepted ones: a proposal is never the baseline it is compared with.
          heldTerms: { termsRef: termsRefOf('100', 1) },
          readiness: { blockers: [{ code: 'PRICE_RECONFIRMATION', outcome: 'REJECTED' }], state: 'NOT_READY' },
        });
        expect(yield* h.confirmationCount).toBe(1);
        const base = baseOf(first);
        const confirmed = yield* h.confirm(principalA, scope, base, termsRefOf('110', 1), pricedAt(script));
        expect(confirmed).toMatchObject({ outcome: 'CONFIRMED', revision: 1 });
        expect(yield* h.read(principalA, scope, pricedAt(script))).toMatchObject({
          heldTerms: { termsRef: termsRefOf('110', 1) },
          readiness: { blockers: [], state: 'READY' },
        });
        // It drops, and that is a change too: the older confirmation never stands for it.
        script.amount = '90';
        expect(yield* h.read(principalA, scope, pricedAt(script))).toMatchObject({
          readiness: { blockers: [{ code: 'PRICE_RECONFIRMATION' }], state: 'NOT_READY' },
        });
        const stale = yield* Effect.flip(h.confirm(principalA, scope, base, termsRefOf('110', 1), pricedAt(script)));
        expect(stale).toMatchObject({ code: 'cart_price_terms_changed' });
        expect(yield* h.confirmationCount).toBe(2);
        yield* h.confirm(principalA, scope, base, termsRefOf('90', 1), pricedAt(script));
        expect(yield* h.read(principalA, scope, pricedAt(script))).toMatchObject({ readiness: { state: 'READY' } });
        expect(yield* h.confirmationCount).toBe(3);
      }),
  );

  suite.effect(
    'confirms nothing it cannot verify, nothing for a stale revision, and a retried confirmation only once (#1955, #1973)',
    () =>
      Effect.gen(function* confirmationLimits() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const script: PricingScript = { amount: '100' };
        const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'), pricedAt(script));
        const base = baseOf(first);
        script.amount = '120';
        const unverifiable = yield* Effect.flip(
          h.confirm(principalA, scope, base, termsRefOf('120', 1), { pricing: { evaluate: unavailableAnswer } }),
        );
        expect(unverifiable).toMatchObject({ code: 'cart_change_unverifiable' });
        expect(yield* h.confirmationCount).toBe(1);
        const invocation = randomUUID();
        yield* h.confirm(principalA, scope, base, termsRefOf('120', 1), pricedAt(script), invocation);
        yield* h.confirm(principalA, scope, base, termsRefOf('120', 1), pricedAt(script), invocation);
        expect(yield* h.confirmationCount).toBe(2);
        const second = yield* h.submit(principalA, scope, base, add(h, variant(2), '1'), pricedAt(script));
        const staleBase = yield* Effect.flip(
          h.confirm(principalA, scope, base, termsRefOf('120', 2), pricedAt(script)),
        );
        expect(staleBase).toMatchObject({ code: 'cart_revision_conflict' });
        expect(second.revision).toBe(2);
        const denied = yield* Effect.flip(
          h.confirm(principalA, scope, baseOf(second), termsRefOf('120', 2), {
            ...pricedAt(script),
            purchasingContext: { verify: () => Effect.succeed({ status: 'NOT_AUTHORIZED' }) },
          }),
        );
        expect(denied).toMatchObject({ code: 'cart_authority_denied' });
      }),
  );

  suite.effect(
    'confirms the price Pricing stands behind even while TAX has not established the merchandise Tax (#1958, #1955)',
    () =>
      Effect.gen(function* confirmationRestsOnPricing() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const script: PricingScript = { amount: '100' };
        const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'), pricedAt(script));
        script.amount = '110';
        script.tax = 'NOT_ESTABLISHED';
        // Pricing proposes more and TAX has no verified Tax for it: the customer can still confirm exactly the terms shown.
        const confirmed = yield* h.confirm(principalA, scope, baseOf(first), termsRefOf('110', 1), pricedAt(script));
        expect(confirmed).toMatchObject({ outcome: 'CONFIRMED', revision: 1 });
        // The Tax stays a separate blocker of readiness, never of the confirmation.
        expect(yield* h.read(principalA, scope, pricedAt(script))).toMatchObject({
          readiness: { blockers: [{ code: 'TAX', outcome: 'UNVERIFIABLE' }], state: 'UNVERIFIABLE' },
        });
      }),
  );

  suite.effect(
    "never takes another line's change, or a removal, for the customer's confirmation of an unconfirmed price (#1955, #1956, #1972)",
    () =>
      Effect.gen(function* heldLinePrices() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const script: PricingScript = { amount: '100' };
        const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'), pricedAt(script));
        // Pricing proposes more for the held line; the customer then adds another line without confirming it.
        script.amount = '120';
        const second = yield* h.submit(principalA, scope, baseOf(first), add(h, variant(2), '1'), pricedAt(script));
        expect(yield* h.confirmationCount).toBe(1);
        expect(yield* h.read(principalA, scope, pricedAt(script))).toMatchObject({
          readiness: { blockers: [{ code: 'PRICE_RECONFIRMATION', outcome: 'REJECTED' }], state: 'NOT_READY' },
        });
        // Only an explicit confirmation of exactly the terms shown moves the baseline.
        yield* h.confirm(principalA, scope, baseOf(second), termsRefOf('120', 2), pricedAt(script));
        expect(yield* h.read(principalA, scope, pricedAt(script))).toMatchObject({ readiness: { state: 'READY' } });
        // A removal at unchanged prices keeps the remaining line confirmed, with no confirmation asked for.
        const third = yield* h.submit(
          principalA,
          scope,
          baseOf(second),
          { kind: 'REMOVE', occurrenceId: (yield* occurrenceIds(h, scope, script)).at(-1) ?? '' },
          pricedAt(script),
        );
        expect(third.outcome).toBe('REMOVED');
        expect(yield* h.read(principalA, scope, pricedAt(script))).toMatchObject({
          readiness: { blockers: [], state: 'READY' },
        });
        // A removal while Pricing proposes another price for what stays does not confirm that price.
        const fourth = yield* h.submit(principalA, scope, baseOf(third), add(h, variant(3), '1'), pricedAt(script));
        script.amount = '150';
        const fifth = yield* h.submit(
          principalA,
          scope,
          baseOf(fourth),
          { kind: 'REMOVE', occurrenceId: (yield* occurrenceIds(h, scope, script)).at(-1) ?? '' },
          pricedAt(script),
        );
        expect(fifth.outcome).toBe('REMOVED');
        expect(yield* h.read(principalA, scope, pricedAt(script))).toMatchObject({
          readiness: { blockers: [{ code: 'PRICE_RECONFIRMATION' }], state: 'NOT_READY' },
        });
      }),
  );

  suite.effect(
    'asks for the reconfirmation again once an accepted Quotation is no longer valid (#1955, #898, #2000)',
    () =>
      Effect.gen(function* expiredQuotation() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'), quotationPricing('QUOTATION'));
        // The Quotation expired on 2026-01-01; the price now is the ordinary 150. The guarantee is gone, so the customer is
        // asked to confirm the price that now stands.
        const read = yield* h.read(principalA, scope, quotationPricing('ORDINARY'));
        expect(read).toMatchObject({
          readiness: { blockers: [{ code: 'PRICE_RECONFIRMATION', outcome: 'REJECTED' }], state: 'NOT_READY' },
          state: 'OPEN_CART',
        });
      }),
  );

  suite.effect('gives the content of the Cart only against an owner disclosure of content (#1972)', () =>
    Effect.gen(function* disclosure() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'));
      const acknowledgementOnly = yield* Effect.flip(
        h.read(principalA, scope, {
          purchasingContext: {
            verify: () => Effect.succeed({ disclosure: 'ACKNOWLEDGEMENT_ONLY', status: 'VERIFIED' }),
          },
        }),
      );
      expect(acknowledgementOnly).toMatchObject({ code: 'cart_authority_denied' });
      // An acknowledgement still answers the write itself.
      const acknowledged = yield* h.submit(principalA, scope, baseOf(first), add(h, variant(2), '1'), {
        purchasingContext: { verify: () => Effect.succeed({ disclosure: 'ACKNOWLEDGEMENT_ONLY', status: 'VERIFIED' }) },
      });
      expect(acknowledged.outcome).toBe('UPDATED');
    }),
  );

  suite.effect('verifies the authority again before a stored reply is returned to a retry (#1973)', () =>
    Effect.gen(function* revokedBetween() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const invocation = randomUUID();
      yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'), {}, invocation);
      const revoked = yield* Effect.flip(
        h.submit(
          principalA,
          scope,
          noCart,
          add(h, variant(1), '1'),
          { purchasingContext: { verify: () => Effect.succeed({ status: 'NOT_AUTHORIZED' }) } },
          invocation,
        ),
      );
      expect(revoked).toMatchObject({ code: 'cart_authority_denied' });
      const unavailable = yield* Effect.flip(
        h.submit(
          principalA,
          scope,
          noCart,
          add(h, variant(1), '1'),
          { purchasingContext: { verify: () => Effect.succeed({ status: 'UNAVAILABLE' }) } },
          invocation,
        ),
      );
      expect(unavailable).toMatchObject({ code: 'cart_authority_unavailable' });
    }),
  );

  suite.effect('never replays the effect of one Guest session to another Guest session (#1973)', () =>
    Effect.gen(function* guestReplay() {
      const h = yield* harness();
      yield* h.initialize;
      const sessionA = `ccc:guest-session:${randomUUID()}`;
      const sessionB = `ccc:guest-session:${randomUUID()}`;
      const scopeA = h.guestScope(sessionA);
      const first = yield* h.submit(principalA, scopeA, noCart, add(h, variant(1), '1'));
      const overlay = makeCartOwnerAuthorizationOverlay({
        verify: () => Effect.succeed({ disclosure: 'CONTENT', status: 'VERIFIED' }),
      });
      const decide = (scope: CartScope) => {
        const facts = customerCartChangeOwnerFacts({ base: baseOf(first), contextRef, scope }, () =>
          add(h, variant(1), '1'),
        );
        return h.inScoped(
          principalA,
          (executor) =>
            overlay.authorizeReplay?.(executor, replayInput(h.operationScope(principalA), facts)) ??
            Effect.succeed('allowed' as const),
        );
      };
      expect(yield* decide(scopeA)).toBe('allowed');
      // Another session, even with a context the owner would verify, has no Cart recorded under its own scope.
      expect(yield* decide(h.guestScope(sessionB))).toBe('denied');
      // A Principal's scope never reaches a Guest's recorded effect.
      expect(yield* decide(h.principalScope(principalA))).toBe('denied');
    }),
  );

  suite.effect(
    'confirms the terms the read issued for a Cart that holds a Voucher choice: read and confirmation judge the same candidate (#2000, #1957)',
    () =>
      Effect.gen(function* confirmWithChoices() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const script: PricingScript = { amount: '100' };
        const overrides: PortOverrides = { pricing: choiceBoundPricing(script) };
        const first = yield* h.submit(principalA, scope, noCart, add(h, variant(1), '1'), overrides);
        const held = yield* h.submit(
          principalA,
          scope,
          baseOf(first),
          { choice: { kind: 'SET_CART_VOUCHER', voucherId: heldVoucher }, kind: 'CHOICE' },
          overrides,
        );
        script.amount = '110';
        const shown = yield* h.read(principalA, scope, overrides);
        const issued = 'amounts' in shown ? shown.amounts.termsRef : undefined;
        expect(issued).toContain(heldVoucher);
        const confirmed = yield* h.confirm(principalA, scope, baseOf(held), issued ?? '', overrides);
        expect(confirmed).toMatchObject({ outcome: 'CONFIRMED' });
        expect(yield* h.read(principalA, scope, overrides)).toMatchObject({ readiness: { state: 'READY' } });
      }),
  );
});
