// @rstest-environment happy-dom
import { catalogApi } from '@app/catalog/api';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { inventoryApi } from '@app/inventory/api';
import { GrantStaffStockSourceAuthorityPayloadSchema } from '@app/inventory/api/grant-staff-stock-source-authority';
import { InventoryEffectOutcomeRequestSchema } from '@app/inventory/api/inventory-effect-outcome';
import { SourceCoverageEvidenceSchema } from '@app/inventory/source-assertion';
import { ImportSourceAssertionPayloadSchema } from '@app/inventory/source-import';
import { pricingApi } from '@app/pricing/api';
import { RevisePricePayloadSchema } from '@app/pricing-contracts/revise-price';
import { RevisePriceActionUnavailableProblemSchema } from '@app/pricing-contracts/revise-price/api';
import { acted, buttons, passFakeTime, settleOnFakeTimers, unmountAll } from '@app/admin-ui/testing/module-ui';
import {
  browserNetwork,
  networkIdle,
  networkQuietExcept,
  pinTestDocument,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { symmyIntegrationApi } from '@app/symmy-integration/api';
import { Effect, Latch, Option, Predicate, Schema } from 'effect';
import { constFalse, constTrue, constVoid } from 'effect/Function';
import { act, createElement } from 'react';
import { claimKeptDraft, observeKeptDraft, persistKeptDraft, reloadKeepingDrafts } from '@app/shared-contracts';
import type { RecordStockMovementResultSchema } from '../../shared/actions/record-stock-movement.ts';
import { browserRuntime } from '../../src/runtime/browser-effect-runtime.ts';
import { moduleText, mountInRoute } from '../support/module-ui.ts';
import { ProductRecordSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { checkedStockDelta, normalizeQuantity } from '@app/merchandise-storefront-contracts/order-quantity';
import { runStockProjection } from '../../src/routes/[lang]/provoz/produkty/products-api.ts';
import { MovementForm } from '../../src/routes/[lang]/provoz/produkty/product-movements.tsx';
import { VariantsPanel } from '../../src/routes/[lang]/provoz/produkty/product-eshop.tsx';
import {
  RecordStockMovementActionApi,
  RecordStockMovementPayloadSchema,
} from '../../shared/apis/record-stock-movement-action.ts';
import { recordStockMovementActionProblem } from '../../api/record-stock-movement-action-problems.ts';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import type { HttpApiEndpoint } from 'effect/http-api';
import { expect, it, rstest } from 'effect-rstest';
import type { SymmyStockSave } from '../../src/routes/[lang]/provoz/produkty/symmy-write-through.ts';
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
  merchandiseOnHand: 11,
  merchandiseTotalOnHand: 11,
  persistStock: constTrue,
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
const location = ref('commerce.inventory', 'stock-location', 14);
const effectOutcome = inventory.inventoryEffectOutcome.endpoints.execute;

// Serve only published method/path pairs. Replies are the endpoint's wire type; the production client decodes them.
type Post = HttpApiEndpoint.Constraint & { readonly method: 'POST'; readonly path: HttpRouter.PathInput };
type WireReply<E extends Post> = HttpApiEndpoint.Success<E> extends Schema.toCodecJson<infer S> ? S['Encoded'] : never;
const answer =
  <E extends Post>(endpoint: E, before: Effect.Effect<void> = Effect.void) =>
  (body: () => WireReply<E>) =>
    HttpRouter.add(endpoint.method, endpoint.path, () =>
      before.pipe(Effect.map(() => HttpServerResponse.jsonUnsafe(body()))),
    );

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

const approval = HttpServerResponse.schemaJson(ActionProposalAcceptedSchema)(proposed, { status: 202 }).pipe(
  Effect.orDie,
);

interface OwnerState {
  acceptedOnHand?: string;
  amount: string;
  assertionId: string;
  grantReply?: Effect.Effect<HttpServerResponse.HttpServerResponse>;
  loseOwnerReply: boolean;
  multiple: boolean;
  onOwnerAttempt?: () => void;
  ownerReplyGate?: Effect.Effect<void>;
  park: boolean;
  rejectImport: boolean;
  replaceBeforeGrant: boolean;
  retryRevision: boolean;
  stockReadGate?: Effect.Effect<void>;
  terminal: 'APPLIED' | 'REJECTED' | 'REQUESTED';
  wms: boolean;
}

const owners = (...applications: Parameters<typeof browserNetwork>[number][]) => {
  const writes: { authorization: string | undefined; body: Schema.Json; key: string | undefined; path: string }[] = [];
  const state: OwnerState = {
    amount: '11',
    assertionId: id(82),
    loseOwnerReply: false,
    multiple: false,
    park: true,
    rejectImport: false,
    replaceBeforeGrant: false,
    retryRevision: true,
    terminal: 'REQUESTED',
    wms: false,
  };
  const lookups: string[] = [];
  const applied = new Set<string>();
  const importOutcomes = new Map<string, WireReply<typeof importStock>>();
  const granted = new Set<string>();
  const stockAction = (kind: 'ISSUE' | 'RECEIPT') =>
    Effect.gen(function* receiveStockAction() {
      if (state.park) {
        return yield* approval;
      }
      const payload = yield* HttpServerRequest.schemaBodyJson(
        Schema.Struct({
          effectId: SourceCoverageEvidenceSchema.fields.effectId,
          quantity: Schema.Struct({ amount: Schema.String }),
          reason: Schema.Struct({ code: Schema.String, reference: Schema.String }),
        }),
      ).pipe(Effect.orDie);
      const request = {
        ...payload,
        actionInvocationId: id(90),
        backend: 'ontos_wms',
        backendConfigurationRef: ref('commerce.inventory', 'inventory-backend-configuration', 91),
        backendId: 'ontos-wms',
        customerConfigurationId,
        kind,
        legalEntityId: id(8),
        positionRef,
        quantity: { ...payload.quantity, unitRef },
        requestedAt: instant,
        stockItemRef,
        stockLocationRef: location,
      } as const;
      state.onOwnerAttempt?.();
      if (state.terminal === 'APPLIED' && !applied.has(payload.effectId)) {
        state.amount = String(Number(state.amount) + (kind === 'RECEIPT' ? 1 : -1) * Number(payload.quantity.amount));
        applied.add(payload.effectId);
      }
      yield* state.ownerReplyGate ?? Effect.void;
      if (state.loseOwnerReply) {
        return HttpServerResponse.text('truncated receipt');
      }
      return HttpServerResponse.jsonUnsafe({
        effect: { _tag: 'REQUESTED', request },
        outcome: 'REQUESTED',
      } satisfies WireReply<typeof issue>);
    });
  const write = (
    endpoint: Post,
    reply: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest>,
  ) =>
    HttpRouter.add(endpoint.method, endpoint.path, (request) =>
      Effect.gen(function* receiveWrite() {
        const body = yield* request.json.pipe(Effect.orDie);
        writes.push({
          authorization: request.headers['authorization'],
          body,
          key: request.headers['idempotency-key'],
          path: request.url,
        });
        return yield* reply;
      }),
    );
  const network = browserNetwork(
    shellGatewayIssuer({ ...bases, merchandise: '/merchandise-api' }).application,
    ...applications,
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
    answer(
      inventory.catalogVariantOnHandPage.endpoints.execute,
      Effect.suspend(() => state.stockReadGate ?? Effect.void),
    )(() => ({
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
                ? { _tag: 'OWNER_RECORDED', observedAt: instant, quantity: { amount: state.amount, unitRef } }
                : {
                    _tag: 'SOURCE_REPORTED',
                    assertionId: state.assertionId,
                    quantity: { amount: state.multiple ? '8' : state.amount, unitRef },
                    receivedAt: instant,
                    sourceObservedAt: instant,
                  },
              positionRef,
              stockLocation: { displayName: 'Sklad', ref: location },
            },
            ...(state.multiple
              ? [
                  {
                    onHand: {
                      _tag: 'SOURCE_REPORTED' as const,
                      assertionId: id(85),
                      quantity: { amount: '3', unitRef },
                      receivedAt: instant,
                      sourceObservedAt: instant,
                    },
                    positionRef: ref('commerce.inventory', 'stock-position', 86),
                    stockLocation: {
                      displayName: 'Druhý sklad',
                      ref: ref('commerce.inventory', 'stock-location', 87),
                    },
                  },
                ]
              : []),
          ],
          stockItem: {
            bindingRef: ref('commerce.inventory', 'catalog-to-stock-binding', 15),
            exactSelectionMeaning: { id: 'catalog-variant:3', kind: 'PRODUCT_VARIANT' },
            stockItemRef,
            unitRef,
          },
          total: { amount: state.amount, unitRef },
          variantRef,
        },
      ],
      purpose: 'INFORMATIONAL_DISPLAY',
      sharingEligibility: 'NOT_EVALUATED',
    })),
    write(
      grantStock,
      Effect.gen(function* qualify() {
        const payload = yield* HttpServerRequest.schemaBodyJson(GrantStaffStockSourceAuthorityPayloadSchema).pipe(
          Effect.orDie,
        );
        const request = yield* HttpServerRequest.HttpServerRequest;
        const key = Option.getOrThrow(Option.fromNullishOr(request.headers['idempotency-key']));
        const reply =
          state.grantReply ??
          Effect.succeed(HttpServerResponse.jsonUnsafe(stockGrant satisfies WireReply<typeof grantStock>));
        if (granted.has(key)) {
          return yield* reply;
        }
        if (state.replaceBeforeGrant) {
          state.replaceBeforeGrant = false;
          state.amount = '20';
          state.assertionId = id(83);
        }
        if (payload.expectedCurrentAssertionId !== state.assertionId) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: 'GrantStaffStockSourceAuthorityActionIneligibleProblem',
              code: 'staff_stock_source_authority_rejected',
              detail: 'The request is not eligible for this Action.',
              status: 422,
              title: 'Action ineligible',
              type: 'https://ontos.dev/problems/action-ineligible',
            },
            { status: 422 },
          );
        }
        granted.add(key);
        return yield* reply;
      }),
    ),
    write(
      importStock,
      Effect.gen(function* importAssertion() {
        const {
          items: [item],
        } = yield* HttpServerRequest.schemaBodyJson(ImportSourceAssertionPayloadSchema).pipe(Effect.orDie);
        if (item === undefined) {
          return yield* Effect.die('Expected an inventory assertion');
        }
        state.onOwnerAttempt?.();
        const previous = importOutcomes.get(item.assertionId);
        if (previous !== undefined) {
          return state.loseOwnerReply
            ? HttpServerResponse.text('truncated receipt')
            : HttpServerResponse.jsonUnsafe(previous);
        }
        const outcome = {
          items: [
            state.rejectImport
              ? { assertionId: item.assertionId, reason: 'Newer ERP revision', status: 'STALE' }
              : {
                  assertionId: item.assertionId,
                  postEffectOnHand: { ...item.quantity, amount: state.acceptedOnHand ?? item.quantity.amount },
                  status: 'ACCEPTED',
                },
          ],
          summary: {
            accepted: state.rejectImport ? 0 : 1,
            allItemsDeterminate: true,
            duplicates: 0,
            indeterminate: 0,
            rejected: 0,
            stale: state.rejectImport ? 1 : 0,
          },
        } satisfies WireReply<typeof importStock>;
        importOutcomes.set(item.assertionId, outcome);
        if (!state.rejectImport) {
          state.assertionId = item.assertionId;
          state.amount = state.acceptedOnHand ?? item.quantity.amount;
        }
        return state.loseOwnerReply
          ? HttpServerResponse.text('truncated receipt')
          : HttpServerResponse.jsonUnsafe(outcome);
      }),
    ),
    write(receipt, stockAction('RECEIPT')),
    write(issue, stockAction('ISSUE')),
    HttpRouter.add(
      effectOutcome.method,
      effectOutcome.path,
      Effect.gen(function* effectRead() {
        const { effectId, intent } = yield* HttpServerRequest.schemaBodyJson(InventoryEffectOutcomeRequestSchema).pipe(
          Effect.orDie,
        );
        lookups.push(effectId);
        if (state.terminal === 'REQUESTED') {
          return HttpServerResponse.jsonUnsafe({
            _tag: 'UNRESOLVED',
            currentState: 'REQUESTED',
            effectId,
            intent,
            nextStep: 'RECOVER_ORIGINAL_EFFECT',
          } satisfies WireReply<typeof effectOutcome>);
        }
        if (!Predicate.isTagged(intent, 'PHYSICAL_RECEIPT') && !Predicate.isTagged(intent, 'PHYSICAL_ISSUE')) {
          return yield* Effect.die('Expected physical effect');
        }
        const request = { ...intent.request, actionInvocationId: id(90), requestedAt: instant };
        const effect =
          state.terminal === 'APPLIED'
            ? {
                _tag: 'APPLIED' as const,
                evidence: { ...request, appliedAt: instant, backendEvidenceRef: 'wms:receipt', issuer: 'ontos-wms' },
                request,
              }
            : { _tag: 'REJECTED' as const, reason: 'INSUFFICIENT_ON_HAND' as const, request };
        return HttpServerResponse.jsonUnsafe({
          _tag: 'RESOLVED',
          currentState: state.terminal === 'APPLIED' ? 'SUCCEEDED' : 'REJECTED',
          effectId,
          intent,
          nextStep: state.terminal === 'APPLIED' ? 'CONTINUE' : 'STOP',
          resolution: { _tag: intent._tag, effect },
        } satisfies WireReply<typeof effectOutcome>);
      }),
    ),
  );
  return { lookups, network, state, writes };
};

