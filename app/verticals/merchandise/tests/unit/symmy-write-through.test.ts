// @rstest-environment happy-dom
import { catalogApi } from '@app/catalog/api';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { inventoryApi } from '@app/inventory/api';
import { ImportSourceAssertionPayloadSchema } from '@app/inventory/source-import';
import { pricingApi } from '@app/pricing/api';
import { RevisePricePayloadSchema } from '@app/pricing-contracts/revise-price';
import { RevisePriceActionUnavailableProblemSchema } from '@app/pricing-contracts/revise-price/api';
import { browserNetwork, pinTestDocument, shellGatewayIssuer } from '@app/shared-contracts/testing/http-double';
import { symmyIntegrationApi } from '@app/symmy-integration/api';
import { Effect, Schema } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import type { HttpApiEndpoint } from 'effect/http-api';
import { expect, it } from 'effect-rstest';
import { writeThroughSymmyVariant } from '../../src/routes/[lang]/provoz/produkty/symmy-write-through.ts';

const bases = {
  catalog: '/catalog-api',
  inventory: '/inventory-api',
  pricing: '/pricing-api',
  'symmy-integration': '/symmy-integration-api',
} as const;
const catalog = catalogApi.groups.productPage.endpoints.execute.prefix(bases.catalog);
const symmy = symmyIntegrationApi.groups.symmyCompanyStockSource.endpoints.execute.prefix(bases['symmy-integration']);
const prices = pricingApi.prefix(bases.pricing).groups;
const inventory = inventoryApi.prefix(bases.inventory).groups;
const grantPrice = prices.grantExternalPriceSourceAuthorityAction.endpoints.execute;
const revise = prices.revisePriceAction.endpoints.execute;
const grantStock = inventory.grantStaffStockSourceAuthorityAction.endpoints.execute;
const importStock = inventory.importSourceAssertionAction.endpoints.execute;
const receipt = inventory.stockReceiptAction.endpoints.execute;
const issue = inventory.stockIssueAction.endpoints.execute;

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const ref = <const M extends string, const R extends string>(moduleId: M, kind: R, n: number) => ({
  moduleId,
  resourceId: id(n),
  resourceType: `${moduleId}.${kind}` as const,
  tenantId,
});
const productRef = ref('commerce.catalog', 'product', 2);
const variantRef = ref('commerce.catalog', 'variant', 3);
const unitRef = ref('commerce.catalog', 'product-unit', 4);
const priceRef = ref('commerce.pricing', 'price', 5);
const positionRef = ref('commerce.inventory', 'stock-position', 6);
const stockItemRef = ref('commerce.inventory', 'stock-item', 7);
const customerConfigurationId = 'akros-shop';
const reason = 'Oprava podle inventury';
const input = {
  catalogProductId: productRef.resourceId,
  catalogVariantId: variantRef.resourceId,
  reason: `  ${reason}  `,
};
const instant = '2024-07-15T08:00:00.000Z';
const localized = { kind: 'MISSING_TRANSLATION', requestedLocale: 'cs' } as const;
const unitBasis = { quantity: '1', unitRef };
const identityKey = {
  catalogSelection: { productRef, variantRef },
  commercialScope: { channelId: 'B2C', marketId: 'cz', sellingLegalEntityId: id(8) },
  currencyCode: 'CZK',
  priceGroupSelector: { kind: 'NO_GROUP' },
  unitBasis,
} as const;
const revision = {
  effectiveFrom: instant,
  monetaryAmount: { amount: '6', currencyCode: 'CZK' },
  monetaryBoundary: 'PRE_TAX',
  revision: 4,
  revisionId: id(9),
} as const;
const effectivePeriod = { effectiveFrom: instant, effectiveTo: null };
const current = {
  definition: { identityKey, priceRef, revision },
  effectivePeriod,
  lineage: { correctedRevisionId: null, kind: 'INITIAL', previousRevisionId: null },
} as const;
const staff = 'ontos-staff-erp-editor';
const authority = { sourceAuthorityRef: staff, sourceAuthorityVersion: '1' };
const mapping = { mappingContractRef: staff, mappingContractVersion: '1' };
const issuer = { backendId: 'symmy-erp', backendKind: 'external_business_system' } as const;
const externalKey = (identifierKind: 'ITEM' | 'LOCATION', externalValue: string) => ({
  customerConfigurationId,
  externalScope: 'akros',
  externalValue,
  identifierKind,
  issuer,
  namespace: 'symmy-stock',
  tenantId,
});
const stockGrant = {
  coverageEffectIds: [id(10)],
  issuer,
  itemExternalKey: externalKey('ITEM', 'ERP-42'),
  locationExternalKey: externalKey('LOCATION', 'WH-3'),
  orderingEvidence: { _tag: 'SOURCE_REVISION', revision: '83' },
  selectedAt: instant,
} as const;
const quantity = { amount: '11', unitRef };

