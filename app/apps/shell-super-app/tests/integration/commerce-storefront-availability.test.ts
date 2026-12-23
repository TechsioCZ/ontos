import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { AvailabilityConsumerResponseSchema } from '../../../../packages/availability-contracts/src/domain/current-availability.ts';
import {
  StorefrontProductVariantAvailabilityResponseSchema,
  StorefrontProductsDetailResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/products.ts';
import { issueDelegatedGatewayContext } from '../../../../packages/shared-contracts/src/gateway-context-api-key.ts';
import { sealGuestPurchasingContext } from '../../../../verticals/commerce-customer-context/tests/support/storefront-purchasing-context.fixture.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { customerConfigurationId, seedStock, seedZeroStock } from '../support/commerce-storefront-availability.ts';
import { unitOfVariant } from '../support/commerce-storefront-price.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import {
  ComposedFixtureFailure,
  diagnostics,
  inventory,
  makeWorld,
  productRequests,
  send,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * Customer Context, Catalog, Assortment and Inventory to Availability, and into the storefront (#874, #1805, #1427
 * RD-03), through the real Shell, edge and owner processes over one case database, with nothing substituted. The
 * purchasing context reference is sealed by a Customer Context fixture: this world runs no Pricing, so it cannot issue
 * one, and the storefront therefore claims nothing.
 */
const composed = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

const { apiPrefix } = shellAuthenticationApiContract;
const AnswerSchema = Schema.fromJsonString(Schema.toCodecJson(AvailabilityConsumerResponseSchema));
const DetailSchema = Schema.fromJsonString(StorefrontProductsDetailResponseSchema);
const StorefrontAvailabilitySchema = Schema.fromJsonString(StorefrontProductVariantAvailabilityResponseSchema);

interface Subject {
  readonly productId: string;
  /** The Product Unit Catalog states this Variant's quantity in. */
  readonly unitId: string;
  readonly variantId: string;
}

const catalogRef = (resourceType: string, resourceId: string, tenantId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});

/** The registered Availability HTTP API, under a credential the Shell issues exactly as it issues the edge's. */
const purchasingContextKey = 'ZDI0LWNvbXBvc2VkLXB1cmNoYXNpbmctY29udGV4dCE=';

const availabilityApi = Effect.fn(function* availabilityApi(world: World) {
  const token = yield* world.accessToken(world.storefront);
  return Effect.fn(function* ask(
    subject: Subject,
    quantity: string,
    options: {
      /** A credential sent instead of the delegated one. */
      readonly bearer?: string;
      readonly contextRef?: string;
      readonly previousResultRef?: string;
      readonly unitId?: string;
      readonly unitTenantId?: string;
    } = {},
  ) {
    const issued = yield* issueDelegatedGatewayContext(
      {
        audience: 'availability',
        compositionRevision: world.compositionRevision,
        exchangeId: yield* uuid,
        legalEntityScope: 'subject',
        subject: { _tag: 'Assertion', sourceAssertion: token },
      },
      {
        apiKey: Redacted.make(world.edgeModule.secret),
        baseUrl: `${world.shellOrigin}${apiPrefix}`,
        requestCorrelation: 'd24-availability',
      },
    ).pipe(Effect.orDie);
    const { tenantA } = world;
    const sealed = yield* sealGuestPurchasingContext({
      keyBase64: purchasingContextKey,
      marketId: world.marketId,
      principalId: world.storefront.principalId,
      sellingLegalEntityId: world.companyA,
      storefrontAppId: 'shop-cz',
      tenantId: tenantA,
    });
    const body = {
      contextResolutionRef: options.contextRef ?? sealed,
      quantity: {
        amount: quantity,
        unitRef: catalogRef(
          'commerce.catalog.product-unit',
          options.unitId ?? subject.unitId,
          options.unitTenantId ?? tenantA,
        ),
      },
      representedInBundle: false,
      requestedUse: 'INFORMATIONAL',
      selection: {
        productRef: catalogRef('commerce.catalog.product', subject.productId, tenantA),
        variantRef: catalogRef('commerce.catalog.variant', subject.variantId, tenantA),
      },
    };
    return yield* send(`${world.availabilityOrigin}/availability-api/reads/current-availability`, {
      body: JSON.stringify(
        options.previousResultRef === undefined ? body : { ...body, previousResultRef: options.previousResultRef },
      ),
      headers: {
        authorization: `Bearer ${options.bearer ?? issued.token}`,
        'content-type': 'application/json',
        'x-correlation-id': 'd24-availability',
        'x-ontos-composition-revision': issued.compositionRevision,
      },
      method: 'POST',
    });
  });
});