it.live(
  'writes the current price and ERP stock under staff authority, replays only the failed write, and does not report refused or proposed stock as saved',
  () => {
    const { network, state, writes } = owners();
    return Effect.gen(function* exerciseOwners() {
      yield* pinTestDocument;
      const result = yield* writeThroughSymmyVariant({ ...input, priceNet: '7,330', stockDelta: 2.5, stockSave: {} });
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
      expect(qualify?.body).toEqual({
        customerConfigurationId,
        expectedCurrentAssertionId: id(82),
        positionRef,
        reason,
      });
      const assertion = Schema.decodeUnknownSync(ImportSourceAssertionPayloadSchema)(imported?.body);
      const [item] = assertion.items;
      if (item === undefined) {
        return yield* Effect.die('Expected an inventory assertion');
      }
      expect(assertion).toMatchObject({
        authorizationTargetRef: positionRef,
        expectedCurrentAssertionId: id(82),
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
      expect(yield* Effect.flip(writeThroughSymmyVariant({ ...input, stockOnHand: '9', stockSave: {} }))).toBe(
        'Sklad nepřijal nový stav (STALE)',
      );
      state.wms = true;
      expect(yield* Effect.flip(writeThroughSymmyVariant({ ...input, stockDelta: 3, stockSave: {} }))).toBe(
        'Příjem na sklad čeká na schválení',
      );
      expect(yield* Effect.flip(writeThroughSymmyVariant({ ...input, stockOnHand: '7', stockSave: {} }))).toBe(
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
        quantity: { amount: '6.5', unitRef },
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

it.live('projects accepted post-effect ERP stock without changing the original assertion or staff delta', () => {
  const { network, state, writes } = owners();
  return Effect.gen(function* acceptedPostEffectStock() {
    yield* pinTestDocument;
    state.amount = '10';
    state.acceptedOnHand = '15';
    expect(yield* writeThroughSymmyVariant({ ...input, stockDelta: 3, stockSave: {} })).toEqual({
      stock: { after: 15, before: 12 },
    });
    expect(writes.at(-1)?.body).toMatchObject({ items: [{ quantity: { amount: '13' } }] });
  }).pipe(Effect.provide(network));
});

it.live(
  'uses exact shared stock addition for representable large balances and refuses an unrepresentable absolute intent',
  () => {
    const { network, state, writes } = owners();
    state.park = false;
    state.terminal = 'APPLIED';
    const before = 10_000_000_000.00001;
    const baseline = { ...input, merchandiseOnHand: before, merchandiseTotalOnHand: before };
    return Effect.gen(function* exactLargeStock() {
      yield* pinTestDocument;
      for (const wms of [false, true]) {
        state.wms = wms;
        state.amount = String(before);
        expect(yield* writeThroughSymmyVariant({ ...baseline, stockDelta: 0.000001, stockSave: {} })).toEqual({
          stock: { after: 10_000_000_000.000011, before },
        });
        expect(state.amount).toBe('10000000000.000011');
        const sent = writes.length;
        expect(
          yield* Effect.flip(
            writeThroughSymmyVariant({
              ...baseline,
              priceNet: '5.2',
              stockOnHand: '10000000000.000012',
              stockSave: {},
            }),
          ),
        ).toContain('šest desetinných míst');
        expect(writes).toHaveLength(sent);
      }
    }).pipe(Effect.provide(network));
  },
);

it.live('refuses stock arithmetic that cannot preserve the exact six-place owner quantity', () => {
  const { network, state, writes } = owners();
  state.wms = true;
  state.park = false;
  state.terminal = 'APPLIED';
  return Effect.gen(function* unrepresentableStock() {
    yield* pinTestDocument;
    for (const wms of [true, false]) {
      state.wms = wms;
      for (const { amount, delta } of [
        { amount: '10000000000', delta: 0.000001 },
        { amount: '11.0000001', delta: 0.000001 },
        { amount: '1000000000.0000001', delta: 0.000001 },
        { amount: '10000000000.00001', delta: 0.000002 },
      ]) {
        state.amount = amount;
        const outcome = yield* writeThroughSymmyVariant({
          ...input,
          merchandiseOnHand: Number(amount),
          merchandiseTotalOnHand: Number(amount),
          stockDelta: delta,
          stockSave: {},
        }).pipe(Effect.match({ onFailure: (message) => message, onSuccess: () => 'unexpected success' }));
        expect(outcome).toContain('přesně');
        expect(writes).toEqual([]);
        expect(state.amount).toBe(amount);
      }
    }
  }).pipe(Effect.provide(network));
});

it.live('refuses a known unprojectable stock gap before granting authority or revising a combined price', () => {
  const { network, state, writes } = owners();
  return Effect.gen(function* combinedPriceAndStock() {
    yield* pinTestDocument;
    for (const wms of [false, true]) {
      state.wms = wms;
      for (const [owner, merchandiseOnHand, merchandiseTotalOnHand, stockDelta] of [
        ['1000001', 0, 0, 1],
        // The +41 micro alignment is now exact on the selection, but not on this larger parent.
        ['10000000000.000051', 10_000_000_000.00001, 10_000_000_001, 1],
        ['1', 1, 10_000_000_000.00001, 0.000002],
      ] as const) {
        state.amount = owner;
        const stockSave: SymmyStockSave = {};
        expect(
          yield* Effect.flip(
            writeThroughSymmyVariant({
              ...input,
              merchandiseOnHand,
              merchandiseTotalOnHand,
              priceNet: '7.33',
              stockDelta,
              stockSave,
            }),
          ),
        ).toContain('nelze vyrovnat jedním pohybem');
        expect(stockSave).toEqual({});
        expect(writes).toEqual([]);
      }
    }
  }).pipe(Effect.provide(network));
});

it.live('preserves a four-place WMS issue and rejects excess precision before writing stock or price', () => {
  const { network, state, writes } = owners();
  state.wms = true;
  state.park = false;
  state.terminal = 'APPLIED';
  return Effect.gen(function* fractionalIssue() {
    yield* pinTestDocument;
    for (const change of [{ stockDelta: -0.0000001 }, { stockOnHand: '11.0000001' }]) {
      expect(
        yield* Effect.flip(writeThroughSymmyVariant({ ...input, ...change, priceNet: '7.33', stockSave: {} })),
      ).toContain('šest desetinných míst');
    }
    expect(writes).toEqual([]);
    expect(yield* writeThroughSymmyVariant({ ...input, stockDelta: -0.0001, stockSave: {} })).toEqual({
      stock: { after: 10.9999, before: 11 },
    });
    expect(yield* writeThroughSymmyVariant({ ...input, stockOnHand: '0', stockSave: {} })).toEqual({
      stock: { after: 0, before: 10.9999 },
    });
    expect(writes).toMatchObject([
      { body: { quantity: { amount: '0.0001' } }, path: issue.path },
      { body: { quantity: { amount: '10.9999' } }, path: issue.path },
    ]);
  }).pipe(Effect.provide(network));
});

it.live('does not send a grant, assertion or WMS movement without its durable checkpoint', () => {
  const { network, state, writes } = owners();
  return Effect.gen(function* blockedCheckpoint() {
    yield* pinTestDocument;
    for (const wms of [false, true]) {
      state.wms = wms;
      const edit = { ...input, persistStock: constFalse, stockDelta: 3, stockSave: {} };
      expect(yield* Effect.flip(writeThroughSymmyVariant(edit))).toContain('nelze uchovat');
      expect(writes).toEqual([]);
    }
    state.wms = false;
    const save: SymmyStockSave = {};
    // A full store after a successful grant must still prevent the import.
    const persistStock = () => save.movement !== undefined && 'grant' in save.movement && !save.movement.assertion;
    expect(
      yield* Effect.flip(writeThroughSymmyVariant({ ...input, persistStock, stockDelta: 3, stockSave: save })),
    ).toContain('nelze uchovat');
    expect(writes.map(({ path }) => path)).toEqual([grantStock.path]);
  }).pipe(Effect.provide(network));
});

it.live('refuses two positions before grant and recomputes from 20 after a concurrent replacement of 11', () => {
  const { network, state, writes } = owners();
  const edit = { ...input, stockDelta: 2.5, stockSave: {} };
  return Effect.gen(function* exerciseRace() {
    yield* pinTestDocument;
    state.multiple = true;
    expect(yield* Effect.flip(writeThroughSymmyVariant({ ...edit, priceNet: '7.33' }))).toContain(
      'více skladových pozic',
    );
    expect(writes).toHaveLength(0);
    state.multiple = false;
    state.replaceBeforeGrant = true;
    expect(yield* Effect.flip(writeThroughSymmyVariant(edit))).toContain('Načtěte aktuální stav');
    expect(writes.map(({ path }) => path)).toEqual([grantStock.path]);
    expect(yield* writeThroughSymmyVariant(edit)).toEqual({ stock: { after: 22.5, before: 20 } });
    expect(writes.at(-1)?.body).toMatchObject({
      expectedCurrentAssertionId: id(83),
      items: [{ quantity: { amount: '22.5' } }],
    });
  }).pipe(Effect.provide(network));
});

it.live('checks the exact requested effect on retry, accepting only applied and surfacing the worker rejection', () => {
  const { lookups, network, state, writes } = owners();
  return Effect.gen(function* exerciseEffect() {
    yield* pinTestDocument;
    state.wms = true;
    state.park = false;
    for (const delta of [2.5, -2.5]) {
      state.terminal = 'REQUESTED';
      const stockSave: SymmyStockSave = {};
      const edit = { ...input, stockDelta: delta, stockSave };
      expect(yield* Effect.flip(writeThroughSymmyVariant(edit))).toContain('dosud není potvrzen');
      const effectId =
        stockSave.movement && 'payload' in stockSave.movement ? stockSave.movement.payload.effectId : undefined;
      expect(writes.at(-1)?.key).toBe(effectId);
      if (delta > 0) {
        state.terminal = 'APPLIED';
        // Another receipt also landed. Do not claim the predicted 13.5.
        state.amount = '21';
        expect(yield* writeThroughSymmyVariant(edit)).toEqual({ stock: { after: 21, before: 18.5 } });
      } else {
        state.terminal = 'REJECTED';
        expect(yield* Effect.flip(writeThroughSymmyVariant(edit))).toContain('INSUFFICIENT_ON_HAND');
        expect(stockSave.movement?.rejected).toBe(true);
      }
      expect(lookups.slice(-2)).toEqual([effectId, effectId]);
    }
    expect(writes.map(({ path }) => path)).toEqual([receipt.path, issue.path]);
  }).pipe(Effect.provide(network));
});

/** The native Action commits once per key and replays its receipt only for the exact same payload, revision included. */
const merchandiseLedger = (initial: number, lose: 'RECEIPT' | 'ADJUSTMENT' | 'ISSUE', afterCorrection = constVoid) => {
  const endpoint =
    RecordStockMovementActionApi.prefix('/merchandise-api').groups.recordStockMovementAction.endpoints.execute;
  const attempts: { key: string; payload: typeof RecordStockMovementPayloadSchema.Type }[] = [];
  const samePayload = Schema.toEquivalence(RecordStockMovementPayloadSchema);
  const receipts = new Map<string, { payload: typeof RecordStockMovementPayloadSchema.Type; revision: number }>();
  const state = {
    afterStaffReceipt: constVoid,
    balance: initial,
    firstReply: Effect.void,
    loseReplies: true,
    lost: 0,
    requests: 0,
    revision: 4,
    variantBalance: initial,
  };
  const route = HttpRouter.add(endpoint.method, endpoint.path, (request) =>
    Effect.gen(function* record() {
      state.requests += 1;
      const key = Option.getOrThrow(Option.fromNullishOr(request.headers['idempotency-key']));
      const payload = yield* HttpServerRequest.schemaBodyJson(RecordStockMovementPayloadSchema).pipe(Effect.orDie);
      attempts.push({ key, payload });
      let committed = receipts.get(key);
      if (committed === undefined && payload.expectedRevision === state.revision) {
        const balance = checkedStockDelta(state.balance, payload.command.delta);
        const variantBalance =
          payload.command.variantId === undefined
            ? balance
            : checkedStockDelta(state.variantBalance, payload.command.delta);
        if (Option.isNone(balance) || Option.isNone(variantBalance) || balance.value < 0 || variantBalance.value < 0) {
          return HttpServerResponse.jsonUnsafe(
            recordStockMovementActionProblem.conflict('merchandise_lifecycle_conflict'),
            {
              status: 409,
            },
          );
        }
        // Native PostgreSQL row materialization normalizes the already-folded ledger balance again.
        state.balance = normalizeQuantity(balance.value);
        if (payload.command.variantId !== undefined) {
          state.variantBalance = normalizeQuantity(variantBalance.value);
        }
        state.revision += 1;
        committed = { payload, revision: state.revision };
        receipts.set(key, committed);
        if (payload.command.reason === 'ADJUSTMENT') {
          afterCorrection();
        } else if (payload.command.reason === 'RECEIPT') {
          state.afterStaffReceipt();
        }
      }
      if (committed === undefined || !samePayload(committed.payload, payload)) {
        return HttpServerResponse.jsonUnsafe(
          recordStockMovementActionProblem.conflict(
            committed === undefined ? 'merchandise_revision_conflict' : 'action_request_hash_conflict',
          ),
          { status: 409 },
        );
      }
      if (attempts.length === 1) {
        yield* state.firstReply;
      }
      if (state.loseReplies && payload.command.reason === lose && state.lost < 7) {
        state.lost += 1;
        return HttpServerResponse.jsonUnsafe(
          recordStockMovementActionProblem.unavailable('merchandise_persistence_unavailable'),
          { status: 503 },
        );
      }
      return HttpServerResponse.jsonUnsafe({
        entityIds: [],
        revision: committed.revision,
      } satisfies typeof RecordStockMovementResultSchema.Encoded);
    }),
  );
  return { attempts, receipts, route, state };
};

const stockForms = Schema.Literals(['product', 'variant']);
type StockForm = typeof stockForms.Type;
const formKey = (form: StockForm) =>
  `merchandise:${form === 'product' ? 'product-movement' : 'variant-stock'}:product-1`;
const durableDraft = (key: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(
    sessionStorage.getItem(`ontos:kept-drafts:pending:${window.location.pathname}`) ?? '{}',
  )[key];
const clearDraft = (key: string) => {
  const cursor = observeKeptDraft({ key, pathname: window.location.pathname });
  return persistKeptDraft(Option.getOrThrow(Option.fromUndefinedOr(claimKeptDraft(cursor))));
};

const selectStockOption = (field: string, value: string) => {
  const select = Option.getOrThrow(
    Option.fromNullOr(document.querySelector<HTMLSelectElement>(`select[name="${field}"]`)),
  );
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
};

const stockFormMount =
  (
    form: StockForm,
    { state }: ReturnType<typeof merchandiseLedger>,
    messages: string[],
    local = false,
    productVariants = false,
  ) =>
  () => {
    const variant = {
      active: true,
      attributes: '',
      availability: 'IN_STOCK',
      catalogVariantId: input.catalogVariantId,
      id: 'v1',
      name: state.lost === 0 ? 'Káva' : 'Zrnková káva',
      priceHistory: [],
      priceMinor: 10,
      sku: 'K-1',
      stockOnHand: state.variantBalance,
    } as const;
    const product = Schema.decodeSync(ProductRecordSchema)({
      active: true,
      catalogProductId: input.catalogProductId,
      category: 'Káva',
      createdAt: instant,
      currentPriceMinor: 10,
      id: 'product-1',
      ...(!local && { importedVia: 'symmy' }),
      lowStock: false,
      lowStockThreshold: 0,
      name: 'Káva',
      priceHistory: [],
      sku: 'K',
      stockOnHand: state.balance,
      stockValueMinor: 0,
      unit: 'ks',
      updatedAt: instant,
      variantRecords: [variant],
      variants: [variant],
    });
    const props = {
      onCommitted: (message: string) => {
        messages.push(message);
      },
      onReload: constVoid,
      revision: state.revision,
    };
    const element =
      form === 'product'
        ? createElement(MovementForm, {
            ...props,
            productId: product.id,
            stockOnHand: product.stockOnHand,
            ...(productVariants && { variants: product.variantRecords }),
            ...(!local && { symmyTarget: () => input }),
          })
        : createElement(VariantsPanel, { ...props, canWrite: true, product, vat: { rates: [], regime: 'VAT_PAYER' } });
    return mountInRoute(element, { url: '/cs/test' }).pipe(
      Effect.tap(() =>
        form === 'product' && productVariants ? acted(() => selectStockOption('movementVariant', 'v1')) : Effect.void,
      ),
    );
  };

const submitStockForm = (form: StockForm) =>
  Option.getOrThrow(
    Option.fromUndefinedOr(buttons(form === 'product' ? 'Zaznamenat pohyb' : 'Zapsat pohyb')[0]),
  ).click();

const selectMovementReason = (value: 'ISSUE' | 'RECEIPT' | 'ADJUSTMENT', field = 'movementType') =>
  selectStockOption(field, value);

const typeField = (selector: string, value: string) => {
  const field = Option.getOrThrow(Option.fromNullOr(document.querySelector<HTMLInputElement>(selector)));
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
};

const reloadDraftStorageKey = () => `ontos:kept-drafts:${window.location.pathname}`;
const snapshotDraft = (key: string) => {
  const reload = rstest.spyOn(window.location, 'reload').mockImplementation(constVoid);
  const stored = reloadDraftStorageKey();
  try {
    reloadKeepingDrafts();
    const kept = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ drafts: Schema.JsonObject })))(
      sessionStorage.getItem(stored),
    );
    return kept.drafts[key];
  } finally {
    reload.mockRestore();
    sessionStorage.removeItem(stored);
    Reflect.deleteProperty(globalThis, Symbol.for('ontos.kept-drafts.leaving'));
  }
};

it.live(
  'keeps a pending WMS issue at zero, then submits the same issue once under a fresh ID after rejection and replenishment',
  () => {
    const ledger = merchandiseLedger(1, 'ISSUE');
    ledger.state.loseReplies = false;
    const { lookups, network, state, writes } = owners(ledger.route);
    state.park = false;
    state.wms = true;
    const productId = Schema.decodeSync(ProductRecordSchema.fields.id)('product-1');
    const element = (stockOnHand: number) =>
      createElement(MovementForm, {
        onCommitted: constVoid,
        onReload: constVoid,
        productId,
        revision: 4,
        stockOnHand,
        symmyTarget: () => input,
      });
    return Effect.gen(function* retryOwner() {
      yield* pinTestDocument;
      const view = yield* mountInRoute(element(1), { url: '/cs/test' });
      yield* acted(() => typeField('#movement-note', reason));
      yield* acted(() => selectMovementReason('ISSUE'));
      yield* acted(() => submitStockForm('product'));
      yield* networkIdle;
      const key = Option.getOrThrow(Option.fromUndefinedOr(writes[0]?.key));
      expect(lookups).toEqual([key]);
      yield* view.rerender(element(0));
      yield* acted(() => selectMovementReason('RECEIPT'));
      yield* acted(() => submitStockForm('product'));
      expect(document.body.textContent).toContain('Nejprve dokončete ověření původního skladového pohybu.');
      const reload = rstest.spyOn(window.location, 'reload').mockImplementation(constVoid);
      try {
        yield* acted(reloadKeepingDrafts);
        expect(reload).not.toHaveBeenCalled();
        expect(document.querySelector<HTMLSelectElement>('select[name="movementType"]')?.value).toBe('RECEIPT');
        expect(document.body.textContent).toContain('Nové údaje nelze obnovit');
      } finally {
        reload.mockRestore();
      }
      expect(durableDraft(`merchandise:product-movement:${productId}`)).toMatchObject({
        reason: 'ISSUE',
        stockSave: { command: { delta: -1, productId, reason: 'ISSUE' }, movement: { lookup: { effectId: key } } },
      });
      yield* acted(() => selectMovementReason('ISSUE'));
      yield* acted(() => submitStockForm('product'));
      yield* networkIdle;
      expect(lookups).toEqual([key, key]);
      expect(writes.map(({ path }) => path)).toEqual([issue.path]);
      state.terminal = 'REJECTED';
      yield* acted(() => submitStockForm('product'));
      yield* networkIdle;
      expect(document.body.textContent).toContain('INSUFFICIENT_ON_HAND');
      expect(ledger.attempts).toEqual([]);
      unmountAll();
      state.terminal = 'APPLIED';
      state.amount = '5';
      ledger.state.balance = 5;
      yield* mountInRoute(element(5), { url: '/cs/test' });
      yield* acted(() => submitStockForm('product'));
      yield* networkIdle;
      expect(writes.map(({ path }) => path)).toEqual([issue.path, issue.path]);
      const fresh = writes[1]?.key;
      expect(fresh).toEqual(expect.any(String));
      expect(fresh).not.toBe(key);
      expect(lookups).toEqual([key, key, key, fresh]);
      expect(writes[1]?.body).toEqual({
        ...Schema.decodeUnknownSync(Schema.JsonObject)(writes[0]?.body),
        effectId: fresh,
      });
      expect(ledger.attempts).toMatchObject([
        { key: fresh, payload: { command: { delta: -1, note: reason, reason: 'ISSUE' } } },
      ]);
      expect(ledger.state.balance).toBe(4);
      expect(state.amount).toBe('4');
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          unmountAll();
          clearDraft(`merchandise:product-movement:${productId}`);
        }),
      ),
    );
  },
);

it.live(
  'a six-place receipt handed off during the stock read posts to WMS and Merchandise only in the new form',
  () => {
    const ledger = merchandiseLedger(11, 'RECEIPT');
    ledger.state.loseReplies = false;
    const { network, state, writes } = owners(ledger.route);
    state.wms = true;
    state.park = false;
    state.terminal = 'APPLIED';
    const key = formKey('product');
    const messages: string[] = [];
    const mount = stockFormMount('product', ledger, messages);
    const submit = acted(() => submitStockForm('product'));
    return Effect.gen(function* fractionalHandoff() {
      yield* pinTestDocument;
      const reading = yield* Latch.make();
      const release = yield* Latch.make();
      state.stockReadGate = reading.open.pipe(Effect.andThen(release.await));
      yield* mount();
      yield* acted(() => typeField('#movement-quantity', '0,000001'));
      yield* submit;
      yield* reading.await;
      const reload = rstest.spyOn(window.location, 'reload').mockImplementation(constVoid);
      const stored = `ontos:kept-drafts:${window.location.pathname}`;
      try {
        yield* acted(reloadKeepingDrafts);
        expect(reload).toHaveBeenCalledTimes(1);
        yield* release.open;
        yield* networkIdle;
        expect(writes).toEqual([]);
        expect(ledger.attempts).toEqual([]);
        unmountAll();
        const pages = Object.getOwnPropertyDescriptor(document, 'ontosKeptDrafts');
        Option.getOrThrow(Option.liftPredicate(Predicate.isMap)(pages?.value)).clear();
        Reflect.deleteProperty(globalThis, Symbol.for('ontos.kept-drafts.leaving'));
        yield* mount();
        yield* submit;
        yield* networkIdle;
        expect(writes).toMatchObject([{ body: { quantity: { amount: '0.000001' } }, path: receipt.path }]);
        expect(ledger.attempts).toMatchObject([
          { key: writes[0]?.key, payload: { command: { delta: 0.000001, reason: 'RECEIPT' } } },
        ]);
        expect(ledger.state.balance).toBe(11.000001);
        expect(state.amount).toBe('11.000001');
        expect(messages).toHaveLength(1);
        expect(durableDraft(key)).toBeUndefined();
      } finally {
        yield* release.open;
        reload.mockRestore();
        sessionStorage.removeItem(stored);
        Reflect.deleteProperty(globalThis, Symbol.for('ontos.kept-drafts.leaving'));
      }
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          unmountAll();
          clearDraft(key);
        }),
      ),
    );
  },
);