// Serve only published method/path pairs. Replies are the endpoint's wire type; the production client decodes them.
type Post = HttpApiEndpoint.Constraint & { readonly method: 'POST'; readonly path: HttpRouter.PathInput };
type WireReply<E extends Post> = HttpApiEndpoint.Success<E> extends Schema.toCodecJson<infer S> ? S['Encoded'] : never;
const answer =
  <E extends Post>(endpoint: E) =>
  (body: () => WireReply<E>) =>
    HttpRouter.add(endpoint.method, endpoint.path, () => Effect.succeed(HttpServerResponse.jsonUnsafe(body())));

const temporarilyUnavailable = RevisePriceActionUnavailableProblemSchema.make({
  code: 'price_persistence_unavailable',
  detail: 'Try again',
  retryable: true,
  status: 503,
  title: 'Unavailable',
  type: 'urn:test:unavailable',
});
const proposed = Schema.decodeSync(ActionProposalAcceptedSchema)({
  _tag: 'ActionProposalAccepted',
  expiresAt: '2099-01-01T00:00:00.000Z',
  proposalId: id(11),
});

const owners = () => {
  const writes: { authorization: string | undefined; body: Schema.Json; key: string | undefined; path: string }[] = [];
  const state = { rejectImport: false, retryRevision: true, wms: false };
  const write = (
    endpoint: Post,
    reply: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest>,
  ) =>
    HttpRouter.add(endpoint.method, endpoint.path, (request) =>
      Effect.gen(function* receiveWrite() {
        const body = yield* request.json.pipe(Effect.orDie);
        writes.push({
          authorization: request.headers.authorization,
          body,
          key: request.headers['idempotency-key'],
          path: request.url,
        });
        return yield* reply;
      }),
    );
  const approval = HttpServerResponse.schemaJson(ActionProposalAcceptedSchema)(proposed, { status: 202 }).pipe(
    Effect.orDie,
  );
  const network = browserNetwork(
    shellGatewayIssuer(bases).application,
    answer(catalog)(() => ({
      count: 1,
      items: [
        {
          categories: [],
          lifecycle: 'ACTIVE',
          localized,
          media: [],
          productRef,
          revision: 1,
          variants: [{ lifecycle: 'ACTIVE', localized, options: [], variantRef }],
        },
      ],
    })),
    answer(symmy)(() => ({ customerConfigurationIds: [customerConfigurationId] })),
    answer(prices.externalPriceSourceScopes.endpoints.execute)(() => ({
      scopes: [
        { channelId: 'B2C', currencyCode: 'CZK', marketId: 'cz', unitId: unitRef.resourceId, unitQuantity: '1' },
      ],
    })),
    answer(prices.catalogPagePrices.endpoints.execute)(() => ({
      _tag: 'CATALOG_PAGE_PRICED',
      effectiveAt: instant,
      prices: [
        {
          _tag: 'PRICE_FOUND',
          catalogSelection: { productRef, variantRef },
          channelId: 'B2C',
          priceGroupSelector: { kind: 'NO_GROUP' },
          priceRef,
          priceRevision: { ...revision, revision: 3, revisionId: id(12) },
          quantityTiers: { _tag: 'QUANTITY_TIERS_CURRENT', tiers: [] },
          unitBasis,
        },
      ],
    })),
    answer(prices.priceSchedule.endpoints.execute)(() => ({
      outcome: 'PRICE_SCHEDULE_CURRENT',
      schedule: { current, future: [], observedAt: instant, priceRef, revisions: [current], scheduleRevision: 17 },
    })),
    write(
      grantPrice,
      Effect.succeed(
        HttpServerResponse.jsonUnsafe({ outcome: 'STORED', verifiedAt: instant } satisfies WireReply<
          typeof grantPrice
        >),
      ),
    ),
    write(
      revise,
      Effect.gen(function* revisePrice() {
        if (state.retryRevision) {
          state.retryRevision = false;
          return yield* HttpServerResponse.schemaJson(RevisePriceActionUnavailableProblemSchema)(
            temporarilyUnavailable,
            {
              status: 503,
            },
          ).pipe(Effect.orDie);
        }
        const change = yield* HttpServerRequest.schemaBodyJson(RevisePricePayloadSchema).pipe(Effect.orDie);
        if (change.intent !== 'VALUE_ONLY_CURRENT' || change.effectiveFrom === undefined) {
          return yield* Effect.die('Expected an effective current price change');
        }
        const next = {
          ...current,
          definition: {
            ...current.definition,
            revision: {
              ...revision,
              effectiveFrom: change.effectiveFrom,
              monetaryAmount: change.monetaryAmount,
              revision: 5,
              revisionId: id(13),
            },
          },
          effectivePeriod: { effectiveFrom: change.effectiveFrom, effectiveTo: null },
          lineage: { correctedRevisionId: null, kind: 'VALUE_ONLY_CURRENT', previousRevisionId: revision.revisionId },
        } as const;
        return HttpServerResponse.jsonUnsafe({ outcome: 'PRICE_REVISION_CREATED', revision: next } satisfies WireReply<
          typeof revise
        >);
      }),
    ),
    answer(inventory.catalogVariantOnHandPage.endpoints.execute)(() => ({
      backend: state.wms
        ? { backendId: 'ontos-wms', kind: 'ontos_wms' }
        : { backendId: issuer.backendId, kind: issuer.backendKind },
      customerConfigurationId,
      items: [
        {
          outcome: 'ON_HAND',
          positions: [
            {
              onHand: state.wms
                ? { _tag: 'OWNER_RECORDED', observedAt: instant, quantity }
                : { _tag: 'SOURCE_REPORTED', quantity, receivedAt: instant, sourceObservedAt: instant },
              positionRef,
              stockLocation: { displayName: 'Sklad', ref: ref('commerce.inventory', 'stock-location', 14) },
            },
          ],
          stockItem: {
            bindingRef: ref('commerce.inventory', 'catalog-to-stock-binding', 15),
            exactSelectionMeaning: { id: 'catalog-variant:3', kind: 'PRODUCT_VARIANT' },
            stockItemRef,
            unitRef,
          },
          total: quantity,
          variantRef,
        },
      ],
      purpose: 'INFORMATIONAL_DISPLAY',
      sharingEligibility: 'NOT_EVALUATED',
    })),
    write(grantStock, Effect.succeed(HttpServerResponse.jsonUnsafe(stockGrant satisfies WireReply<typeof grantStock>))),
    write(
      importStock,
      Effect.gen(function* importAssertion() {
        const {
          items: [item],
        } = yield* HttpServerRequest.schemaBodyJson(ImportSourceAssertionPayloadSchema).pipe(Effect.orDie);
        if (item === undefined) {
          return yield* Effect.die('Expected an inventory assertion');
        }
        return HttpServerResponse.jsonUnsafe({
          items: [
            state.rejectImport
              ? { assertionId: item.assertionId, reason: 'Newer ERP revision', status: 'STALE' }
              : { assertionId: item.assertionId, postEffectOnHand: item.quantity, status: 'ACCEPTED' },
          ],
          summary: {
            accepted: state.rejectImport ? 0 : 1,
            allItemsDeterminate: true,
            duplicates: 0,
            indeterminate: 0,
            rejected: 0,
            stale: state.rejectImport ? 1 : 0,
          },
        } satisfies WireReply<typeof importStock>);
      }),
    ),
    write(receipt, approval),
    write(issue, approval),
  );
  return { network, state, writes };
};