/** The sellable Variants Catalog recorded for a seeded Product. */
const activeVariantsOf = Effect.fn(function* activeVariantsOf(accessCase: AccessAdminCase, productId: string) {
  const rows = yield* accessCase.admin
    .unsafe<{ readonly variant_id: string }>(
      `select variant_id from catalog.product_variants
       where product_id = '${productId}' and lifecycle_state = 'ACTIVE' and combination_key is not null
       order by variant_id`,
    )
    .pipe(Effect.orDie);
  return rows.map((row) => row.variant_id);
});

/**
 * Two Catalog Products with their Product Units, an Assortment rule that shows them, and Inventory's stock: 3 usable
 * units for one Variant, a proven empty set for a second and no binding for the third. No PURCHASE rule is published.
 */
const stockedWorld = Effect.fn(function* stockedWorld(accessCase: AccessAdminCase) {
  const world = yield* makeWorld(accessCase, composed, {
    availability: { customerConfigurationId, purchasingContextKey },
    routeDeadlineMillis: 60_000,
  });
  const [first, second] = yield* seedCatalogProducts(accessCase, { count: 2, tenantId: world.tenantA });
  if (first === undefined || second === undefined) {
    return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce two Products' });
  }
  const bind = yield* assortmentPolicyOf(accessCase, {
    legalEntityId: world.companyA,
    marketId: world.marketId,
    storefrontApplicationId: world.applicationId,
    tenantId: world.tenantA,
  });
  yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
  const [stockedVariant = '', emptyVariant = ''] = yield* activeVariantsOf(accessCase, first.productId);
  const [unboundVariant = ''] = yield* activeVariantsOf(accessCase, second.productId);
  const subjectOf = Effect.fn(function* subjectOf(productId: string, variantId: string) {
    return { productId, unitId: yield* unitOfVariant(accessCase, variantId), variantId } satisfies Subject;
  });
  const stocked = yield* subjectOf(first.productId, stockedVariant);
  const empty = yield* subjectOf(first.productId, emptyVariant);
  const unbound = yield* subjectOf(second.productId, unboundVariant);
  const stock = yield* seedStock(accessCase, {
    legalEntityId: world.companyA,
    marketId: world.marketId,
    storefrontAppId: 'shop-cz',
    tenantId: world.tenantA,
    unitId: stocked.unitId,
    variants: [
      {
        ...stocked,
        // 3 usable units, and 10 more in a Position that is shared into no context (#1243).
        positions: [
          { onHand: '3', shared: true },
          { onHand: '10', shared: false },
        ],
      },
      { ...empty, positions: [] },
    ],
  });
  const [usablePosition = '', unsharedPosition = ''] = stock.positionIds[0] ?? [];
  const ask = yield* availabilityApi(world);
  const variantLabels = new Map([
    [stocked.variantId, 'stocked'],
    [empty.variantId, 'empty-set'],
  ]);
  const decide = Effect.fn(function* decide(subject: Subject, quantity: string, options: { unitId?: string } = {}) {
    const answer = yield* ask(subject, quantity, options);
    const log = answer.status === 200 ? '' : yield* diagnostics(world);
    expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
    const { currentDecision } = Schema.decodeUnknownSync(AnswerSchema)(answer.text);
    yield* Effect.logInfo({
      authority: currentDecision.authority,
      currentness: currentDecision.currentness,
      event: 'availability-acceptance',
      outcome: currentDecision.outcome,
      quantity,
      reasons: currentDecision.reasons.join(','),
      variant: variantLabels.get(subject.variantId) ?? 'unbound',
    });
    return currentDecision;
  });
  return { ask, bind, decide, empty, stock, stocked, unbound, unsharedPosition, usablePosition, world };
});