it.live('a local revision rejection waits for a newer Merchandise revision before issuing a fresh key', () => {
  const ledger = merchandiseLedger(11, 'RECEIPT');
  ledger.state.loseReplies = false;
  const { network, writes } = owners(ledger.route);
  const key = formKey('product');
  const messages: string[] = [];
  const mount = stockFormMount('product', ledger, messages, true);
  const submit = acted(() => submitStockForm('product'));
  return Effect.gen(function* rebaseLocal() {
    yield* pinTestDocument;
    yield* mount();
    yield* acted(() => typeField('#movement-quantity', '3'));
    ledger.state.revision += 1;
    yield* submit;
    yield* networkIdle;
    const rejected = Option.getOrThrow(Option.fromUndefinedOr(ledger.attempts[0]));
    expect(durableDraft(key)).toMatchObject({
      stockSave: { projection: { ...rejected.payload, idempotencyKey: rejected.key, revisionRejected: true } },
    });
    yield* submit;
    yield* networkIdle;
    expect(ledger.attempts).toEqual([rejected]);
    unmountAll();
    yield* mount();
    yield* submit;
    yield* networkIdle;
    const accepted = Option.getOrThrow(Option.fromUndefinedOr(ledger.attempts[1]));
    expect(accepted.payload).toEqual({ command: rejected.payload.command, expectedRevision: 5 });
    expect(accepted.key).not.toBe(rejected.key);
    expect(ledger.state.balance).toBe(14);
    expect(ledger.receipts.size).toBe(1);
    expect(messages).toHaveLength(1);
    expect(writes).toEqual([]);
    expect(durableDraft(key)).toBeUndefined();
  }).pipe(
    Effect.provide(network),
    Effect.ensuring(
      Effect.sync(() => {
        unmountAll();
        clearDraft(key);
      }),
    ),
  );
});