it.live(
  'writes the current price and ERP stock under staff authority, replays only the failed write, and does not report refused or proposed stock as saved',
  () => {
    const { network, state, writes } = owners();
    return Effect.gen(function* exerciseOwners() {
      yield* pinTestDocument;
      const result = yield* writeThroughSymmyVariant({ ...input, priceNet: '7,330', stockDelta: 2.5 });
      expect(result).toEqual({ stock: { after: 13.5, before: 11 } });
      expect(writes.map(({ path }) => path)).toEqual([
        grantPrice.path,
        revise.path,
        revise.path,
        grantStock.path,
        importStock.path,
      ]);
      const [grant, first, retry, qualify, imported] = writes;
      expect(grant?.body).toEqual({
        authority,
        effectivePeriod: { effectiveFrom: '2020-01-01T00:00:00.000Z' },
        exactIdentityKey: identityKey,
        mapping,
        reason,
        verificationRef: staff,
      });
      expect(retry?.body).toEqual(first?.body);
      expect(first?.key).toBe(retry?.key);
      expect(first?.authorization).toMatch(/^Bearer pricing-assertion-/u);
      expect(retry?.authorization).toMatch(/^Bearer pricing-assertion-/u);
      expect(retry?.authorization).not.toBe(first?.authorization);
      const change = Schema.decodeUnknownSync(RevisePricePayloadSchema)(retry?.body);
      if (change.intent !== 'VALUE_ONLY_CURRENT') {
        return yield* Effect.die('Expected a revision of the current price');
      }
      const monetaryAmount = { amount: '7.33', currencyCode: 'CZK' };
      expect(change).toMatchObject({
        effectiveFrom: expect.any(String),
        expectedCurrent: {
          effectivePeriod,
          priceRef,
          revision: 4,
          revisionId: revision.revisionId,
          scheduleRevision: 17,
        },
        monetaryAmount,
        priceRef,
        reason,
        sourceAssertion: {
          lineage: { kind: 'INITIAL' },
          mapping,
          originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis },
          sourceAuthority: authority,
          sourceRecord: {
            sourceChangeCorrelation: `ontos-admin:${change.sourceAssertion.sourceRecord.sourceRecordVersion}`,
            sourceRecordRef: priceRef.resourceId,
            sourceSystem: { ownerModuleId: 'commerce.catalog', sourceSystemRef: staff },
          },
          timing: {
            importedAt: change.effectiveFrom,
            ownerBusinessEffectiveAt: change.effectiveFrom,
            sourceEffectiveAt: change.effectiveFrom,
          },
        },
      });
      expect(qualify?.body).toEqual({ customerConfigurationId, positionRef, reason });
      const assertion = Schema.decodeUnknownSync(ImportSourceAssertionPayloadSchema)(imported?.body);
      const [item] = assertion.items;
      if (item === undefined) {
        return yield* Effect.die('Expected an inventory assertion');
      }
      expect(assertion).toMatchObject({
        authorizationTargetRef: positionRef,
        items: [
          {
            businessObservedAt: item.receivedAt,
            coverage: [
              {
                assertionId: item.assertionId,
                effectId: id(10),
                ownerEvidenceRef: item.ownerEvidenceRef,
                relation: 'INCLUDES',
              },
            ],
            customerConfigurationId,
            factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
            issuer,
            itemExternalKey: stockGrant.itemExternalKey,
            locationExternalKey: stockGrant.locationExternalKey,
            orderingEvidence: stockGrant.orderingEvidence,
            ownerEvidenceRef: expect.stringMatching(/^ontos-staff:.+/u),
            positionRef,
            quantity: { amount: '13.5', unitRef },
            sourceReference: `ontos-staff:${item.assertionId}`,
          },
        ],
      });

      state.rejectImport = true;
      expect(yield* Effect.flip(writeThroughSymmyVariant({ ...input, stockOnHand: '9' }))).toBe(
        'Sklad nepřijal nový stav (STALE)',
      );
      state.wms = true;
      expect(yield* Effect.flip(writeThroughSymmyVariant({ ...input, stockDelta: 3 }))).toBe(
        'Příjem na sklad čeká na schválení',
      );
      expect(yield* Effect.flip(writeThroughSymmyVariant({ ...input, stockOnHand: '7' }))).toBe(
        'Výdej ze skladu čeká na schválení',
      );
      expect(writes.slice(5).map(({ path }) => path)).toEqual([
        grantStock.path,
        importStock.path,
        receipt.path,
        issue.path,
      ]);
      expect(writes.at(-2)?.body).toMatchObject({
        customerConfigurationId,
        positionRef,
        quantity: { amount: '3', unitRef },
        reason: { code: 'STAFF_RECEIPT', reference: reason },
        stockItemRef,
      });
      expect(writes.at(-1)?.body).toMatchObject({
        customerConfigurationId,
        positionRef,
        quantity: { amount: '4', unitRef },
        reason: { code: 'STAFF_ISSUE', reference: reason },
        stockItemRef,
      });
      const keys = writes.map(({ key }) => key);
      for (const key of keys) {
        expect(key).toMatch(/\S/u);
      }
      expect(new Set(keys).size).toBe(writes.length - 1);
      return yield* Effect.void;
    }).pipe(Effect.provide(network));
  },
);