/** Every row of every owner that a Reservation, commitment, Order or Payment would add. */
const commitmentsOf = Effect.fn(function* commitmentsOf(accessCase: AccessAdminCase) {
  const rows = yield* accessCase.admin
    .unsafe<{ readonly commitments: string }>(
      `select ((select count(*) from inventory.reservation_create_effects)
            + (select count(*) from inventory.reservation_confirmations)
            + (select count(*) from inventory.commitment_protections))::text as commitments`,
    )
    .pipe(Effect.orDie);
  return rows[0]?.commitments;
});

/** The distinct PURCHASE outcomes Assortment has recorded evidence for. */
const purchaseOutcomesOf = Effect.fn(function* purchaseOutcomesOf(accessCase: AccessAdminCase) {
  const rows = yield* accessCase.admin
    .unsafe<{ readonly outcome: string }>(
      `select distinct outcome from assortment.assortment_decision_evidence
       where request_json ->> 'decisionPurpose' = 'PURCHASE' order by outcome`,
    )
    .pipe(Effect.orDie);
  return rows.map((row) => row.outcome);
});

const decidesFromOwnerFacts = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* storefrontAvailability() {
      const { ask, bind, decide, empty, stock, stocked, unbound, unsharedPosition, usablePosition, world } =
        yield* stockedWorld(accessCase);
      const { unitId } = stocked;

      /*
       * A published VISIBILITY rule makes nothing purchasable. `INDETERMINATE`, not `SOURCE_UNAVAILABLE`: Catalog stated
       * the meaning and Inventory answered, and only the owners' verification failed.
       */
      const unpublished = yield* decide(stocked, '2');
      expect(unpublished).toMatchObject({
        currentness: 'INDETERMINATE',
        materialEvidence: [],
        outcome: 'INDETERMINATE',
        reasons: ['INDETERMINATE'],
        reservationProof: 'NOT_PROVIDED',
      });
      expect(yield* purchaseOutcomesOf(accessCase)).toStrictEqual([]);
      yield* bind({ effect: 'ALLOW', purpose: 'PURCHASE' }).pipe(Effect.orDie);

      // Row 1 and row 5: 3 provably usable units; the exact subject, no Reservation and no delivery promise.
      const two = yield* decide(stocked, '2');
      expect(two).toMatchObject({
        authority: 'INFORMATIONAL_ONLY',
        currentness: 'OWNER_VERIFIED_CURRENT',
        deliveryBoundary: { carrierAndMethod: 'NOT_ASSESSED', exactDestination: 'NOT_ASSESSED' },
        outcome: 'AVAILABLE',
        quantity: { amount: '2', unitRef: { resourceId: unitId } },
        reasons: ['WHOLE_REQUEST_SUPPORTED'],
        reservationProof: 'NOT_PROVIDED',
        selection: { variantRef: { resourceId: stocked.variantId } },
        useBoundary: { kind: 'INFORMATIONAL' },
      });
      expect(two.materialEvidence.map(({ owner }) => owner).toSorted()).toEqual([
        'ASSORTMENT',
        'AVAILABILITY_POLICY',
        'CATALOG',
        'COMMERCE_PURCHASING_CONTEXT',
        'INVENTORY',
      ]);
      const five = yield* decide(stocked, '5');
      expect(five).toMatchObject({
        currentness: 'OWNER_VERIFIED_CURRENT',
        outcome: 'UNAVAILABLE',
        reasons: ['INSUFFICIENT_REUSABLE_QUANTITY'],
      });

      expect(yield* purchaseOutcomesOf(accessCase)).toStrictEqual(['ELIGIBLE']);

      // The owner's own DENY ends every claim, positive or negative, and its end restores them.
      const denial = yield* bind({
        effect: 'DENY',
        purpose: 'PURCHASE',
        selector: { productId: stocked.productId },
      }).pipe(Effect.orDie);
      for (const subject of [stocked, empty]) {
        expect(yield* decide(subject, '1')).toMatchObject({
          currentness: 'INDETERMINATE',
          materialEvidence: [],
          outcome: 'INDETERMINATE',
        });
      }
      expect(yield* purchaseOutcomesOf(accessCase)).toContain('INELIGIBLE');
      yield* denial.end().pipe(Effect.orDie);
      expect((yield* decide(stocked, '2')).outcome).toBe('AVAILABLE');

      // Row 2: a proven empty set is a negative; a missing binding or a stale quantity is not.
      expect(yield* decide(empty, '1')).toMatchObject({
        currentness: 'OWNER_VERIFIED_CURRENT',
        outcome: 'UNAVAILABLE',
        reasons: ['COMPLETE_EMPTY_SET'],
      });
      expect(yield* decide(unbound, '1')).toMatchObject({
        authority: 'INFORMATIONAL_ONLY',
        currentness: 'INDETERMINATE',
        outcome: 'INDETERMINATE',
        reasons: ['SOURCE_UNAVAILABLE'],
      });
      const onHand = (position: string, assignment: string) =>
        world.sql(`update inventory.stock_positions set ${assignment} where stock_position_id = '${position}'`);
      yield* onHand(
        usablePosition,
        `on_hand_state = 'UNKNOWN', on_hand_amount = null,
                on_hand_evidence_ref = null, on_hand_observed_at = null`,
      );
      const unknown = yield* decide(stocked, '2');
      expect(unknown.outcome).toBe('INDETERMINATE');
      expect(unknown.reasons).toContain('UNKNOWN');

      // Row 3: every use reads Current facts again. A changed Position, sharing or backend changes the answer.
      yield* onHand(
        usablePosition,
        `on_hand_state = 'CURRENT', on_hand_amount = 8,
                on_hand_evidence_ref = 'recounted', on_hand_observed_at = now(), revision = revision + 1`,
      );
      expect((yield* decide(stocked, '5')).outcome).toBe('AVAILABLE');
      // The sharing relation of the usable Position ends: Inventory keeps it, it no longer applies.
      yield* world.sql(
        `update inventory.stock_sharing_eligibilities
                   set lifecycle_state = 'ENDED', effective_to = now(), current_revision = current_revision + 1
                 where stock_position_id = '${usablePosition}'`,
      );
      const withdrawn = yield* decide(stocked, '2');
      expect(withdrawn.outcome).toBe('UNAVAILABLE');
      yield* world.sql(
        `insert into inventory.stock_sharing_eligibilities
                   (eligibility_id, tenant_id, customer_configuration_id, owner_configuration_id, stock_position_id,
                    selling_legal_entity_id, channel, commerce_market_id, storefront_app_id, lifecycle_state,
                    current_revision, effective_from, commerce_validation_evidence_ref, commerce_validation_observed_at)
                 values (gen_random_uuid(), '${world.tenantA}', '${customerConfigurationId}',
                   '${stock.configurationId}', '${unsharedPosition}', '${world.companyA}', 'B2C', '${world.marketId}',
                   'shop-cz', 'CURRENT', 1, now() - interval '1 hour', 'commerce-owner-proof', now())`,
      );
      expect((yield* decide(stocked, '10')).outcome).toBe('AVAILABLE');
      // An earlier result is not retained and cannot be presented.
      const replayed = yield* ask(stocked, '2', { previousResultRef: 'earlier-result' });
      expect(replayed.status).toBe(503);
      // A caller without the delegated credential of an admitted module gets nothing for the same well-formed question.
      const direct = yield* ask(stocked, '2', { bearer: yield* world.accessToken(world.storefront) });
      expect(direct.status).toBe(401);
      expect(direct.text).not.toContain(stocked.variantId);
      // A context sealed for another selling company establishes no subject under this one.
      const foreignContext = yield* sealGuestPurchasingContext({
        keyBase64: purchasingContextKey,
        marketId: world.marketId,
        principalId: world.storefront.principalId,
        sellingLegalEntityId: world.siblingCompany,
        storefrontAppId: 'shop-cz',
        tenantId: world.tenantA,
      });
      expect((yield* ask(stocked, '2', { contextRef: foreignContext })).status).toBe(503);
      // A quantity stated against another Tenant's Unit is not this Tenant's question.
      expect((yield* ask(stocked, '2', { unitTenantId: yield* uuid })).status).toBe(503);

      // A quantity Catalog's whole-piece Unit cannot state, and another Product's Unit, claim nothing in either way.
      const unstated = { currentness: 'INDETERMINATE', outcome: 'INDETERMINATE', reasons: ['SOURCE_UNAVAILABLE'] };
      expect(yield* decide(stocked, '1.5')).toMatchObject(unstated);
      expect(yield* decide(stocked, '2', { unitId: unbound.unitId })).toMatchObject(unstated);
      // A Variant Catalog no longer sells is not answered from what Inventory still records, not even negatively.
      yield* world.sql(
        `update catalog.product_variants
         set lifecycle_state = 'RETIRED', combination_key = null, combination_axis_revision = null
         where variant_id = '${empty.variantId}'`,
      );
      expect(yield* decide(empty, '1')).toMatchObject(unstated);

      // Through the storefront no context can be issued here, so a requested availability is never claimed (RD-03).
      const requests = productRequests(world, yield* world.accessToken(world.storefront));
      const storefront = Effect.fn(function* storefront(subject: Subject, quantity: string) {
        const answer = yield* requests.availability(
          subject.productId,
          subject.variantId,
          `locale=en&quantity=${quantity}&unitId=${unitId}`,
        );
        const log = answer.status === 200 ? '' : yield* diagnostics(world);
        expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
        return Schema.decodeUnknownSync(StorefrontAvailabilitySchema)(answer.text);
      });
      expect(yield* storefront(stocked, '10')).toStrictEqual({
        availability: {
          authority: 'INFORMATIONAL_ONLY',
          outcome: 'INDETERMINATE',
          quantity: '10',
          reservationProof: 'NOT_PROVIDED',
          unitId,
          variantId: stocked.variantId,
        },
        channel: 'B2C',
        notices: [expect.objectContaining({ code: 'AVAILABILITY_INDETERMINATE' })],
        productId: stocked.productId,
        // No owner concluded the availability, so none is named as its supplier.
        provenance: { visibility: 'commerce.assortment.api.storefront-product-visibility' },
        visibilityContext: 'PUBLIC',
      });
      // The Product detail answers its own facts and asks no availability at all.
      const unasked = yield* requests.detail(stocked.productId, 'locale=en');
      expect(Schema.decodeUnknownSync(DetailSchema)(unasked.text).name).toBe('Observed sample');
      expect(unasked.text).not.toContain('availability');
      // A Variant the visible Product does not list is an invalid request, neither confirmed nor denied.
      const unrecorded = yield* requests.availability(
        stocked.productId,
        unbound.variantId,
        `locale=en&quantity=1&unitId=${unitId}`,
      );
      expect(unrecorded.status).toBe(400);

      /*
       * A changed selected backend (row 3) is not provable here: Inventory changes it only through a cutover, for
       * which it publishes no operation. The evaluator's own tests cover the authority mismatch.
       */

      const zero = yield* seedZeroStock(accessCase, {
        ...unbound,
        backendConfigurationId: stock.configurationId,
        legalEntityId: world.companyA,
        marketId: world.marketId,
        storefrontAppId: 'shop-cz',
        tenantId: world.tenantA,
      });
      expect(yield* decide(unbound, '1')).toMatchObject({
        currentness: 'OWNER_VERIFIED_CURRENT',
        outcome: 'UNAVAILABLE',
        reasons: ['CURRENT_ZERO'],
      });
      expect(yield* zero.recount()).toStrictEqual({ positionId: zero.positionId, revision: 2 });
      expect((yield* decide(unbound, '5')).outcome).toBe('AVAILABLE');
      expect((yield* decide(unbound, '6')).outcome).toBe('UNAVAILABLE');

      // Row 4: Inventory down after the subject is verified, then a subject that cannot be established.
      const stockProcess = world.processes.get(inventory);
      if (stockProcess === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'Inventory is not running' });
      }
      yield* stockProcess.child.kill().pipe(Effect.orDie);
      expect(yield* decide(stocked, '2')).toMatchObject({
        currentness: 'INDETERMINATE',
        outcome: 'INDETERMINATE',
        reasons: ['SOURCE_UNAVAILABLE'],
      });
      // A reference Customer Context does not verify establishes no subject: no decision at all.
      expect((yield* ask(stocked, '2', { contextRef: 'ccc:storefront:unknown' })).status).toBe(503);
      // Asking decides nothing for anyone: no Reservation, confirmation or commitment protection exists.
      expect(yield* commitmentsOf(accessCase)).toBe('0');
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'availability on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'decides from real Customer Context, Catalog, Assortment and Inventory reads, and claims nothing through an unpriced storefront',
      () => decidesFromOwnerFacts,
      1_200_000,
    );
  },
);