for (const form of ['product', 'variant'] as const) {
  it.live(`${form}: a ten-micro receipt updates the selected variant and its much larger parent exactly once`, () => {
    const ledger = merchandiseLedger(1, 'RECEIPT');
    ledger.state.balance = 4_294_967_296.00001;
    ledger.state.loseReplies = false;
    const { network, state, writes } = owners(ledger.route);
    state.amount = '1';
    state.park = false;
    state.wms = form === 'product';
    state.terminal = 'APPLIED';
    const messages: string[] = [];
    return Effect.gen(function* parentReceipt() {
      yield* pinTestDocument;
      yield* stockFormMount(form, ledger, messages, false, true)();
      yield* acted(() => typeField(form === 'product' ? '#movement-quantity' : '#variant-stock-quantity', '0,000010'));
      yield* acted(() => submitStockForm(form));
      yield* networkIdle;
      expect(writes.map(({ path }) => path)).toEqual(state.wms ? [receipt.path] : [grantStock.path, importStock.path]);
      expect(ledger.attempts).toMatchObject([
        { payload: { command: { delta: 0.00001, reason: 'RECEIPT', variantId: 'v1' } } },
      ]);
      expect(ledger.receipts.size).toBe(1);
      expect(state.amount).toBe('1.00001');
      expect(ledger.state.variantBalance).toBe(1.00001);
      expect(ledger.state.balance).toBe(4_294_967_296.00002);
      expect(messages).toHaveLength(1);
      expect(durableDraft(formKey(form))).toBeUndefined();
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          unmountAll();
          clearDraft(formKey(form));
        }),
      ),
    );
  });

  it.live(`${form}: posts staff first when only that order preserves the parent precision`, () => {
    const ledger = merchandiseLedger(1, 'RECEIPT');
    ledger.state.balance = 10_000_000_000.00001;
    ledger.state.loseReplies = false;
    const { network, state, writes } = owners(ledger.route);
    state.amount = '1.000002';
    state.park = false;
    state.wms = form === 'product';
    state.terminal = 'APPLIED';
    const messages: string[] = [];
    return Effect.gen(function* precisionPostingOrder() {
      yield* pinTestDocument;
      yield* stockFormMount(form, ledger, messages, false, true)();
      yield* acted(() => typeField(form === 'product' ? '#movement-quantity' : '#variant-stock-quantity', '0,000001'));
      yield* acted(() => submitStockForm(form));
      yield* networkIdle;
      expect(writes.map(({ path }) => path)).toEqual(state.wms ? [receipt.path] : [grantStock.path, importStock.path]);
      expect(ledger.attempts).toMatchObject([
        { payload: { command: { delta: 0.000001, reason: 'RECEIPT', variantId: 'v1' } } },
        { payload: { command: { delta: 0.000002, reason: 'ADJUSTMENT', variantId: 'v1' } } },
      ]);
      expect(ledger.receipts.size).toBe(2);
      expect(ledger.state.variantBalance).toBe(1.000003);
      expect(state.amount).toBe('1.000003');
      expect(ledger.state.balance).toBe(10_000_000_000.000013);
      expect(messages).toHaveLength(1);
      expect(durableDraft(formKey(form))).toBeUndefined();
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          unmountAll();
          clearDraft(formKey(form));
        }),
      ),
    );
  });

  for (const local of [false, true]) {
    it.live(
      `${form} (${local ? 'local' : 'Symmy'}): refuses an unrepresentable parent before any write and accepts an edited receipt`,
      () => {
        const ledger = merchandiseLedger(1, 'RECEIPT');
        ledger.state.balance = 10_000_000_000.00001;
        ledger.state.loseReplies = false;
        const { network, state, writes } = owners(ledger.route);
        state.amount = '1';
        state.park = false;
        state.wms = form === 'product';
        state.terminal = 'APPLIED';
        const quantity = form === 'product' ? '#movement-quantity' : '#variant-stock-quantity';
        const messages: string[] = [];
        return Effect.gen(function* refuseParent() {
          yield* pinTestDocument;
          yield* stockFormMount(form, ledger, messages, local, true)();
          yield* acted(() => typeField(quantity, '0,000002'));
          yield* acted(() => submitStockForm(form));
          yield* networkIdle;
          expect(document.body.textContent).toContain(
            local
              ? moduleText('cs')('merchandise.pages.products.messages.stockReconciliationRequired')
              : 'nelze vyrovnat jedním pohybem',
          );
          expect(document.querySelector<HTMLInputElement>(quantity)?.value).toBe('0,000002');
          expect(writes).toEqual([]);
          expect(ledger.state.requests).toBe(0);
          expect(ledger.state.variantBalance).toBe(1);
          expect(ledger.state.balance).toBe(10_000_000_000.00001);
          expect(durableDraft(formKey(form))).toBeUndefined();
          expect(messages).toEqual([]);
          yield* acted(() => typeField(quantity, '1'));
          yield* acted(() => submitStockForm(form));
          yield* networkIdle;
          expect(ledger.attempts).toMatchObject([
            { payload: { command: { delta: 1, reason: 'RECEIPT', variantId: 'v1' } } },
          ]);
          expect(ledger.state.variantBalance).toBe(2);
          expect(ledger.state.balance).toBe(10_000_000_001.00001);
          expect(messages).toHaveLength(1);
        }).pipe(
          Effect.provide(network),
          Effect.ensuring(
            Effect.sync(() => {
              unmountAll();
              clearDraft(formKey(form));
            }),
          ),
        );
      },
    );
  }

  it.live(`${form}: native column materialization preserves a ten-micro-unit receipt at the 2^32 boundary`, () => {
    const ledger = merchandiseLedger(4_294_967_296.000001, 'RECEIPT');
    ledger.state.loseReplies = false;
    const { network, state, writes } = owners(ledger.route);
    state.amount = '4294967296.000001';
    state.park = false;
    const messages: string[] = [];
    return Effect.gen(function* persistMicroReceipt() {
      yield* pinTestDocument;
      yield* stockFormMount(form, ledger, messages)();
      yield* acted(() => typeField(form === 'product' ? '#movement-quantity' : '#variant-stock-quantity', '0,000010'));
      yield* acted(() => submitStockForm(form));
      yield* networkIdle;
      expect(writes.map(({ path }) => path)).toEqual([grantStock.path, importStock.path]);
      expect(ledger.attempts).toMatchObject([{ payload: { command: { delta: 0.00001, reason: 'RECEIPT' } } }]);
      expect(ledger.receipts.size).toBe(1);
      expect(ledger.state.balance).toBe(4_294_967_296.000011);
      expect(state.amount).toBe(String(ledger.state.balance));
      expect(messages).toHaveLength(1);
      expect(durableDraft(formKey(form))).toBeUndefined();
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          unmountAll();
          clearDraft(formKey(form));
        }),
      ),
    );
  });
}

it.live('an issue known to overdraw a local variant can be edited from three to one without a pending command', () => {
  const ledger = merchandiseLedger(2, 'ISSUE');
  ledger.state.loseReplies = false;
  const { network, writes } = owners(ledger.route);
  const messages: string[] = [];
  const key = formKey('variant');
  return Effect.gen(function* correctKnownOverdraw() {
    yield* pinTestDocument;
    yield* stockFormMount('variant', ledger, messages, true)();
    yield* acted(() => selectMovementReason('ISSUE', 'stockReason'));
    yield* acted(() => typeField('#variant-stock-quantity', '3'));
    yield* acted(() => submitStockForm('variant'));
    yield* networkIdle;
    expect(document.querySelector<HTMLInputElement>('#variant-stock-quantity')?.value).toBe('3');
    expect(durableDraft(key)).toBeUndefined();
    expect(ledger.state.requests).toBe(0);
    yield* acted(() => typeField('#variant-stock-quantity', '1'));
    yield* acted(() => submitStockForm('variant'));
    yield* networkIdle;
    expect(ledger.attempts).toMatchObject([{ payload: { command: { delta: -1, reason: 'ISSUE', variantId: 'v1' } } }]);
    expect(ledger.state.variantBalance).toBe(1);
    expect(messages).toHaveLength(1);
    expect(writes).toEqual([]);
  }).pipe(
    Effect.provide(network),
    Effect.ensuring(
      Effect.sync(() => {
        unmountAll();
        clearDraft(key);
      }),
    ),
  );
});

it.live('aligns exactly ten micro-units before a fractional WMS issue at the 2^32 boundary', () => {
  const ledger = merchandiseLedger(4_294_967_296.00001, 'ISSUE');
  ledger.state.loseReplies = false;
  const { network, state, writes } = owners(ledger.route);
  state.wms = true;
  state.park = false;
  state.terminal = 'APPLIED';
  state.amount = '4294967296';
  const messages: string[] = [];
  return Effect.gen(function* exactIssue() {
    yield* pinTestDocument;
    yield* stockFormMount('product', ledger, messages)();
    yield* acted(() => selectMovementReason('ISSUE'));
    yield* acted(() => typeField('#movement-quantity', '0,1'));
    yield* acted(() => submitStockForm('product'));
    yield* networkIdle;
    expect(writes.map(({ path }) => path)).toEqual([issue.path]);
    expect(ledger.attempts).toMatchObject([
      { payload: { command: { delta: -0.00001, reason: 'ADJUSTMENT' } } },
      { payload: { command: { delta: -0.1, reason: 'ISSUE' } } },
    ]);
    expect(ledger.state.balance).toBe(4_294_967_295.9);
    expect(state.amount).toBe(String(ledger.state.balance));
    expect(messages).toHaveLength(1);
    expect(durableDraft(formKey('product'))).toBeUndefined();
  }).pipe(
    Effect.provide(network),
    Effect.ensuring(
      Effect.sync(() => {
        unmountAll();
        clearDraft(formKey('product'));
      }),
    ),
  );
});

it.live(
  'does not checkpoint or post imprecise alignment or local arithmetic, even when the computed correction is zero',
  () => {
    const before = 10_000_000_000.00001;
    const ledger = merchandiseLedger(before, 'RECEIPT');
    const { network } = owners(ledger.route);
    return Effect.gen(function* exactProjection() {
      yield* pinTestDocument;
      for (const [onHand, aggregate, delta, after] of [
        [before, 10_000_000_001, 1, 10_000_000_001.000051],
        [before, before, 0.000042, 10_000_000_000.000051],
        [before, before, 0.000002, undefined],
        [1, before, 0.000002, undefined],
        [1, before, 0.000002, 1.000002],
      ] as const) {
        const save: SymmyStockSave = {};
        const outcome = rstest.fn(constVoid);
        const persist = rstest.fn(constTrue);
        runStockProjection(
          save,
          {
            _tag: 'RecordStockMovement',
            delta,
            productId: Schema.decodeSync(ProductRecordSchema.fields.id)('product-1'),
            reason: 'RECEIPT',
          },
          4,
          onHand,
          aggregate,
          after,
          outcome,
          persist,
        );
        expect(outcome).toHaveBeenCalledWith({ ok: false, reason: 'stock-reconciliation-required' });
        expect(persist).not.toHaveBeenCalled();
        expect(save).toEqual({});
      }
      expect(ledger.state.requests).toBe(0);
    }).pipe(Effect.provide(network));
  },
);

it.live(
  'retains the applied WMS receipt without a projection when a concurrent receipt pushes alignment over the limit',
  () => {
    const ledger = merchandiseLedger(0, 'RECEIPT');
    ledger.state.loseReplies = false;
    const { lookups, network, state, writes } = owners(ledger.route);
    state.wms = true;
    state.park = false;
    state.terminal = 'APPLIED';
    state.amount = '1000000';
    state.onOwnerAttempt = () => {
      state.amount = '1000001';
    };
    const key = formKey('product');
    const messages: string[] = [];
    const mount = stockFormMount('product', ledger, messages);
    const submit = acted(() => submitStockForm('product'));
    return Effect.gen(function* reconcileAppliedReceipt() {
      yield* pinTestDocument;
      yield* mount();
      yield* submit;
      yield* networkIdle;
      const effectId = Option.getOrThrow(Option.fromUndefinedOr(writes[0]?.key));
      expect(state.amount).toBe('1000002');
      expect(lookups).toEqual([effectId]);
      expect(document.body.textContent).toContain(
        moduleText('cs')('merchandise.pages.products.messages.stockReconciliationRequired'),
      );
      expect(messages).toEqual([]);
      expect(ledger.state.requests).toBe(0);
      const pending = durableDraft(key);
      expect(pending).toMatchObject({
        stockSave: {
          command: { delta: 1, reason: 'RECEIPT' },
          movement: { lookup: { effectId }, payload: { effectId } },
        },
      });
      expect(pending).not.toHaveProperty('stockSave.projection');

      // A sync includes the concurrent unit. Only the original staff receipt is still outstanding.
      unmountAll();
      ledger.state.balance = 1;
      ledger.state.revision += 1;
      yield* mount();
      yield* submit;
      yield* networkIdle;
      expect(writes.map(({ path }) => path)).toEqual([receipt.path]);
      expect(lookups).toEqual([effectId, effectId]);
      expect(ledger.attempts).toMatchObject([
        {
          key: `${effectId}:correction`,
          payload: { command: { delta: 1_000_000, reason: 'ADJUSTMENT' }, expectedRevision: 5 },
        },
        { key: effectId, payload: { command: { delta: 1, reason: 'RECEIPT' }, expectedRevision: 6 } },
      ]);
      expect(ledger.state.balance).toBe(1_000_002);
      expect(messages).toHaveLength(1);
      expect(durableDraft(key)).toBeUndefined();
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          unmountAll();
          clearDraft(key);
        }),
      ),
    );
  },
);

for (const form of stockForms.literals) {
  it.live(
    `${form}: refuses a known gap above the movement limit and projects exactly the limit before the staff receipt`,
    () => {
      const ledger = merchandiseLedger(0, 'RECEIPT');
      ledger.state.loseReplies = false;
      const { network, state, writes } = owners(ledger.route);
      state.wms = form === 'product';
      state.park = false;
      state.terminal = 'APPLIED';
      state.amount = '1000001';
      const key = formKey(form);
      const quantity = form === 'product' ? '#movement-quantity' : '#variant-stock-quantity';
      const messages: string[] = [];
      const submit = acted(() => submitStockForm(form));
      return Effect.gen(function* alignmentBoundary() {
        yield* pinTestDocument;
        yield* stockFormMount(form, ledger, messages)();
        yield* acted(() => typeField(quantity, '1'));
        yield* submit;
        yield* networkIdle;
        expect(document.body.textContent).toContain('nelze vyrovnat jedním pohybem');
        expect(document.querySelector<HTMLInputElement>(quantity)?.value).toBe('1');
        expect(writes).toEqual([]);
        expect(ledger.state.requests).toBe(0);
        expect(messages).toEqual([]);
        expect(state.amount).toBe('1000001');

        state.amount = '1000000';
        yield* submit;
        yield* networkIdle;
        expect(writes.map(({ path }) => path)).toEqual(
          state.wms ? [receipt.path] : [grantStock.path, importStock.path],
        );
        expect(ledger.attempts).toMatchObject([
          { payload: { command: { delta: 1_000_000, reason: 'ADJUSTMENT' }, expectedRevision: 4 } },
          { payload: { command: { delta: 1, reason: 'RECEIPT' }, expectedRevision: 5 } },
        ]);
        expect(ledger.receipts.size).toBe(2);
        expect(ledger.state.balance).toBe(1_000_001);
        expect(messages).toHaveLength(1);
        expect(durableDraft(key)).toBeUndefined();
      }).pipe(
        Effect.provide(network),
        Effect.ensuring(
          Effect.sync(() => {
            unmountAll();
            clearDraft(key);
          }),
        ),
      );
    },
  );

  it.live(`${form}: a local issue rejected before the ledger write can be corrected under a new key`, () => {
    const ledger = merchandiseLedger(3, 'ISSUE');
    ledger.state.loseReplies = false;
    const { network, writes } = owners(ledger.route);
    const key = formKey(form);
    const quantity = form === 'product' ? '#movement-quantity' : '#variant-stock-quantity';
    const messages: string[] = [];
    const submit = acted(() => submitStockForm(form));
    return Effect.gen(function* correctLocalIssue() {
      yield* pinTestDocument;
      yield* stockFormMount(form, ledger, messages, true)();
      yield* acted(() => selectMovementReason('ISSUE', form === 'product' ? 'movementType' : 'stockReason'));
      yield* acted(() => typeField(quantity, '3'));
      // The page allowed the issue; the ledger now has only two.
      ledger.state.balance = 2;
      ledger.state.variantBalance = 2;
      if (form === 'product') {
        yield* acted(() => typeField('#movement-note', reason));
        // An unreadable ordinary copy also prevents release.
        sessionStorage.setItem(reloadDraftStorageKey(), 'unreadable');
      }
      yield* submit;
      yield* networkIdle;
      const rejected = Option.getOrThrow(Option.fromUndefinedOr(ledger.attempts[0]));
      expect(rejected.payload.command).toMatchObject({ delta: -3, reason: 'ISSUE' });
      if (form === 'product') {
        expect(document.body.textContent).toContain('Stav zápisu skladu nelze uchovat');
        expect(durableDraft(key)).toMatchObject({ stockSave: { projection: { idempotencyKey: rejected.key } } });
        yield* acted(() => typeField(quantity, '1'));
        yield* submit;
        expect(document.body.textContent).toContain('Nejprve dokončete ověření');
        expect(ledger.attempts).toEqual([rejected]);
        sessionStorage.removeItem(reloadDraftStorageKey());
        yield* acted(() => typeField(quantity, '3'));
        yield* submit;
        yield* networkIdle;
        expect(ledger.attempts).toEqual([rejected, rejected]);
      }
      expect(durableDraft(key)).toBeUndefined();
      expect(ledger.state.balance).toBe(2);
      expect(ledger.receipts.size).toBe(0);
      expect(messages).toEqual([]);
      expect(document.querySelector<HTMLInputElement>(quantity)?.value).toBe('3');
      yield* acted(() => typeField(quantity, '1'));
      expect(snapshotDraft(key)).toMatchObject(
        form === 'product'
          ? { note: reason, quantity: 1, reason: 'ISSUE', stockSave: {} }
          : { stockSave: {}, values: { quantity: { text: '1' }, reason: 'ISSUE', variantId: 'v1' } },
      );
      yield* submit;
      yield* networkIdle;
      const accepted = Option.getOrThrow(Option.fromUndefinedOr(ledger.attempts.at(-1)));
      expect(accepted.payload).toEqual({ ...rejected.payload, command: { ...rejected.payload.command, delta: -1 } });
      expect(accepted.key).not.toBe(rejected.key);
      expect(ledger.state.balance).toBe(1);
      expect(ledger.receipts.size).toBe(1);
      expect(writes).toEqual([]);
      expect(messages).toHaveLength(1);
      expect(durableDraft(key)).toBeUndefined();
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          unmountAll();
          sessionStorage.removeItem(reloadDraftStorageKey());
          clearDraft(key);
        }),
      ),
    );
  });

  it.live(`${form}: a Merchandise lifecycle rejection cannot release an already applied Inventory issue`, () => {
    const ledger = merchandiseLedger(4, 'ISSUE');
    ledger.state.loseReplies = false;
    const { network, state, writes } = owners(ledger.route);
    state.amount = '4';
    state.park = false;
    state.terminal = 'APPLIED';
    state.wms = form === 'product';
    const key = formKey(form);
    const messages: string[] = [];
    const quantity = form === 'product' ? '#movement-quantity' : '#variant-stock-quantity';
    const submit = acted(() => submitStockForm(form));
    return Effect.gen(function* retainOwnerIssue() {
      yield* pinTestDocument;
      yield* stockFormMount(form, ledger, messages)();
      yield* acted(() => selectMovementReason('ISSUE', form === 'product' ? 'movementType' : 'stockReason'));
      yield* acted(() => typeField(quantity, '3'));
      ledger.state.balance = 2;
      ledger.state.variantBalance = 2;
      yield* submit;
      yield* networkIdle;
      const original = Option.getOrThrow(Option.fromUndefinedOr(ledger.attempts[0]));
      const pending = durableDraft(key);
      expect(pending).toMatchObject({
        stockSave: { projection: { ...original.payload, idempotencyKey: original.key } },
      });
      expect(original.payload.command).toMatchObject({ delta: -3, reason: 'ISSUE' });
      if (state.wms) {
        expect(state.amount).toBe('1');
      } else {
        expect(writes.at(-1)).toMatchObject({
          body: { items: [{ quantity: { amount: '1' } }] },
          path: importStock.path,
        });
      }
      expect(ledger.receipts.size).toBe(0);
      yield* acted(() => typeField(quantity, '1'));
      yield* submit;
      expect(document.body.textContent).toContain('Nejprve dokončete ověření');
      expect(durableDraft(key)).toEqual(pending);
      ledger.state.balance = 4;
      ledger.state.variantBalance = 4;
      yield* acted(() => typeField(quantity, '3'));
      yield* submit;
      yield* networkIdle;
      expect(ledger.attempts).toEqual([original, original]);
      expect(writes.map(({ path }) => path)).toEqual(state.wms ? [issue.path] : [grantStock.path, importStock.path]);
      expect(ledger.state.balance).toBe(1);
      expect(ledger.receipts.size).toBe(1);
      expect(messages).toHaveLength(1);
      expect(durableDraft(key)).toBeUndefined();
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          unmountAll();
          clearDraft(key);
        }),
      ),
    );
  });

  it.live(`${form}: a local receipt with a lost reply survives a kept reload without another staff entry`, () => {
    const ledger = merchandiseLedger(11, 'RECEIPT');
    const { network, writes } = owners(ledger.route);
    const key = formKey(form);
    const quantity = form === 'product' ? '#movement-quantity' : '#variant-stock-quantity';
    const messages: string[] = [];
    const mount = stockFormMount(form, ledger, messages, true);
    const submit = acted(() => submitStockForm(form));
    return Effect.gen(function* retryLocalReceipt() {
      yield* pinTestDocument;
      yield* mount();
      yield* acted(() => typeField(quantity, '3'));
      if (form === 'product') {
        yield* acted(() => typeField('#movement-note', reason));
      }
      const atCommit: (Schema.Json | undefined)[] = [];
      ledger.state.afterStaffReceipt = () => {
        atCommit.push(durableDraft(key));
      };
      rstest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      yield* acted(() => submitStockForm(form), settleOnFakeTimers);
      yield* passFakeTime('30 seconds', { between: networkIdle });
      rstest.useRealTimers();
      const first = Option.getOrThrow(Option.fromUndefinedOr(ledger.attempts[0]));
      expect(first).toMatchObject({
        key: expect.any(String),
        payload: {
          command: {
            delta: 3,
            note: form === 'product' ? reason : 'Varianta Káva',
            reason: 'RECEIPT',
            ...(form === 'variant' && { variantId: 'v1' }),
          },
          expectedRevision: 4,
        },
      });
      const pending = durableDraft(key);
      expect(atCommit).toEqual([pending]);
      expect(pending).toMatchObject({ stockSave: { projection: { ...first.payload, idempotencyKey: first.key } } });
      expect(ledger.state.lost).toBe(7);
      expect(ledger.state.balance).toBe(14);
      expect(messages).toEqual([]);
      const stored = `ontos:kept-drafts:${window.location.pathname}`;
      const reload = rstest.spyOn(window.location, 'reload').mockImplementation(constVoid);
      try {
        yield* acted(() => typeField(quantity, '7'));
        yield* submit;
        expect(document.body.textContent).toContain('Nejprve dokončete ověření');
        yield* acted(reloadKeepingDrafts);
        expect(reload).not.toHaveBeenCalled();
        expect(document.querySelector<HTMLInputElement>(quantity)?.value).toBe('7');
        expect(document.body.textContent).toContain('Nové údaje nelze obnovit');
        expect(sessionStorage.getItem(stored)).toBeNull();
        expect(durableDraft(key)).toEqual(pending);
        yield* acted(() => typeField(quantity, '3'));
        yield* acted(reloadKeepingDrafts);
        expect(reload).toHaveBeenCalledTimes(1);
        const readCopy = () =>
          Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ drafts: Schema.JsonObject })))(
            sessionStorage.getItem(stored),
          ).drafts[key];
        expect(readCopy()).toEqual(pending);
        unmountAll();
        if (form === 'product') {
          // New document. The variant case instead remounts in the old document after navigation was canceled.
          const pages = Object.getOwnPropertyDescriptor(document, 'ontosKeptDrafts');
          Option.getOrThrow(Option.liftPredicate(Predicate.isMap)(pages?.value)).clear();
          Reflect.deleteProperty(globalThis, Symbol.for('ontos.kept-drafts.leaving'));
        }
        yield* mount();
        expect(document.querySelector<HTMLInputElement>(quantity)?.value).toBe('3');
        yield* submit;
        yield* networkIdle;
        expect(ledger.attempts).toEqual(Array.from({ length: 8 }, () => first));
        expect(ledger.receipts.size).toBe(1);
        expect(ledger.state.balance).toBe(14);
        expect(writes).toEqual([]);
        expect(messages).toHaveLength(1);
        expect(durableDraft(key)).toBeUndefined();
        if (form === 'variant') {
          expect(readCopy()).toBeUndefined();
        }
      } finally {
        reload.mockRestore();
        Reflect.deleteProperty(globalThis, Symbol.for('ontos.kept-drafts.leaving'));
        sessionStorage.removeItem(stored);
      }
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          rstest.useRealTimers();
          unmountAll();
          clearDraft(key);
        }),
      ),
    );
  });

  it.live(`${form}: a form opened during the initial stock read cannot duplicate a later WMS receipt`, () => {
    const ledger = merchandiseLedger(11, 'RECEIPT');
    ledger.state.loseReplies = false;
    const { network, state, writes } = owners(ledger.route);
    state.wms = true;
    state.park = false;
    state.terminal = 'APPLIED';
    state.loseOwnerReply = true;
    const key = formKey(form);
    const messages: string[] = [];
    const mount = stockFormMount(form, ledger, messages);
    const submit = () => acted(() => submitStockForm(form));
    const quantity = form === 'product' ? '#movement-quantity' : '#variant-stock-quantity';
    return Effect.gen(function* staleMount() {
      yield* pinTestDocument;
      const reading = yield* Latch.make();
      const release = yield* Latch.make();
      state.stockReadGate = reading.open.pipe(Effect.andThen(release.await));
      yield* mount();
      yield* acted(() => typeField(quantity, '3'));
      yield* submit();
      yield* reading.await;
      unmountAll();
      yield* mount();
      expect(durableDraft(key)).toBeUndefined();
      expect(writes).toHaveLength(0);
      yield* acted(() => typeField(quantity, '7'));
      yield* release.open;
      yield* networkIdle;
      const original = Option.getOrThrow(Option.fromUndefinedOr(writes[0]));
      expect(original).toMatchObject({
        body: { effectId: original.key, quantity: { amount: '3' } },
        path: receipt.path,
      });
      const pending = durableDraft(key);
      expect(pending).toMatchObject({ stockSave: { command: { delta: 3 }, movement: { payload: original.body } } });
      expect(state.amount).toBe('14');
      state.loseOwnerReply = false;
      yield* submit();
      yield* networkIdle;
      expect(writes).toEqual([original]);
      expect(ledger.attempts).toEqual([]);
      expect(durableDraft(key)).toEqual(pending);
      expect(messages).toEqual([]);
      expect(document.body.textContent).toContain('Otevřete formulář znovu');
      expect(document.querySelector<HTMLInputElement>(quantity)?.value).toBe('7');
      const reload = rstest.spyOn(window.location, 'reload').mockImplementation(constVoid);
      try {
        yield* acted(reloadKeepingDrafts);
        expect(reload).not.toHaveBeenCalled();
        expect(sessionStorage.getItem(`ontos:kept-drafts:${window.location.pathname}`)).toBeNull();
        expect(document.querySelector<HTMLInputElement>(quantity)?.value).toBe('7');
        expect(durableDraft(key)).toEqual(pending);
      } finally {
        reload.mockRestore();
      }
      unmountAll();
      yield* mount();
      yield* submit();
      yield* networkIdle;
      expect(writes.map(({ body, key: ownerKey, path }) => ({ body, key: ownerKey, path }))).toEqual([
        { body: original.body, key: original.key, path: receipt.path },
        { body: original.body, key: original.key, path: receipt.path },
      ]);
      expect(ledger.attempts).toMatchObject([
        { key: original.key, payload: { command: { delta: 3, reason: 'RECEIPT' } } },
      ]);
      expect(ledger.state.balance).toBe(14);
      expect(state.amount).toBe('14');
      expect(messages).toHaveLength(1);
      expect(document.querySelector<HTMLInputElement>(quantity)?.value).toBe(form === 'product' ? '1' : '10');
      expect(durableDraft(key)).toBeUndefined();
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          unmountAll();
          clearDraft(key);
        }),
      ),
    );
  });

  it.live(`${form}: a kept reload hands an applied WMS receipt to the next document before the reply arrives`, () => {
    const ledger = merchandiseLedger(11, 'RECEIPT');
    ledger.state.loseReplies = false;
    const { network, state, writes } = owners(ledger.route);
    state.wms = true;
    state.park = false;
    state.terminal = 'APPLIED';
    const key = formKey(form);
    const quantity = form === 'product' ? '#movement-quantity' : '#variant-stock-quantity';
    const messages: string[] = [];
    const mount = stockFormMount(form, ledger, messages);
    const submit = acted(() => submitStockForm(form));
    return Effect.gen(function* reloadBeforeReply() {
      yield* pinTestDocument;
      const waiting = yield* Latch.make();
      const release = yield* Latch.make();
      state.ownerReplyGate = waiting.open.pipe(Effect.andThen(release.await));
      yield* mount();
      yield* acted(() => typeField(quantity, '3'));
      yield* submit;
      yield* waiting.await;
      const original = Option.getOrThrow(Option.fromUndefinedOr(writes[0]));
      expect(original.key).toEqual(expect.any(String));
      expect(original).toMatchObject({
        body: { effectId: original.key, quantity: { amount: '3' } },
        path: receipt.path,
      });
      expect(state.amount).toBe('14');
      const pending = durableDraft(key);
      expect(pending).toMatchObject({ stockSave: { command: { delta: 3 }, movement: { payload: original.body } } });
      const stored = `ontos:kept-drafts:${window.location.pathname}`;
      const reload = rstest.spyOn(window.location, 'reload').mockImplementation(constVoid);
      try {
        yield* acted(reloadKeepingDrafts);
        expect(reload).toHaveBeenCalledTimes(1);
        const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ drafts: Schema.JsonObject })))(
          sessionStorage.getItem(stored),
        );
        expect(snapshot.drafts[key]).toEqual(pending);
        // Navigation is delayed: the original form is still mounted when its successful WMS reply arrives.
        yield* release.open;
        yield* networkIdle;
        expect(durableDraft(key)).toEqual(pending);
        expect(ledger.attempts).toEqual([]);
        expect(ledger.state.balance).toBe(11);
        expect(messages).toEqual([]);
        unmountAll();
        // A fresh document shares sessionStorage, but not the leaving flag or any cached draft or submission owner.
        const pages = Object.getOwnPropertyDescriptor(document, 'ontosKeptDrafts');
        Option.getOrThrow(Option.liftPredicate(Predicate.isMap)(pages?.value)).clear();
        Reflect.deleteProperty(globalThis, Symbol.for('ontos.kept-drafts.leaving'));
        yield* mount();
        expect(sessionStorage.getItem(stored)).toBeNull();
        expect(document.querySelector<HTMLInputElement>(quantity)?.value).toBe('3');
        yield* submit;
        yield* networkIdle;
        const wire = { body: original.body, key: original.key, path: receipt.path };
        expect(writes.map(({ body, key: ownerKey, path }) => ({ body, key: ownerKey, path }))).toEqual([wire, wire]);
        expect(ledger.attempts).toMatchObject([
          { key: original.key, payload: { command: { delta: 3, reason: 'RECEIPT' } } },
        ]);
        expect(ledger.receipts.size).toBe(1);
        expect(ledger.state.balance).toBe(14);
        expect(state.amount).toBe('14');
        expect(messages).toHaveLength(1);
        expect(durableDraft(key)).toBeUndefined();
      } finally {
        reload.mockRestore();
        yield* release.open;
        Reflect.deleteProperty(globalThis, Symbol.for('ontos.kept-drafts.leaving'));
        sessionStorage.removeItem(stored);
      }
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          unmountAll();
          clearDraft(key);
        }),
      ),
    );
  });

  for (const checkpoint of ['rejected', 'pending'] as const) {
    it.live(`${form}: keeping drafts refuses a stale ${checkpoint} receipt after another form completes it`, () => {
      const ledger = merchandiseLedger(11, 'RECEIPT');
      ledger.state.loseReplies = false;
      const { network, state, writes } = owners(ledger.route);
      state.wms = true;
      state.park = false;
      state.terminal = checkpoint === 'rejected' ? 'REJECTED' : 'APPLIED';
      const key = formKey(form);
      const quantity = form === 'product' ? '#movement-quantity' : '#variant-stock-quantity';
      const shownQuantity = () => document.querySelector<HTMLInputElement>(quantity)?.value;
      const messages: string[] = [];
      const mount = stockFormMount(form, ledger, messages);
      const submit = acted(() => submitStockForm(form));
      return Effect.gen(function* staleReceipt() {
        yield* pinTestDocument;
        yield* mount();
        yield* acted(() => typeField(quantity, '3'));
        const waiting = yield* Latch.make();
        const release = yield* Latch.make();
        const gate = waiting.open.pipe(Effect.andThen(release.await));
        if (checkpoint === 'rejected') {
          yield* submit;
          yield* networkIdle;
          // A retries the rejected receipt, but has not finished reading stock for the replacement.
          state.stockReadGate = gate;
          state.terminal = 'APPLIED';
        } else {
          // WMS applies A's first receipt, but A has not yet seen the reply or projected the movement.
          state.ownerReplyGate = gate;
        }
        yield* submit;
        yield* waiting.await;
        const first = Option.getOrThrow(Option.fromUndefinedOr(writes[0]));
        const snapshot = durableDraft(key);
        expect(snapshot).toMatchObject({
          stockSave: {
            command: { delta: 3 },
            movement:
              checkpoint === 'rejected' ? { lookup: { effectId: first.key }, rejected: true } : { payload: first.body },
          },
        });
        expect(state.amount).toBe(checkpoint === 'rejected' ? '11' : '14');
        expect(ledger.attempts).toEqual([]);
        unmountAll();
        yield* mount();
        expect(shownQuantity()).toBe('3');
        expect(durableDraft(key)).toEqual(snapshot);
        yield* release.open;
        yield* networkIdle;
        const applied = Option.getOrThrow(Option.fromUndefinedOr(writes.at(-1)));
        const receipts = checkpoint === 'rejected' ? [first, applied] : [first];
        if (checkpoint === 'rejected') {
          expect(applied.key).not.toBe(first.key);
        }
        expect(writes.map(({ path }) => path)).toEqual(receipts.map(() => receipt.path));
        expect(ledger.attempts).toMatchObject([
          { key: applied.key, payload: { command: { delta: 3, reason: 'RECEIPT' } } },
        ]);
        expect(messages).toHaveLength(1);
        expect(durableDraft(key)).toBeUndefined();
        expect(shownQuantity()).toBe('3');

        if (checkpoint === 'rejected') {
          yield* submit;
          yield* networkIdle;
          expect(document.body.textContent).toContain('Otevřete formulář znovu');
        } else {
          expect(document.body.textContent).not.toContain('Otevřete formulář znovu');
        }
        const reload = rstest.spyOn(window.location, 'reload').mockImplementation(constVoid);
        try {
          yield* acted(reloadKeepingDrafts);
          expect(reload).not.toHaveBeenCalled();
          expect(sessionStorage.getItem(`ontos:kept-drafts:${window.location.pathname}`)).toBeNull();
          expect(shownQuantity()).toBe('3');
          expect(document.body.textContent).toContain('Otevřete formulář znovu');
        } finally {
          reload.mockRestore();
        }

        unmountAll();
        yield* mount();
        expect(shownQuantity()).toBe(form === 'product' ? '1' : '10');
        expect(ledger.state.balance).toBe(14);
        expect(state.amount).toBe('14');
        expect(writes).toEqual(receipts);
        expect(ledger.attempts).toHaveLength(1);
        expect(ledger.receipts.size).toBe(1);
        expect(durableDraft(key)).toBeUndefined();
      }).pipe(
        Effect.provide(network),
        Effect.ensuring(
          Effect.sync(() => {
            unmountAll();
            clearDraft(key);
          }),
        ),
      );
    });
  }

  it.live(`${form}: a late Merchandise receipt cannot clear or continue over the next movement's checkpoint`, () => {
    // Product: late final receipt. Variant: late correction receipt would also start a stale chained command.
    const ledger = merchandiseLedger(form === 'product' ? 11 : 9, 'RECEIPT');
    ledger.state.loseReplies = false;
    const { network, state, writes } = owners(ledger.route);
    state.wms = true;
    state.park = false;
    state.terminal = 'APPLIED';
    const messages: string[] = [];
    const mount = stockFormMount(form, ledger, messages);
    const submit = () => acted(() => submitStockForm(form));
    const typeQuantity = (quantity: string) =>
      acted(() => typeField(form === 'product' ? '#movement-quantity' : '#variant-stock-quantity', quantity));
    const key = formKey(form);
    return Effect.gen(function* supersedeOriginalSave() {
      yield* pinTestDocument;
      const replyA = yield* Latch.make();
      ledger.state.firstReply = replyA.await;
      yield* mount();
      yield* typeQuantity('3');
      yield* submit();
      yield* networkQuietExcept(1);
      const first = Option.getOrThrow(Option.fromUndefinedOr(ledger.attempts[0]));
      expect(durableDraft(key)).toMatchObject({
        stockSave: { projection: { ...first.payload, idempotencyKey: first.key } },
      });
      unmountAll();
      yield* mount();
      yield* submit();
      yield* networkQuietExcept(1);
      expect(ledger.attempts[1]).toEqual(first);
      expect(ledger.state.balance).toBe(14);
      expect(messages).toHaveLength(1);
      expect(durableDraft(key)).toBeUndefined();
      const completed = ledger.attempts.length;
      unmountAll();
      yield* mount();
      yield* typeQuantity('2');
      const replyB = yield* Latch.make();
      state.loseOwnerReply = true;
      state.ownerReplyGate = replyB.await;
      yield* submit();
      yield* networkQuietExcept(2);
      const second = Option.getOrThrow(Option.fromUndefinedOr(writes[1]));
      expect(second.key).not.toBe(writes[0]?.key);
      const pending = durableDraft(key);
      expect(pending).toMatchObject({ stockSave: { command: { delta: 2 }, movement: { payload: second.body } } });
      yield* replyA.open;
      yield* networkQuietExcept(1);
      expect(ledger.attempts).toHaveLength(completed);
      expect(messages).toHaveLength(1);
      expect(durableDraft(key)).toEqual(pending);
      yield* replyB.open;
      yield* networkIdle;
      unmountAll();
      yield* mount();
      state.loseOwnerReply = false;
      yield* submit();
      yield* networkIdle;
      expect(writes.map(({ body, key: ownerKey, path }) => ({ body, key: ownerKey, path })).slice(1)).toEqual([
        { body: second.body, key: second.key, path: receipt.path },
        { body: second.body, key: second.key, path: receipt.path },
      ]);
      expect(ledger.attempts.slice(completed)).toMatchObject([
        { key: second.key, payload: { command: { delta: 2, reason: 'RECEIPT' } } },
      ]);
      expect(ledger.state.balance).toBe(16);
      expect(state.amount).toBe('16');
      expect(messages).toHaveLength(2);
      expect(durableDraft(key)).toBeUndefined();
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          unmountAll();
          clearDraft(key);
        }),
      ),
    );
  });
}

it.live('a late external grant reply cannot change the mounted variant form’s exact assertion replay', () => {
  const ledger = merchandiseLedger(11, 'RECEIPT');
  ledger.state.loseReplies = false;
  const { network, state, writes } = owners(ledger.route);
  state.loseOwnerReply = true;
  const messages: string[] = [];
  const mount = stockFormMount('variant', ledger, messages);
  const submit = acted(() => submitStockForm('variant'));
  const key = formKey('variant');
  return Effect.gen(function* replayWhileGrantHeld() {
    yield* pinTestDocument;
    const release = yield* Latch.make();
    // Both A and B must restore a grant-only checkpoint, not share a newly created form submission.
    state.grantReply = Effect.succeed(HttpServerResponse.text('truncated grant'));
    yield* mount();
    yield* acted(() => typeField('#variant-stock-quantity', '3'));
    yield* submit;
    yield* networkIdle;
    const grant = Option.getOrThrow(Option.fromUndefinedOr(writes[0]));
    expect(grant.path).toBe(grantStock.path);
    expect(durableDraft(key)).toMatchObject({ stockSave: { movement: { grant: grant.body, grantKey: grant.key } } });
    state.grantReply = release.await.pipe(
      Effect.as(HttpServerResponse.jsonUnsafe(stockGrant satisfies WireReply<typeof grantStock>)),
    );
    unmountAll();
    yield* mount();
    yield* submit;
    yield* networkQuietExcept(1);
    expect(writes[1]).toMatchObject({ body: grant.body, key: grant.key, path: grant.path });
    delete state.grantReply;
    unmountAll();
    yield* mount();
    yield* submit;
    yield* networkQuietExcept(1);
    const assertion = Option.getOrThrow(Option.fromUndefinedOr(writes[3]));
    expect(assertion).toMatchObject({
      body: { items: [{ assertionId: assertion.key, quantity: { amount: '14' } }] },
      path: importStock.path,
    });
    expect(writes[2]).toMatchObject({ body: grant.body, key: grant.key, path: grant.path });
    const pending = durableDraft(key);
    expect(pending).toMatchObject({
      stockSave: { movement: { assertion: assertion.body, assertionId: assertion.key } },
    });
    expect(state.amount).toBe('14');
    yield* release.open;
    yield* networkIdle;
    expect(writes).toHaveLength(4);
    expect(ledger.attempts).toEqual([]);
    expect(durableDraft(key)).toEqual(pending);
    // Stay mounted: a fresh restore would conceal a late mutation of B's in-memory assertion.
    state.loseOwnerReply = false;
    yield* submit;
    yield* networkIdle;
    expect(writes.slice(4).map(({ body, key: ownerKey, path }) => ({ body, key: ownerKey, path }))).toEqual([
      { body: assertion.body, key: assertion.key, path: assertion.path },
    ]);
    expect(ledger.attempts).toMatchObject([
      { key: assertion.key, payload: { command: { delta: 3, reason: 'RECEIPT' } } },
    ]);
    expect(ledger.state.balance).toBe(14);
    expect(messages).toHaveLength(1);
    expect(durableDraft(key)).toBeUndefined();
  }).pipe(
    Effect.provide(network),
    Effect.ensuring(
      Effect.sync(() => {
        unmountAll();
        clearDraft(key);
      }),
    ),
  );
});

for (const [form, remaining] of [
  ['product', 0],
  ['variant', 0],
  ['variant', 1],
] as const) {
  it.live(
    `${form}: a receipt consumed down to ${remaining} is recorded before alignment and survives a lost or rejected alignment reply`,
    () => {
      const ledger = merchandiseLedger(0, 'ADJUSTMENT');
      ledger.state.loseReplies = form === 'product';
      const { network, state, writes } = owners(ledger.route);
      state.wms = form === 'product';
      state.park = false;
      state.terminal = 'APPLIED';
      state.amount = '0';
      state.onOwnerAttempt = () => {
        ledger.state.revision += 1;
      };
      const key = formKey(form);
      const messages: string[] = [];
      const mount = stockFormMount(form, ledger, messages);
      if (form === 'variant') {
        ledger.state.afterStaffReceipt = () => {
          // An intervening sync changes the required alignment from -3 to -2 after the native +3 receipt.
          ledger.state.balance = remaining + 2;
          ledger.state.variantBalance = remaining + 2;
          ledger.state.revision += 1;
        };
      }
      return Effect.gen(function* consumedReceipt() {
        yield* pinTestDocument;
        yield* mount();
        yield* acted(() => typeField(form === 'product' ? '#movement-quantity' : '#variant-stock-quantity', '3'));
        yield* acted(() => submitStockForm(form));
        yield* networkIdle;
        expect(ledger.receipts.size).toBe(0);
        expect(durableDraft(key)).toMatchObject({
          stockSave: { projection: { expectedRevision: 4, revisionRejected: true } },
        });
        // Another issue consumed all or most of the accepted +3 before A's retry.
        ledger.state.balance = remaining;
        ledger.state.variantBalance = remaining;
        state.amount = String(remaining);
        unmountAll();
        yield* mount();
        rstest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        yield* acted(() => submitStockForm(form), settleOnFakeTimers);
        yield* networkIdle;
        yield* passFakeTime('30 seconds', { between: networkIdle });
        rstest.useRealTimers();
        expect(ledger.attempts.slice(1, 3).map(({ payload }) => payload)).toMatchObject([
          { command: { delta: 3, reason: 'RECEIPT' }, expectedRevision: 5 },
          { command: { delta: -3, reason: 'ADJUSTMENT' }, expectedRevision: 6 },
        ]);
        const alignment = Option.getOrThrow(Option.fromUndefinedOr(ledger.attempts[2]));
        expect(durableDraft(key)).toMatchObject({
          stockSave: {
            projection: {
              ...alignment.payload,
              idempotencyKey: alignment.key,
              staffReceiptRevision: 6,
              ...(form === 'variant' && { revisionRejected: true }),
            },
          },
        });
        expect(messages).toHaveLength(0);
        if (form === 'product') {
          expect(ledger.state.lost).toBe(7);
          // Unknown outcome: replay even when fresh Inventory cannot be read.
          state.multiple = true;
        }
        const count = ledger.attempts.length;
        unmountAll();
        yield* mount();
        yield* acted(() => submitStockForm(form));
        yield* networkIdle;
        if (form === 'variant') {
          expect(ledger.attempts.slice(count)).toMatchObject([
            { payload: { command: { delta: -2, reason: 'ADJUSTMENT' }, expectedRevision: 7 } },
          ]);
          expect(ledger.attempts[count]?.key).not.toBe(alignment.key);
        } else {
          expect(ledger.attempts.slice(count)).toEqual([alignment]);
        }
        expect([...ledger.receipts.values()].map(({ payload }) => payload.command.reason)).toEqual([
          'RECEIPT',
          'ADJUSTMENT',
        ]);
        expect(ledger.state.balance).toBe(remaining);
        expect(writes.map(({ path }) => path)).toEqual(
          state.wms ? [receipt.path] : [grantStock.path, importStock.path],
        );
        expect(messages).toHaveLength(1);
        expect(durableDraft(key)).toBeUndefined();
      }).pipe(
        Effect.provide(network),
        Effect.ensuring(
          Effect.sync(() => {
            rstest.useRealTimers();
            unmountAll();
            clearDraft(key);
          }),
        ),
      );
    },
  );
}

it.live(
  'an accepted external import with an unreadable current position retains its exact assertion for recovery',
  () => {
    const { network, state, writes } = owners();
    state.amount = '10';
    state.onOwnerAttempt = () => {
      state.multiple = true;
    };
    const save: SymmyStockSave = {};
    return Effect.gen(function* recoverCurrentPosition() {
      yield* pinTestDocument;
      const failure = yield* Effect.flip(
        writeThroughSymmyVariant({ ...input, merchandiseOnHand: 10, stockDelta: 3, stockSave: save }),
      );
      expect(failure).toContain('více');
      expect(state.amount).toBe('13');
      const original = Option.getOrThrow(Option.fromUndefinedOr(writes.at(-1)));
      expect(save).toMatchObject({ movement: { assertion: original.body, assertionId: original.key } });
      expect(save.projection).toBeUndefined();
      delete state.onOwnerAttempt;
      state.multiple = false;
      state.amount = '14';
      state.assertionId = id(95);
      const sent = writes.length;
      expect(
        yield* writeThroughSymmyVariant({ ...input, merchandiseOnHand: 10, stockDelta: 3, stockSave: save }),
      ).toEqual({
        stock: { after: 14, before: 11 },
      });
      expect(writes.slice(sent).map(({ body, key, path }) => ({ body, key, path }))).toEqual([
        { body: original.body, key: original.key, path: original.path },
      ]);
      expect(state.amount).toBe('14');
      expect(state.assertionId).toBe(id(95));
    }).pipe(Effect.provide(network));
  },
);

for (const first of ['product', 'variant'] as const) {
  it.live(`${first}: replayed external acceptance preserves a later receipt projected by another form`, () => {
    const second = first === 'product' ? 'variant' : 'product';
    const ledger = merchandiseLedger(10, 'RECEIPT');
    ledger.state.loseReplies = false;
    const { network, state, writes } = owners(ledger.route);
    state.amount = '10';
    state.park = false;
    state.loseOwnerReply = true;
    const messages: string[] = [];
    const firstKey = formKey(first);
    const secondKey = formKey(second);
    const mountFirst = stockFormMount(first, ledger, messages, false, true);
    const mountSecond = stockFormMount(second, ledger, messages, false, true);
    return Effect.gen(function* replayAfterAnotherReceipt() {
      yield* pinTestDocument;
      yield* mountFirst();
      yield* acted(() => typeField(first === 'product' ? '#movement-quantity' : '#variant-stock-quantity', '3'));
      rstest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      yield* acted(() => submitStockForm(first), settleOnFakeTimers);
      yield* networkIdle;
      yield* passFakeTime('30 seconds', { between: networkIdle });
      rstest.useRealTimers();
      expect(state.amount).toBe('13');
      expect(ledger.attempts).toEqual([]);
      const original = Option.getOrThrow(Option.fromUndefinedOr(writes.find(({ path }) => path === importStock.path)));
      expect(durableDraft(firstKey)).toMatchObject({
        stockSave: { movement: { assertion: original.body, assertionId: original.key } },
      });
      state.loseOwnerReply = false;
      unmountAll();
      yield* mountSecond();
      yield* acted(() => typeField(second === 'product' ? '#movement-quantity' : '#variant-stock-quantity', '1'));
      yield* acted(() => submitStockForm(second));
      yield* networkIdle;
      expect(state.amount).toBe('14');
      expect(ledger.state.balance).toBe(14);
      expect(ledger.receipts.size).toBe(2);
      const laterAssertion = state.assertionId;
      unmountAll();
      yield* mountFirst();
      const sent = writes.length;
      yield* acted(() => submitStockForm(first));
      yield* networkIdle;
      expect(writes.slice(sent).map(({ body, key, path }) => ({ body, key, path }))).toEqual([
        { body: original.body, key: original.key, path: original.path },
      ]);
      expect(state.assertionId).toBe(laterAssertion);
      expect(state.amount).toBe('14');
      expect(ledger.state.balance).toBe(14);
      expect(ledger.attempts.slice(-2)).toMatchObject([
        { payload: { command: { delta: -3, reason: 'ADJUSTMENT' } } },
        { payload: { command: { delta: 3, reason: 'RECEIPT' } } },
      ]);
      expect(
        ledger.attempts.filter(({ payload }) => payload.command.reason === 'RECEIPT' && payload.command.delta === 3),
      ).toHaveLength(1);
      expect(ledger.receipts.size).toBe(4);
      expect(messages).toHaveLength(2);
      expect(durableDraft(firstKey)).toBeUndefined();
      expect(durableDraft(secondKey)).toBeUndefined();
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          rstest.useRealTimers();
          unmountAll();
          clearDraft(firstKey);
          clearDraft(secondKey);
        }),
      ),
    );
  });
}

for (const [form, initial, lose, fault] of [
  ['product', 11, 'RECEIPT', 'unknown projection'],
  ['variant', 9, 'RECEIPT', 'unknown projection'],
  ['product', 9, 'ADJUSTMENT', 'unknown projection'],
  ['product', 3, 'ISSUE', 'unknown projection'],
  ['product', 11, 'RECEIPT', 'lost import reply'],
  ['variant', 11, 'RECEIPT', 'lost WMS reply'],
  ['product', 9, 'ADJUSTMENT', 'revision rejected'],
  ['variant', 11, 'RECEIPT', 'revision rejected'],
  ['product', 8, 'ADJUSTMENT', 'sync before correction'],
  ['variant', 8, 'ADJUSTMENT', 'another completed movement'],
  ['product', 8, 'RECEIPT', 'conflict after correction'],
] as const) {
  it.live(`${form} stock form preserves ${lose} on ${fault}`, () => {
    const ledger = merchandiseLedger(initial, lose, () => {
      if (fault === 'conflict after correction' && ledger.state.revision === 5) {
        // The first correction committed at 5. An upsert lands before its chained staff receipt.
        ledger.state.revision += 1;
        ledger.state.balance = 12;
      }
    });
    const { network, state, writes } = owners(ledger.route);
    const finalBalance = lose === 'ISSUE' ? 0 : 14;
    if (lose === 'ISSUE') {
      state.amount = '3';
    }
    state.wms = fault !== 'lost import reply' && fault !== 'another completed movement';
    state.loseOwnerReply = fault === 'lost import reply' || fault === 'lost WMS reply';
    ledger.state.loseReplies = fault === 'unknown projection';
    state.park = false;
    state.terminal = 'APPLIED';
    const messages: string[] = [];
    const draftKey = formKey(form);
    const checkpoint = () => durableDraft(draftKey);
    const ownerSnapshots: (Schema.Json | undefined)[] = [];
    state.onOwnerAttempt = () => {
      ownerSnapshots.push(checkpoint());
      if (fault === 'revision rejected') {
        ledger.state.revision += 1;
      }
      if (fault === 'sync before correction' || fault === 'another completed movement') {
        ledger.state.revision += 1;
        ledger.state.balance = fault === 'sync before correction' ? 10 : 14;
        ledger.state.variantBalance = ledger.state.balance;
      }
    };
    const conflict =
      fault === 'sync before correction' ||
      fault === 'another completed movement' ||
      fault === 'conflict after correction';
    if (conflict) {
      state.amount = '10';
    }
    const mount = stockFormMount(form, ledger, messages);
    return Effect.gen(function* retryForm() {
      yield* pinTestDocument;
      yield* mount();
      if (lose === 'ISSUE') {
        yield* acted(() => selectMovementReason('ISSUE'));
      }
      yield* acted(() => typeField(form === 'product' ? '#movement-quantity' : '#variant-stock-quantity', '3'));
      rstest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      yield* acted(() => submitStockForm(form), settleOnFakeTimers);
      yield* networkIdle;
      yield* passFakeTime('30 seconds', { between: networkIdle });
      rstest.useRealTimers();
      if (state.loseOwnerReply) {
        expect(ledger.attempts).toEqual([]);
        expect(state.amount).toBe('14');
        const original = Option.getOrThrow(Option.fromUndefinedOr(writes.at(-1)));
        expect(ownerSnapshots[0]).toMatchObject({
          stockSave: {
            command: { delta: 3, productId: 'product-1', reason: 'RECEIPT' },
            movement: state.wms ? { payload: original.body } : { assertion: original.body, assertionId: original.key },
          },
        });
        // Plain F5: no reloadKeepingDrafts() and no old React ref. The new form must take its stored intent.
        unmountAll();
        yield* mount();
        if (form === 'variant') {
          yield* acted(() => selectMovementReason('ADJUSTMENT', 'stockReason'));
          yield* acted(() => submitStockForm(form));
          expect(document.body.textContent).toContain('Nejprve dokončete ověření původního skladového pohybu.');
          expect(ledger.attempts).toEqual([]);
          yield* acted(() => selectMovementReason('RECEIPT', 'stockReason'));
        }
        const sent = writes.length;
        state.loseOwnerReply = false;
        yield* acted(() => submitStockForm(form));
        yield* networkIdle;
        expect(writes.slice(sent).map(({ body, key, path }) => ({ body, key, path }))).toEqual([
          { body: original.body, key: original.key, path: original.path },
        ]);
        expect(ledger.state.balance).toBe(14);
        expect(ledger.receipts.size).toBe(1);
        expect(messages).toHaveLength(1);
        expect(checkpoint()).toBeUndefined();
        return;
      }
      if (conflict || fault === 'revision rejected') {
        expect(ledger.attempts[0]?.payload).toMatchObject({
          command: initial === 11 ? { delta: 3, reason: 'RECEIPT' } : { delta: 2, reason: 'ADJUSTMENT' },
          expectedRevision: 4,
        });
        expect(ledger.receipts.size).toBe(fault === 'conflict after correction' ? 1 : 0);
        const rejected = Option.getOrThrow(Option.fromUndefinedOr(ledger.attempts.at(-1)));
        expect(checkpoint()).toMatchObject({
          stockSave: { projection: { ...rejected.payload, revisionRejected: true } },
        });
        const count = ledger.attempts.length;
        unmountAll();
        yield* mount();
        if (fault === 'another completed movement') {
          // B's receipt and projection include A's accepted +3 and B's +1. A's old assertion receipt still says 13.
          state.amount = '14';
        }
        state.multiple = true;
        yield* acted(() => submitStockForm(form));
        yield* networkIdle;
        expect(document.body.textContent).toContain('více skladových pozic');
        expect(ledger.attempts).toHaveLength(count);
        state.multiple = false;
        const revisionBeforeRetry = ledger.state.revision;
        const balanceBeforeRetry = ledger.state.balance;
        yield* acted(() => submitStockForm(form));
        yield* networkIdle;
        const retried = ledger.attempts.slice(count);
        const correction = Number(state.amount) - 3 - balanceBeforeRetry;
        const staffCommand = { delta: 3, reason: 'RECEIPT' };
        expect(retried.map(({ payload }) => payload)).toMatchObject(
          correction === 0
            ? [{ command: staffCommand, expectedRevision: revisionBeforeRetry }]
            : [
                { command: { delta: correction, reason: 'ADJUSTMENT' }, expectedRevision: revisionBeforeRetry },
                { command: staffCommand, expectedRevision: revisionBeforeRetry + 1 },
              ],
        );
        const keys = ledger.attempts.map(({ key }) => key);
        expect(new Set(keys).size).toBe(keys.length);
        expect(ledger.state.balance).toBe(Number(state.amount));
        expect(writes.map(({ path }) => path)).toEqual(
          state.wms ? [receipt.path] : [grantStock.path, importStock.path],
        );
        expect(messages).toHaveLength(1);
        expect(checkpoint()).toBeUndefined();
        return;
      }
      expect(ledger.state.lost, document.body.textContent ?? '').toBe(7);
      expect(ledger.state.balance).toBe(lose === 'ADJUSTMENT' ? 11 : finalBalance);
      expect(messages).toEqual([]);
      const first = Option.getOrThrow(Option.fromUndefinedOr(ledger.attempts.at(-1)));
      // The shell's reload button serializes the form while the committed reply is still missing.
      expect(snapshotDraft(draftKey)).toMatchObject({
        stockSave: { projection: { ...first.payload, idempotencyKey: first.key } },
      });
      const count = ledger.attempts.length;
      // The detail invalidation returns the balance and revision AFTER our committed movement. Even if Inventory
      // can no longer give one balance, an unknown Merchandise receipt must replay without trying to rebase.
      state.multiple = true;
      unmountAll();
      yield* mount();
      yield* Effect.promise(() =>
        act(async () => {
          submitStockForm(form);
          await browserRuntime.runPromise(networkIdle);
        }),
      );
      if (lose === 'ADJUSTMENT') {
        expect(ledger.attempts.slice(count)).toEqual([
          first,
          {
            key: writes[0]?.key,
            payload: {
              command: { _tag: 'RecordStockMovement', delta: 3, productId: 'product-1', reason: 'RECEIPT' },
              expectedRevision: 5,
            },
          },
        ]);
      } else {
        expect(ledger.attempts.slice(count)).toEqual([first]);
      }
      expect(messages).toHaveLength(1);
      expect(ledger.state.balance).toBe(finalBalance);
      expect(ledger.receipts.size).toBe(initial === 9 ? 2 : 1);
      expect(writes.map(({ path }) => path)).toEqual([lose === 'ISSUE' ? issue.path : receipt.path]);
    }).pipe(
      Effect.provide(network),
      Effect.ensuring(
        Effect.sync(() => {
          rstest.useRealTimers();
          unmountAll();
          clearDraft(draftKey);
        }),
      ),
    );
  });
}
