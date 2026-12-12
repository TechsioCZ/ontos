#!/usr/bin/env node
/**
 * The OntOS Demo business buyer on DEV (https://ontos.web-revolution.cz): everything a business buyer needs before the
 * governed Order chain (Cart → purchase proposal → approval → Pricing quotation → Tax candidate → Order) can run, created
 * only through the owners' own Actions as demo-owner, never through SQL.
 *
 *   cd app && node scripts/demo/seed-dev-order-buyer.mts [--accounts ~/.config/ontos-dev/accounts.json] [--out file]
 *
 * One run reads each owner's current state first and writes only what is missing, with idempotency keys derived from
 * the exact request, so a rerun writes nothing and prints the same ids. What it holds (fixed ids are UUIDv5 of
 * `dev-order-buyer-v1`):
 * - Catalog: the unit "Kus (pekárna)" and four ACTIVE Products with one Variant and a SKU each (PEK-…).
 * - Storefront Registry and Market Catalog: the B2B storefront `ontos-demo-b2b` and the B2B Market `ONTOS-DEMO-B2B-CZ`
 *   (CZ, cs) of the OntOS Demo company, associated with it.
 * - Pricing: CZK supported, and one CZK pre-tax Price per Variant in that Market's B2B scope (no price group).
 * - Tax: the company's VAT payer regime and `cz.vat.standard` / `cz.vat.reduced` (seed-tax-baseline.mts).
 * - Payment Term Catalog: `DEMO_NET_14` (14 days from invoice issue).
 * - Party Registry: the organization "Pekárna Novák s.r.o." with the CUSTOMER role in the OntOS Demo company.
 * - Customer Context: its purchasing profile; demo-owner as access administrator (bootstrapped with its own short-lived
 *   API key, the only provenance Customer Context admits for it), approver and settings manager;
 *   demo-admin as the buyer; a 10 000 CZK purchase limit; a one-level approval hierarchy (demo-owner, no self-approval)
 *   from 0 CZK; the `DEMO_NET_14` entitlement and preference; a billing and a delivery address.
 * The ids end up in `--out` (JSON) and on stdout; no password is ever printed.
 */
import { NodeServices } from '@effect/platform-node';
import { Console, DateTime, Effect, Exit, FileSystem, Layer, Match, Option, Predicate, Ref, Schema } from 'effect';
import type { Redacted } from 'effect';
import { Command, Flag } from 'effect/cli';
import { Cookies, FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  CurrentSessionSchema,
  IssueApiKeyPayloadSchema,
  SignInPayloadSchema,
  SwitchTenantPayloadSchema,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import { TenantIdSchema } from '../../packages/core-runtime/src/access/ids.ts';
import { issueApiKeyGatewayContext } from '../../packages/shared-contracts/src/gateway-context-api-key.ts';
import {
  GatewayContextRequestSchema,
  GatewayContextResponseSchema,
} from '../../packages/shared-contracts/src/gateway-context.ts';
import { AssignSkuPayloadSchema, AssignSkuResultSchema } from '../../verticals/catalog/shared/actions/assign-sku.ts';
import {
  ConfirmVariantCombinationPayloadSchema,
  ConfirmVariantCombinationResultSchema,
} from '../../verticals/catalog/shared/actions/confirm-variant-combination.ts';
import {
  CreateProductUnitPayloadSchema,
  CreateProductUnitResultSchema,
} from '../../verticals/catalog/shared/actions/create-product-unit.ts';
import {
  CreateProductPayloadSchema,
  CreateProductResultSchema,
} from '../../verticals/catalog/shared/actions/create-product.ts';
import {
  DecideProductTypeUnnecessaryPayloadSchema,
  DecideProductTypeUnnecessaryResultSchema,
} from '../../verticals/catalog/shared/actions/decide-product-type-unnecessary.ts';
import {
  GovernVariantAxesPayloadSchema,
  GovernVariantAxesResultSchema,
} from '../../verticals/catalog/shared/actions/govern-variant-axes.ts';
import {
  SetProductLocalizedFactsPayloadSchema,
  SetProductLocalizedFactsResultSchema,
} from '../../verticals/catalog/shared/actions/set-product-localized-facts.ts';
import {
  SetProductUnitTargetDivisibilityPayloadSchema,
  SetProductUnitTargetDivisibilityResultSchema,
} from '../../verticals/catalog/shared/actions/set-product-unit-target-divisibility.ts';
import {
  UpdateProductPayloadSchema,
  UpdateProductResultSchema,
} from '../../verticals/catalog/shared/actions/update-product.ts';
import {
  ProductDetailRequestSchema,
  ProductDetailResponseSchema,
} from '../../verticals/catalog/shared/apis/product-detail.ts';
import { SkuLookupRequestSchema, SkuLookupResponseSchema } from '../../verticals/catalog/shared/apis/sku-lookup.ts';
import {
  VariantHistoryRequestSchema,
  VariantHistoryResponseSchema,
} from '../../verticals/catalog/shared/apis/variant-history.ts';
import {
  AddSavedAddressPayloadSchema,
  AddSavedAddressResultSchema,
} from '../../verticals/commerce-customer-context/shared/actions/add-saved-address.ts';
import {
  BootstrapCounterpartyAccessAdministratorPayloadSchema,
  BootstrapCounterpartyAccessAdministratorResultSchema,
} from '../../verticals/commerce-customer-context/shared/actions/bootstrap-counterparty-access-administrator.ts';
import {
  ChangeCounterpartyPurchaseLimitPayloadSchema,
  ChangeCounterpartyPurchaseLimitResultSchema,
} from '../../verticals/commerce-customer-context/shared/actions/change-counterparty-purchase-limit.ts';
import {
  ChangeCustomerPaymentTermsPayloadSchema,
  ChangeCustomerPaymentTermsResultSchema,
} from '../../verticals/commerce-customer-context/shared/actions/change-customer-payment-terms.ts';
import { CreateApprovalHierarchyPayloadSchema } from '../../verticals/commerce-customer-context/shared/actions/create-approval-hierarchy.ts';
import {
  CreateCounterpartyPurchasingProfilePayloadSchema,
  CreateCounterpartyPurchasingProfileResultSchema,
} from '../../verticals/commerce-customer-context/shared/actions/create-counterparty-purchasing-profile.ts';
import {
  GrantCounterpartyCommerceAccessPayloadSchema,
  GrantCounterpartyCommerceAccessResultSchema,
} from '../../verticals/commerce-customer-context/shared/actions/grant-counterparty-commerce-access.ts';
import {
  CounterpartyCommerceAccessListRequestSchema,
  CounterpartyCommerceAccessListResponseSchema,
} from '../../verticals/commerce-customer-context/shared/apis/counterparty-commerce-access-list.ts';
import {
  CustomerPaymentTermEntitlementReadRequestSchema,
  CustomerPaymentTermEntitlementReadResponseSchema,
} from '../../verticals/commerce-customer-context/shared/apis/customer-payment-term-entitlement-read.ts';
import {
  PurchaseLimitPolicyReadRequestSchema,
  PurchaseLimitPolicyReadResponseSchema,
} from '../../verticals/commerce-customer-context/shared/apis/purchase-limit-policy-read.ts';
import type { CounterpartyPermissionCode } from '../../verticals/commerce-customer-context/shared/domain/permission-catalog.ts';
import { CreateApprovalHierarchyResultSchema } from '../../verticals/commerce-customer-context/shared/domain/purchasing-approval.ts';
import {
  AssociateStorefrontPayloadSchema,
  CreateMarketPayloadSchema,
  CreateMarketResultSchema,
  StorefrontAssociationResultSchema,
} from '../../verticals/commerce-market-catalog/shared/action-contracts.ts';
import {
  CurrentMarketCatalogRequestSchema,
  CurrentMarketCatalogResponseSchema,
} from '../../verticals/commerce-market-catalog/shared/apis/current-market-catalog.ts';
import {
  CounterpartyCustomerOnboardPayloadSchema,
  CounterpartyCustomerOnboardResultSchema,
} from '../../verticals/party-registry/shared/actions/counterparty-customer-onboard.ts';
import {
  CustomerListRequestSchema,
  CustomerListResponseSchema,
} from '../../verticals/party-registry/shared/apis/customer-list.ts';
import {
  CreatePartyPayloadSchema,
  CreatePartyResultSchema,
} from '../../verticals/party-registry/shared/actions/create-party.ts';
import {
  CreatePaymentTermPayloadSchema,
  CreatePaymentTermResultSchema,
} from '../../verticals/payment-term-catalog/shared/actions/create-payment-term.ts';
import {
  ListPaymentTermsRequestSchema,
  ListPaymentTermsResponseSchema,
} from '../../verticals/payment-term-catalog/shared/apis/list-payment-terms.ts';
import {
  PaymentTermHistoryRequestSchema,
  PaymentTermHistoryResponseSchema,
} from '../../verticals/payment-term-catalog/shared/apis/payment-term-history.ts';
import {
  DefinePricePayloadSchema,
  DefinePriceResultSchema,
} from '../../verticals/pricing/shared/actions/define-price.ts';
import {
  GrantExternalPriceSourceAuthorityPayloadSchema,
  GrantExternalPriceSourceAuthorityResultSchema,
} from '../../verticals/pricing/shared/actions/grant-external-price-source-authority.ts';
import {
  SetSupportedCurrenciesPayloadSchema,
  SetSupportedCurrenciesResultSchema,
} from '../../verticals/pricing/shared/actions/set-supported-currencies.ts';
import {
  CurrentSupportedCurrenciesRequestSchema,
  CurrentSupportedCurrenciesResponseSchema,
} from '../../packages/pricing-contracts/src/apis/current-supported-currencies.ts';
import {
  PriceScheduleRequestSchema,
  PriceScheduleResponseSchema,
} from '../../verticals/pricing/shared/apis/price-schedule.ts';
import {
  RegisterStorefrontApplicationPayloadSchema,
  RegisterStorefrontApplicationResultSchema,
} from '../../verticals/storefront-registry/shared/actions/register-storefront-application.ts';
import {
  StorefrontApplicationsRequestSchema,
  StorefrontApplicationsResponseSchema,
} from '../../verticals/storefront-registry/shared/apis/storefront-applications.ts';
import { demoId } from './fixture-ids.mts';
import { connectSeedClient, DemoSeedError } from './seed-client.mts';
import type { SeedClient, SeedWriteCheckpoint } from './seed-client.mts';
import { connectHttpTenant, runTaxBaseline } from './seed-tax-baseline.mts';

const NAMESPACE = 'dev-order-buyer-v1';
const ORIGIN = 'https://ontos.web-revolution.cz';
const TENANT_ID = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
/** The OntOS Demo company: the seller of every Order of this buyer. */
const SELLER_ID = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const OWNER_EMAIL = 'demo-owner@ontos.web-revolution.cz';
const BUYER_EMAIL = 'demo-admin@ontos.web-revolution.cz';
/** One fixed instant for every effective date, so a rerun sends the same requests. */
const EFFECTIVE_FROM = '2026-12-01T00:00:00.000Z';
const reason = 'DEV: obchodní odběratel pro objednávky OntOS Demo';
const evidenceRefs: readonly [string] = [NAMESPACE];

export const BUYER_NAME = 'Pekárna Novák s.r.o.';
export const STOREFRONT_APP_ID = 'ontos-demo-b2b';
export const MARKET_CODE = 'ONTOS-DEMO-B2B-CZ';
export const PAYMENT_TERM_CODE = 'DEMO_NET_14';
export const PURCHASE_LIMIT_CZK = '10000';
export const BUYER_PRODUCTS = [
  {
    description: 'Pšeničná mouka hladká T530 pro chléb i jemné pečivo, pytel 25 kg.',
    name: 'Mouka pšeničná hladká T530, 25 kg',
    netCzk: '389',
    sku: 'PEK-MOUKA-T530-25',
  },
  {
    description: 'Čerstvé pekařské droždí, blok 1 kg, skladujte při 2–6 °C.',
    name: 'Droždí čerstvé, 1 kg',
    netCzk: '79',
    sku: 'PEK-DROZDI-1',
  },
  {
    description: 'Krystalový cukr krupice, pytel 50 kg.',
    name: 'Cukr krupice, 50 kg',
    netCzk: '1290',
    sku: 'PEK-CUKR-50',
  },
  {
    description: 'Pekařské máslo s obsahem tuku 82 %, blok 5 kg.',
    name: 'Máslo 82 %, 5 kg',
    netCzk: '1150',
    sku: 'PEK-MASLO-5',
  },
] as const;
type ProductSpec = (typeof BUYER_PRODUCTS)[number];

const id = (key: string) => demoId(NAMESPACE, key);
const fail = (message: string) => new DemoSeedError({ reason: message });
const ref = <const M extends string, const T extends string>(moduleId: M, resourceType: T, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: TENANT_ID,
});
const CATALOG = 'catalog';
const CCC = 'commerce-customer-context';
const MARKETS = 'commerce-market-catalog';
const PARTY = 'party-registry';
const PAYMENT_TERMS = 'payment-term-catalog';
const PRICING = 'pricing';
const STOREFRONTS = 'storefront-registry';
const catalogModule = 'commerce.catalog';
const seller = ref('core.identity', 'core.identity.legal-entity', SELLER_ID);
const market = ref('commerce.market-catalog', 'commerce.market-catalog.market', id('market-b2b-cz'));
const unitRef = ref(catalogModule, 'commerce.catalog.product-unit', id('unit-kus'));
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** The exact request is the idempotency key: a rerun replays, a changed request is a new write. */
const ActionIdentity = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String]));
const actionKey: SeedWriteCheckpoint = (audience, route, payload) =>
  Schema.encodeEffect(ActionIdentity)([audience, route, payload]).pipe(
    Effect.map(id),
    Effect.mapError(() => fail('Cannot encode the action identity.')),
  );

type Caller = Pick<SeedClient, 'call'>;
const read = <P extends Schema.Top, R extends Schema.Top>(
  client: Caller,
  audience: string,
  slug: string,
  request: P,
  input: P['Encoded'],
  response: R,
) =>
  Effect.gen(function* readOwner() {
    const wire = Schema.toEncoded(request);
    const payload = yield* Schema.decodeUnknownEffect(wire)(input);
    return yield* client.call(audience, `/reads/${slug}`, wire, payload, Schema.toEncoded(response));
  });
const action = <P extends Schema.Top, R extends Schema.Top>(
  client: Caller,
  audience: string,
  slug: string,
  request: P,
  input: P['Encoded'],
  response: R,
) =>
  Effect.gen(function* runAction() {
    const wire = Schema.toEncoded(request);
    const payload = yield* Schema.decodeUnknownEffect(wire)(input);
    return yield* client.call(
      audience,
      `/${audience}/actions/${slug}`,
      wire,
      payload,
      Schema.toEncoded(response),
      true,
    );
  });

const AuthBindingIdSchema = Schema.String.pipe(Schema.brand('AuthBindingId'));
const IssuedKeySchema = Schema.Struct({
  authBindingId: AuthBindingIdSchema,
  secret: Schema.RedactedFromValue(Schema.String),
});
const RevokeKeySchema = Schema.Struct({
  authBindingId: AuthBindingIdSchema,
  expectedStatus: Schema.Literal('active'),
  newStatus: Schema.Literal('revoked'),
  reason: Schema.String,
});
const SHELL_API_ROOT = `${ORIGIN}/shell-super-app-api`;

/** A failure's tag, never its contents (which may carry a credential). */
const describe = (problem: { readonly _tag: string }): string => problem._tag;

/** One signed-in Shell browser of demo-owner: its cookie jar, and the composition revision it was published. */
interface ShellSession {
  readonly compositionRevision: string;
  readonly post: <P extends Schema.Top>(
    route: string,
    schema: P,
    value: P['Type'],
    key?: string,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, DemoSeedError, P['EncodingServices']>;
  readonly send: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, DemoSeedError>;
}

/** One owner route under a gateway assertion, keyed by the exact request when it writes. */
const ownerRequest = <P extends Schema.Top, R extends Schema.Top>(
  session: ShellSession,
  assertion: { readonly apiBaseUrl: string; readonly compositionRevision: string; readonly token: string },
  target: { readonly audience: string; readonly route: string; readonly write: boolean },
  input: P,
  payload: P['Type'],
  output: R,
) =>
  Effect.gen(function* requestOwner() {
    const key = target.write
      ? yield* actionKey(
          target.audience,
          target.route,
          yield* Schema.encodeEffect(Schema.fromJsonString(input))(payload),
        )
      : undefined;
    const request = yield* HttpClientRequest.schemaBodyJson(input)(
      HttpClientRequest.post(`${new URL(assertion.apiBaseUrl, ORIGIN).href.replace(/\/$/u, '')}${target.route}`, {
        headers: {
          authorization: `Bearer ${assertion.token}`,
          'idempotency-key': key,
          'x-ontos-composition-revision': assertion.compositionRevision,
        },
      }),
      payload,
    );
    const response = yield* session.send(request);
    return yield* HttpClientResponse.schemaBodyJson(output)(response);
  });

/** A tenant-only gateway assertion: Catalog and Storefront Registry writes and Pricing currencies are Tenant facts. */
const tenantCall =
  (session: ShellSession): SeedClient['call'] =>
  (audience, route, input, payload, output, write) =>
    Effect.gen(function* callTenantOwner() {
      const body = yield* Schema.decodeUnknownEffect(GatewayContextRequestSchema)({
        audience,
        compositionRevision: session.compositionRevision,
      });
      const response = yield* session.post('/auth/gateway-context', GatewayContextRequestSchema, body);
      const assertion = yield* HttpClientResponse.schemaBodyJson(GatewayContextResponseSchema)(response);
      return yield* ownerRequest(
        session,
        assertion,
        { audience, route, write: write === true },
        input,
        payload,
        output,
      );
    }).pipe(
      Effect.mapError((problem) =>
        Schema.is(DemoSeedError)(problem) ? problem : fail(`${route}: ${describe(problem)}`),
      ),
    );

/**
 * One owner Action as demo-owner's own short-lived API key in the selling company: Customer Context admits the
 * counterparty access-administrator bootstrap only from API-key provenance, never from a browser session. The key is
 * revoked again before this returns.
 */
const apiKeyCall =
  (session: ShellSession): SeedClient['call'] =>
  (audience, route, input, payload, output) =>
    Effect.gen(function* callAsApiKey() {
      const issuedResponse = yield* session.post(
        '/auth/identity/api-keys/self',
        IssueApiKeyPayloadSchema,
        { name: 'dev-order-buyer-seed' },
        randomUUID(),
      );
      const issued = yield* HttpClientResponse.schemaBodyJson(IssuedKeySchema)(issuedResponse);
      const revoke = session
        .post(
          '/auth/identity/api-keys/self/status',
          RevokeKeySchema,
          { authBindingId: issued.authBindingId, expectedStatus: 'active', newStatus: 'revoked', reason },
          randomUUID(),
        )
        .pipe(Effect.ignore);
      const useKey = issueApiKeyGatewayContext(
        { audience, compositionRevision: session.compositionRevision, legalEntityId: SELLER_ID },
        { apiKey: issued.secret, baseUrl: SHELL_API_ROOT, requestCorrelation: randomUUID() },
      ).pipe(
        Effect.flatMap((assertion) =>
          ownerRequest(session, assertion, { audience, route, write: true }, input, payload, output),
        ),
      );
      return yield* useKey.pipe(Effect.ensuring(revoke));
    }).pipe(
      Effect.mapError((problem) =>
        Schema.is(DemoSeedError)(problem) ? problem : fail(`${route}: ${describe(problem)}`),
      ),
    );

/** Sends one Shell request with the session's cookies and keeps the cookies it sets; a non-2xx answer fails. */
const sendWith =
  (http: HttpClient.HttpClient, jar: Ref.Ref<Cookies.Cookies>) => (request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* sendRequest() {
      const cookies = yield* Ref.get(jar);
      const response = yield* http
        .execute(
          HttpClientRequest.setHeaders(request, {
            cookie: Cookies.toCookieHeader(cookies),
            origin: ORIGIN,
            'x-correlation-id': randomUUID(),
          }),
        )
        .pipe(
          Effect.timeout('30 seconds'),
          Effect.mapError((problem) => fail(`${new URL(request.url).pathname}: ${problem._tag}`)),
        );
      if (response.status < 200 || response.status >= 300) {
        const body = yield* response.text.pipe(Effect.orElseSucceed(() => ''));
        return yield* fail(`${new URL(request.url).pathname}: HTTP ${response.status} ${body.slice(0, 600)}`);
      }
      yield* Ref.set(jar, Cookies.merge(cookies, response.cookies));
      return response;
    });

/** demo-owner signed in to the OntOS Demo tenant context (no company selected). */
const openTenantSession = (email: string, password: Redacted.Redacted) =>
  Effect.gen(function* openTenant() {
    const send = sendWith(yield* HttpClient.HttpClient, yield* Ref.make(Cookies.empty));
    const post: ShellSession['post'] = (route, schema, value, key) =>
      HttpClientRequest.schemaBodyJson(schema)(
        HttpClientRequest.post(`${SHELL_API_ROOT}${route}`, {
          headers: key === undefined ? {} : { 'idempotency-key': key },
        }),
        value,
      ).pipe(
        Effect.mapError((problem) => (Schema.is(DemoSeedError)(problem) ? problem : fail(`${route}: ${problem._tag}`))),
        Effect.flatMap(send),
      );
    yield* post('/auth/sign-in', SignInPayloadSchema, { email, password });
    yield* Effect.addFinalizer(() => post('/auth/sign-out', Schema.Struct({}), {}).pipe(Effect.ignore));
    // The Shell publishes its composition revision to a company session; the tenant context reuses it.
    const published = yield* send(HttpClientRequest.get(`${SHELL_API_ROOT}/shell/composition`));
    const { compositionRevision } = yield* HttpClientResponse.schemaBodyJson(
      Schema.Struct({ compositionRevision: Schema.String }),
    )(published);
    yield* post('/auth/tenant/switch', SwitchTenantPayloadSchema, { tenantId: TenantIdSchema.make(TENANT_ID) });
    yield* post('/auth/context/tenant', Schema.Struct({}), {});
    const sessionResponse = yield* send(HttpClientRequest.get(`${SHELL_API_ROOT}/auth/session`));
    const current = yield* HttpClientResponse.schemaBodyJson(CurrentSessionSchema)(sessionResponse);
    if (current.state !== 'tenant_authenticated' || current.identity.tenantId !== TENANT_ID) {
      return yield* fail('The tenant session of demo-owner is not in the OntOS Demo tenant context.');
    }
    const session: ShellSession = { compositionRevision, post, send };
    return { call: tenantCall(session), callWithOwnApiKey: apiKeyCall(session) };
  });

// ---------------------------------------------------------------------------------------------------- Catalog

/** SKU lookup is a company read: it answers for the selling company's session, not the tenant context. */
const findSku = (company: Caller, sku: string) =>
  read(company, CATALOG, 'sku-lookup', SkuLookupRequestSchema, { code: sku }, SkuLookupResponseSchema).pipe(
    Effect.map((found) =>
      Predicate.isTagged(found, 'found') && found.state === 'CURRENT' && found.target.kind === 'VARIANT'
        ? Option.some(found.target.variantId)
        : Option.none(),
    ),
  );

const seedUnit = (tenant: Caller) =>
  action(
    tenant,
    CATALOG,
    'create-product-unit',
    CreateProductUnitPayloadSchema,
    { code: 'PEK-KS', evidenceRefs, label: 'Kus (pekárna)', reason, rule: { rounding: 'DOWN', step: '1' }, unitRef },
    CreateProductUnitResultSchema,
  );

/** A current SKU is the Product's existence proof: a rerun reads its Variant back instead of creating anything. */
const seedProduct = (company: Caller, tenant: Caller, spec: ProductSpec) =>
  Effect.gen(function* establishProduct() {
    const existing = yield* findSku(company, spec.sku);
    if (Option.isSome(existing)) {
      const variantRef = ref(catalogModule, 'commerce.catalog.variant', existing.value);
      const history = yield* read(
        tenant,
        CATALOG,
        'variant-history',
        VariantHistoryRequestSchema,
        { reference: { resourceRef: variantRef, revision: 1 } },
        VariantHistoryResponseSchema,
      );
      return { productRef: ref(catalogModule, 'commerce.catalog.product', history.productId), variantRef };
    }
    const {
      product: { productRef, revision },
      variantId,
    } = yield* action(
      tenant,
      CATALOG,
      'create-product',
      CreateProductPayloadSchema,
      { description: spec.description, name: spec.name, reason, variantId: id(`variant:${spec.sku}`) },
      CreateProductResultSchema,
    );
    const variantRef = ref(catalogModule, 'commerce.catalog.variant', variantId);
    const { axisRevision } = yield* action(
      tenant,
      CATALOG,
      'govern-variant-axes',
      GovernVariantAxesPayloadSchema,
      {
        axes: [],
        classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
        expectedAxisRevision: 0,
        productRef,
        reason,
      },
      GovernVariantAxesResultSchema,
    );
    const { variantRevision } = yield* action(
      tenant,
      CATALOG,
      'confirm-variant-combination',
      ConfirmVariantCombinationPayloadSchema,
      { evidenceRefs, expectedAxisRevision: axisRevision, expectedVariantRevision: 1, productRef, reason, variantRef },
      ConfirmVariantCombinationResultSchema,
    );
    if (variantRevision === undefined) {
      return yield* fail(`Catalog did not confirm the Variant of ${spec.sku}.`);
    }
    yield* action(
      tenant,
      CATALOG,
      'set-product-localized-facts',
      SetProductLocalizedFactsPayloadSchema,
      {
        evidenceRefs,
        expectedRevision: 0,
        facts: { description: spec.description, name: spec.name },
        locale: 'cs',
        productRef,
        reason,
      },
      SetProductLocalizedFactsResultSchema,
    );
    const activated = yield* action(
      tenant,
      CATALOG,
      'update-product',
      UpdateProductPayloadSchema,
      { expectedRevision: revision, productRef, reason, targetLifecycle: 'ACTIVE' },
      UpdateProductResultSchema,
    );
    yield* action(
      tenant,
      CATALOG,
      'set-product-unit-target-divisibility',
      SetProductUnitTargetDivisibilityPayloadSchema,
      {
        divisible: false,
        evidenceRefs,
        expectedSources: {
          product: { resourceRef: productRef, revision: activated.product.revision },
          variant: { resourceRef: variantRef, revision: variantRevision },
        },
        reason,
        target: { targetId: variantId, targetType: variantRef.resourceType, tenantId: TENANT_ID, unit: unitRef },
      },
      SetProductUnitTargetDivisibilityResultSchema,
    );
    yield* action(
      tenant,
      CATALOG,
      'decide-product-type-unnecessary',
      DecideProductTypeUnnecessaryPayloadSchema,
      {
        decisionState: 'CONFIRMED',
        evidenceRefs,
        expectedAxisRevision: axisRevision,
        expectedDecisionRevision: 0,
        expectedProductRevision: activated.product.revision,
        expectedValueRevisionTokens: [],
        expectedVariantRevisionTokens: [`${variantId}:${variantRevision}`],
        productRef,
        reason,
        structuredAttributesRequired: false,
        variantAxesRequired: false,
      },
      DecideProductTypeUnnecessaryResultSchema,
    );
    yield* action(
      tenant,
      CATALOG,
      'assign-sku',
      AssignSkuPayloadSchema,
      {
        code: spec.sku,
        evidenceRefs,
        expectedRevision: 0,
        reason,
        target: { kind: 'VARIANT', tenantId: TENANT_ID, variantId },
      },
      AssignSkuResultSchema,
    );
    const { localized, product } = yield* read(
      tenant,
      CATALOG,
      'product-detail',
      ProductDetailRequestSchema,
      { locale: 'cs', productRef },
      ProductDetailResponseSchema,
    );
    if (
      product.lifecycle !== 'ACTIVE' ||
      localized.kind !== 'PRESENT' ||
      !product.variants.some((variant) => variant.variantId === variantId) ||
      Option.isNone(yield* findSku(company, spec.sku))
    ) {
      return yield* fail(`Catalog readback did not match ${spec.sku}.`);
    }
    return { productRef, variantRef };
  });
type Selection = Effect.Success<ReturnType<typeof seedProduct>>;

// ------------------------------------------------------------------------------------------- Market, storefront

const seedMarket = (company: Caller, tenant: Caller) =>
  Effect.gen(function* establishMarket() {
    const apps = yield* now.pipe(
      Effect.flatMap((at) =>
        read(
          company,
          STOREFRONTS,
          'storefront-applications',
          StorefrontApplicationsRequestSchema,
          { at },
          StorefrontApplicationsResponseSchema,
        ),
      ),
    );
    const app = apps.applications.find((entry) => entry.storefrontAppId === STOREFRONT_APP_ID);
    if (app === undefined) {
      yield* action(
        tenant,
        STOREFRONTS,
        'register-storefront-application',
        RegisterStorefrontApplicationPayloadSchema,
        {
          allowedChannels: ['B2B'],
          allowedOrigins: [],
          effectiveInterval: { effectiveFrom: EFFECTIVE_FROM },
          lifecycle: 'ACTIVE',
          reason,
          storefrontAppId: STOREFRONT_APP_ID,
        },
        RegisterStorefrontApplicationResultSchema,
      );
    } else if (app.lifecycle !== 'ACTIVE' || !app.allowedChannels.includes('B2B')) {
      return yield* fail(`Storefront ${STOREFRONT_APP_ID} exists but is not an ACTIVE B2B storefront.`);
    }
    const currentCatalog = now.pipe(
      Effect.flatMap((at) =>
        read(
          company,
          MARKETS,
          'current-market-catalog',
          CurrentMarketCatalogRequestSchema,
          { at },
          CurrentMarketCatalogResponseSchema,
        ),
      ),
    );
    const before = yield* currentCatalog;
    if (!before.markets.some((entry) => entry.marketRef.resourceId === market.resourceId)) {
      const { definitionRevisionRef } = yield* action(
        company,
        MARKETS,
        'create-market',
        CreateMarketPayloadSchema,
        {
          channels: ['B2B'],
          effectivePeriod: { startsAt: EFFECTIVE_FROM },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          lifecycle: 'ACTIVE',
          marketCode: MARKET_CODE,
          marketId: market.resourceId,
          purpose: reason,
          reason,
          sellingLegalEntityRef: seller,
          supportedLocales: ['cs'],
        },
        CreateMarketResultSchema,
      );
      yield* action(
        company,
        MARKETS,
        'associate-storefront',
        AssociateStorefrontPayloadSchema,
        {
          associationId: id('market-storefront'),
          channel: 'B2B',
          effectivePeriod: { startsAt: EFFECTIVE_FROM },
          expectedMarketDefinitionRevisionRef: definitionRevisionRef,
          marketRef: market,
          provenance: { kind: 'CONFIGURATION_ACTION', reference: NAMESPACE },
          reason,
          sellingLegalEntityRef: seller,
          storefrontRef: { appId: STOREFRONT_APP_ID, tenantId: TENANT_ID },
        },
        StorefrontAssociationResultSchema,
      );
    }
    const after = yield* currentCatalog;
    if (
      !after.associations.some(
        (entry) =>
          entry.marketRef.resourceId === market.resourceId &&
          entry.storefrontRef.appId === STOREFRONT_APP_ID &&
          entry.channel === 'B2B',
      )
    ) {
      return yield* fail(`Market ${MARKET_CODE} is not associated with ${STOREFRONT_APP_ID} for B2B.`);
    }
    return { marketCode: MARKET_CODE, marketId: market.resourceId, storefrontAppId: STOREFRONT_APP_ID };
  });

// ---------------------------------------------------------------------------------------------------- Pricing

const seedCurrencies = (tenant: Caller) =>
  Effect.gen(function* establishCurrencies() {
    const current = yield* read(
      tenant,
      PRICING,
      'current-supported-currencies',
      CurrentSupportedCurrenciesRequestSchema,
      { effectiveAt: yield* now, tenantId: TENANT_ID },
      CurrentSupportedCurrenciesResponseSchema,
    );
    if ('supportedCurrencies' in current && current.supportedCurrencies.includes('CZK')) {
      return 'Pricing: CZK already supported';
    }
    yield* action(
      tenant,
      PRICING,
      'set-supported-currencies',
      SetSupportedCurrenciesPayloadSchema,
      {
        expectedState: { state: 'ABSENT' },
        intendedEffectivePeriod: { effectiveFrom: EFFECTIVE_FROM, effectiveTo: null },
        intent: 'ESTABLISH_CURRENT',
        reason,
        schemaVersion: '2',
        supportedCurrencies: ['CZK'],
      },
      SetSupportedCurrenciesResultSchema,
    );
    return 'Pricing: CZK established';
  });

const seedPrice = (company: Caller, spec: ProductSpec, catalogSelection: Selection) =>
  Effect.gen(function* establishPrice() {
    const priceRef = ref('commerce.pricing', 'commerce.pricing.price', id(`price:${spec.sku}`));
    const schedule = () =>
      read(company, PRICING, 'price-schedule', PriceScheduleRequestSchema, { priceRef }, PriceScheduleResponseSchema);
    const before = yield* schedule().pipe(Effect.option);
    if (Option.isSome(before) && before.value.outcome === 'PRICE_SCHEDULE_CURRENT') {
      return { amount: spec.netCzk, priceId: priceRef.resourceId };
    }
    const unitBasis = { quantity: '1', unitRef };
    const exactIdentityKey = {
      catalogSelection,
      commercialScope: { channelId: 'B2B', marketId: market.resourceId, sellingLegalEntityId: SELLER_ID },
      currencyCode: 'CZK',
      priceGroupSelector: { kind: 'NO_GROUP' },
      unitBasis,
    } as const;
    const authority = { sourceAuthorityRef: NAMESPACE, sourceAuthorityVersion: '1' };
    const mapping = { mappingContractRef: NAMESPACE, mappingContractVersion: '1' };
    yield* action(
      company,
      PRICING,
      'grant-external-price-source-authority',
      GrantExternalPriceSourceAuthorityPayloadSchema,
      {
        authority,
        effectivePeriod: { effectiveFrom: EFFECTIVE_FROM },
        exactIdentityKey,
        mapping,
        reason,
        verificationRef: NAMESPACE,
      },
      GrantExternalPriceSourceAuthorityResultSchema,
    );
    const monetaryAmount = { amount: spec.netCzk, currencyCode: 'CZK' };
    const defined = yield* action(
      company,
      PRICING,
      'define-price',
      DefinePricePayloadSchema,
      {
        effectiveFrom: EFFECTIVE_FROM,
        identityKey: exactIdentityKey,
        monetaryAmount,
        priceRef,
        reason,
        sourceAssertion: {
          lineage: { kind: 'INITIAL' },
          mapping,
          originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis },
          sourceAssertionId: id(`price-assertion:${spec.sku}`),
          sourceAuthority: authority,
          sourceRecord: {
            sourceChangeCorrelation: `${NAMESPACE}:${spec.sku}`,
            sourceRecordRef: spec.sku,
            sourceRecordVersion: '1',
            sourceSystem: { ownerModuleId: 'commerce.catalog', sourceSystemRef: NAMESPACE },
          },
          timing: {
            importedAt: EFFECTIVE_FROM,
            ownerBusinessEffectiveAt: EFFECTIVE_FROM,
            sourceEffectiveAt: EFFECTIVE_FROM,
          },
        },
      },
      DefinePriceResultSchema,
    );
    if (defined.outcome !== 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED') {
      return yield* fail(`Pricing refused ${spec.sku}: ${defined.outcome}.`);
    }
    const observed = yield* schedule();
    if (
      observed.outcome !== 'PRICE_SCHEDULE_CURRENT' ||
      Number(observed.schedule.current?.definition.revision.monetaryAmount.amount) !== Number(spec.netCzk)
    ) {
      return yield* fail(`The current CZK price of ${spec.sku} is not ${spec.netCzk}.`);
    }
    return { amount: spec.netCzk, priceId: priceRef.resourceId };
  });

// ---------------------------------------------------------------------------------------------- Payment terms

const findPaymentTermRef = (listed: typeof ListPaymentTermsResponseSchema.Encoded) =>
  Effect.gen(function* findTerm() {
    const entry = listed.paymentTerms.find(
      (item) => item.code === PAYMENT_TERM_CODE && item.lifecycleState === 'ACTIVE',
    );
    if (entry === undefined) {
      return yield* fail(`${PAYMENT_TERM_CODE} is listed but not ACTIVE.`);
    }
    return ref('payment.term-catalog', 'payment.term-catalog.payment-term', entry.paymentTermId);
  });

const seedPaymentTerm = (company: Caller) =>
  Effect.gen(function* establishPaymentTerm() {
    const listed = yield* read(
      company,
      PAYMENT_TERMS,
      'list-payment-terms',
      ListPaymentTermsRequestSchema,
      { limit: 100 },
      ListPaymentTermsResponseSchema,
    );
    const known = listed.paymentTerms.some((item) => item.code === PAYMENT_TERM_CODE);
    const paymentTermRef = known
      ? yield* findPaymentTermRef(listed)
      : (yield* action(
          company,
          PAYMENT_TERMS,
          'create-payment-term',
          CreatePaymentTermPayloadSchema,
          {
            activeFrom: EFFECTIVE_FROM,
            code: PAYMENT_TERM_CODE,
            description: 'Čtrnáct kalendářních dní od vystavení faktury.',
            name: 'Splatnost 14 dní',
            reason,
            semantics: {
              calculationRuleVersion: 2,
              calendarRule: 'CALENDAR_DAYS',
              days: 14,
              dueDateAnchor: 'INVOICE_ISSUE_DATE',
              kind: 'NET_DAYS',
            },
          },
          CreatePaymentTermResultSchema,
        )).paymentTermRef;
    const history = yield* read(
      company,
      PAYMENT_TERMS,
      'payment-term-history',
      PaymentTermHistoryRequestSchema,
      { paymentTermRef },
      PaymentTermHistoryResponseSchema,
    );
    const revision = history.revisions.find(
      (entry) => entry.code === PAYMENT_TERM_CODE && entry.semantics.kind === 'NET_DAYS' && entry.semantics.days === 14,
    );
    if (revision === undefined) {
      return yield* fail(`${PAYMENT_TERM_CODE} is not visible in Payment Term History.`);
    }
    return { paymentTermRef, semanticRevisionId: revision.semanticRevisionId };
  });

// ---------------------------------------------------------------------------------------------- Party Registry

const seedBuyerParty = (company: Caller) =>
  Effect.gen(function* establishParty() {
    const customers = () =>
      read(company, PARTY, 'customer-list', CustomerListRequestSchema, { limit: 500 }, CustomerListResponseSchema);
    const findBuyer = (list: typeof CustomerListResponseSchema.Encoded) =>
      list.items.find((item) => item.status === 'ACTIVE' && item.displayName === BUYER_NAME);
    const existing = findBuyer(yield* customers());
    if (existing !== undefined) {
      return { counterpartyRef: existing.counterpartyRef, partyRef: existing.partyRef };
    }
    const created = yield* action(
      company,
      PARTY,
      'create-party',
      CreatePartyPayloadSchema,
      {
        candidate: {
          businessName: BUYER_NAME,
          evidenceRefs: [],
          officialIdentifiers: [],
          partyType: 'ORGANIZATION',
          provenance: { method: 'manual', source: NAMESPACE },
          subjectEvidence: [
            {
              basis: 'DIRECT_INTERACTION',
              evidenceRef: `${NAMESPACE}:party`,
              kind: 'ACTOR_ATTESTATION',
              observedSubject: 'ORGANIZATION',
              statement: 'DEV obchodní odběratel OntOS Demo, založený seed skriptem',
              subjectKey: `${NAMESPACE}:pekarna-novak`,
            },
          ],
          validFrom: EFFECTIVE_FROM,
        },
      },
      CreatePartyResultSchema,
    );
    if (created.outcome === 'AMBIGUOUS') {
      return yield* fail(`Party Registry holds a similar Party; resolve duplicate case ${created.caseRef.resourceId}.`);
    }
    const evidence = { evidenceReference: `${NAMESPACE}:customer`, reason, source: NAMESPACE };
    yield* action(
      company,
      PARTY,
      'counterparty-customer-onboard',
      CounterpartyCustomerOnboardPayloadSchema,
      {
        counterpartyProvenance: { ...evidence, method: 'APPROVED_COMMERCIAL_RELATIONSHIP' },
        customerEvidence: { ...evidence, method: 'APPROVED_PURCHASING_RELATIONSHIP' },
        partyRef: created.partyRef,
        validFrom: EFFECTIVE_FROM,
      },
      CounterpartyCustomerOnboardResultSchema,
    );
    const onboarded = findBuyer(yield* customers());
    if (onboarded === undefined) {
      return yield* fail(`${BUYER_NAME} is not an ACTIVE customer of the OntOS Demo company after onboarding.`);
    }
    return { counterpartyRef: onboarded.counterpartyRef, partyRef: onboarded.partyRef };
  });
type Buyer = Effect.Success<ReturnType<typeof seedBuyerParty>>;

// --------------------------------------------------------------------------------------------- Customer Context

interface Principals {
  readonly buyer: { readonly principalId: string; readonly tenantId: string };
  readonly owner: { readonly principalId: string; readonly tenantId: string };
}

const BUYER_PERMISSIONS = [
  'counterparty.profile.read',
  'counterparty.purchase.prepare',
  'counterparty.purchase.submit',
  'counterparty.address_book.use',
  'counterparty.history.read_own',
] as const;
const OWNER_PERMISSIONS = [
  'counterparty.profile.read',
  'counterparty.approval.decide',
  'counterparty.purchase_limit.manage',
  'counterparty.approval_hierarchy.manage',
  'counterparty.settings.payment_terms.manage',
  'counterparty.address_book.manage',
  'counterparty.history.read_all',
] as const;

const seedCustomerContext = (
  company: Caller,
  bootstrapper: SeedClient['call'],
  buyer: Buyer,
  principals: Principals,
  paymentTerm: Effect.Success<ReturnType<typeof seedPaymentTerm>>,
) =>
  Effect.gen(function* establishCustomerContext() {
    const { counterpartyRef } = buyer;
    const profile = yield* action(
      company,
      CCC,
      'create-counterparty-purchasing-profile',
      CreateCounterpartyPurchasingProfilePayloadSchema,
      {
        effectiveAt: EFFECTIVE_FROM,
        subject: { counterpartyRef, kind: 'COUNTERPARTY', sellingLegalEntityRef: seller },
        trigger: 'AUTHORIZED_ONBOARDING',
      },
      CreateCounterpartyPurchasingProfileResultSchema,
    );
    if (profile.state !== 'ACTIVE') {
      return yield* fail(`The purchasing profile of ${BUYER_NAME} is ${profile.state}.`);
    }
    const counterpartyScope = { kind: 'counterparty' } as const;
    type Scope = typeof counterpartyScope;
    // Bootstrap and grants answer ALREADY_ACTIVE when repeated, so a rerun sends them again instead of reading the
    // grant list first (that read itself needs `counterparty.access.read`, which only a grant gives).
    const bootstrap = yield* action(
      { call: bootstrapper },
      CCC,
      'bootstrap-counterparty-access-administrator',
      BootstrapCounterpartyAccessAdministratorPayloadSchema,
      { counterpartyRef, reason, recipient: principals.owner },
      BootstrapCounterpartyAccessAdministratorResultSchema,
    );
    if (bootstrap.outcome === 'CONFLICT') {
      return yield* fail(`Customer Context refused demo-owner as access administrator of ${BUYER_NAME} (CONFLICT).`);
    }
    const wanted: readonly {
      readonly permissions: readonly CounterpartyPermissionCode[];
      readonly recipient: Principals['owner'];
      readonly scope: Scope;
    }[] = [
      {
        permissions: ['counterparty.access.read', ...OWNER_PERMISSIONS],
        recipient: principals.owner,
        scope: counterpartyScope,
      },
      { permissions: BUYER_PERMISSIONS, recipient: principals.buyer, scope: counterpartyScope },
    ];
    for (const { permissions, recipient, scope } of wanted) {
      for (const permission of permissions) {
        const granted = yield* action(
          company,
          CCC,
          'grant-counterparty-commerce-access',
          GrantCounterpartyCommerceAccessPayloadSchema,
          { counterpartyRef, permission, reason, recipient, scope },
          GrantCounterpartyCommerceAccessResultSchema,
        );
        if (granted.outcome === 'CONFLICT') {
          return yield* fail(`Customer Context refused ${permission} for ${recipient.principalId} (CONFLICT).`);
        }
      }
    }
    const grants = yield* read(
      company,
      CCC,
      'counterparty-commerce-access-list',
      CounterpartyCommerceAccessListRequestSchema,
      { counterpartyRef, scope: counterpartyScope },
      CounterpartyCommerceAccessListResponseSchema,
    );
    yield* Console.log(
      `Counterparty grants: ${grants.grants.filter((grant) => grant.state === 'ACTIVE').length} active`,
    );
    const limitPolicy = yield* read(
      company,
      CCC,
      'purchase-limit-policy-read',
      PurchaseLimitPolicyReadRequestSchema,
      { counterpartyRef, principalRef: principals.buyer },
      PurchaseLimitPolicyReadResponseSchema,
    );
    const setLimit = Effect.gen(function* setPurchaseLimit() {
      yield* action(
        company,
        CCC,
        'change-counterparty-purchase-limit',
        ChangeCounterpartyPurchaseLimitPayloadSchema,
        {
          change: {
            _tag: 'SET',
            policy: { _tag: 'MONETARY_LIMIT', limit: { amount: PURCHASE_LIMIT_CZK, currency: 'CZK' } },
          },
          counterpartyRef,
          expectedRevision: null,
          reason,
        },
        ChangeCounterpartyPurchaseLimitResultSchema,
      );
    });
    // A limit somebody already set stays as it is; only a Counterparty without one gets 10 000 CZK.
    yield* Match.value(limitPolicy).pipe(
      Match.tag('EFFECTIVE_POLICY', () => Effect.void),
      Match.tag('NO_EFFECTIVE_POLICY', () => setLimit),
      Match.tag('INCONSISTENT_POLICY', ({ reasonCode }) =>
        Effect.fail(fail(`Purchase limit of ${BUYER_NAME}: ${reasonCode}`)),
      ),
      Match.exhaustive,
    );
    const hierarchyRef = ref(
      'commerce.customer-context',
      'commerce.customer-context.approval-hierarchy',
      id('hierarchy'),
    );
    yield* action(
      company,
      CCC,
      'create-approval-hierarchy',
      CreateApprovalHierarchyPayloadSchema,
      {
        hierarchy: {
          createdAt: EFFECTIVE_FROM,
          effectiveFrom: EFFECTIVE_FROM,
          effectiveTo: null,
          hierarchyRef,
          levels: [
            {
              completionRule: 'ONE_APPROVER',
              eligiblePrincipals: [principals.owner],
              levelId: 'vedeni',
              order: 1,
              scopeConstraints: [],
            },
          ],
          ownerPrincipal: principals.owner,
          reason,
          revision: 1,
          selector: {
            counterpartyRef,
            maximumPurchaseValue: null,
            minimumPurchaseValue: { amount: '0', currency: 'CZK' },
            storefrontId: null,
          },
          selfApprovalPolicy: 'DENY',
          state: 'ACTIVE',
        },
        idempotencyKey: id('hierarchy-create'),
      },
      CreateApprovalHierarchyResultSchema,
    );
    const authorizationSubject = { counterpartyRef, kind: 'COUNTERPARTY' } as const;
    const terms = yield* read(
      company,
      CCC,
      'customer-payment-term-entitlement-read',
      CustomerPaymentTermEntitlementReadRequestSchema,
      { asOf: yield* now, authorizationSubject, includeHistorical: false, profileRef: profile.profileRef },
      CustomerPaymentTermEntitlementReadResponseSchema,
    );
    const current = yield* Match.value(terms).pipe(
      Match.tag('CUSTOMER_PAYMENT_TERMS', (found) => Effect.succeed(found)),
      Match.orElse(({ _tag }) => Effect.fail(fail(`Payment terms of ${BUYER_NAME}: ${_tag}.`))),
    );
    const entitled = current.currentEntitlements.some(
      (entry) => entry.paymentTermRef.resourceId === paymentTerm.paymentTermRef.resourceId,
    );
    if (!entitled) {
      yield* action(
        company,
        CCC,
        'change-customer-payment-terms',
        ChangeCustomerPaymentTermsPayloadSchema,
        {
          changes: [
            {
              _tag: 'GRANT_ENTITLEMENT',
              effectiveFrom: EFFECTIVE_FROM,
              entitlementRef: ref(
                'commerce.customer-context',
                'commerce.customer-context.customer-payment-term-entitlement',
                id('payment-term-entitlement'),
              ),
              paymentTermRef: paymentTerm.paymentTermRef,
              semanticRevisionId: paymentTerm.semanticRevisionId,
            },
            { _tag: 'SET_PREFERENCE', effectiveFrom: EFFECTIVE_FROM, paymentTermRef: paymentTerm.paymentTermRef },
          ],
          counterpartyRef,
          expectedRevision: current.state.revision,
          profileRef: profile.profileRef,
          reason,
        },
        ChangeCustomerPaymentTermsResultSchema,
      );
    }
    const addressProfile = { counterpartyRef, kind: 'COUNTERPARTY', profileRef: profile.profileRef } as const;
    // The request is the idempotency key, so a rerun replays this one address instead of adding another.
    yield* action(
      company,
      CCC,
      'add-saved-address',
      AddSavedAddressPayloadSchema,
      {
        label: 'Provozovna Brno',
        origin: {
          kind: 'COMMERCE_ONLY',
          postalAddress: { addressLine1: 'Pekařská 12', city: 'Brno', countryCode: 'CZ', postalCode: '602 00' },
        },
        profile: addressProfile,
        purposes: ['BILLING', 'DELIVERY'],
        reason,
      },
      AddSavedAddressResultSchema,
    );
    return {
      approvalHierarchyId: hierarchyRef.resourceId,
      paymentTermId: paymentTerm.paymentTermRef.resourceId,
      profileRef: profile.profileRef,
      purchaseLimit: `${PURCHASE_LIMIT_CZK} CZK`,
    };
  });

// ------------------------------------------------------------------------------------------------------- Run

const AccountsSchema = Schema.fromJsonString(
  Schema.Struct({
    accounts: Schema.Array(
      Schema.Struct({
        email: Schema.String,
        password: Schema.RedactedFromValue(Schema.String),
        principalId: Schema.String.pipe(Schema.brand('PrincipalId')),
      }),
    ),
  }),
);

const program = (options: { readonly accounts: Option.Option<string>; readonly out: Option.Option<string> }) =>
  Effect.gen(function* seedDevOrderBuyer() {
    const fs = yield* FileSystem.FileSystem;
    const accountsPath = Option.getOrElse(options.accounts, () =>
      path.join(os.homedir(), '.config/ontos-dev/accounts.json'),
    );
    const info = yield* fs.stat(accountsPath);
    if (info.mode % 0o100 !== 0) {
      return yield* fail(`${accountsPath} must be readable only by its owner (mode 600).`);
    }
    const { accounts } = yield* fs
      .readFileString(accountsPath)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(AccountsSchema)));
    const account = (email: string) =>
      Option.match(Option.fromUndefinedOr(accounts.find((entry) => entry.email === email)), {
        onNone: () => Effect.fail(fail(`${email} is not in ${accountsPath}.`)),
        onSome: Effect.succeed,
      });
    const owner = yield* account(OWNER_EMAIL);
    const buyerAccount = yield* account(BUYER_EMAIL);
    const principals: Principals = {
      buyer: { principalId: buyerAccount.principalId, tenantId: TENANT_ID },
      owner: { principalId: owner.principalId, tenantId: TENANT_ID },
    };
    const company = yield* Effect.acquireRelease(
      connectSeedClient(
        { legalEntityId: SELLER_ID, shellUrl: `${ORIGIN}/`, tenantId: TENANT_ID },
        OWNER_EMAIL,
        owner.password,
        actionKey,
      ),
      (session) => session.signOut.pipe(Effect.ignore),
    );
    const tenant = yield* openTenantSession(OWNER_EMAIL, owner.password);

    // Catalog answers a later identical unit create with a conflict, which is the unit being there.
    yield* seedUnit(tenant).pipe(
      Effect.catchIf(
        (error) => Schema.is(DemoSeedError)(error) && / HTTP 409 /u.test(error.reason),
        () => Effect.void,
      ),
    );
    const products = [];
    for (const spec of BUYER_PRODUCTS) {
      const selection = yield* seedProduct(company, tenant, spec);
      products.push({ ...selection, sku: spec.sku, spec });
      yield* Console.log(
        `Catalog ${spec.sku}: product ${selection.productRef.resourceId}, variant ${selection.variantRef.resourceId}`,
      );
    }
    const marketReport = yield* seedMarket(company, tenant);
    yield* Console.log(
      `Market ${marketReport.marketCode} (${marketReport.marketId}) on ${marketReport.storefrontAppId}`,
    );
    yield* Console.log(yield* seedCurrencies(tenant));
    const prices = [];
    for (const product of products) {
      const price = yield* seedPrice(company, product.spec, {
        productRef: product.productRef,
        variantRef: product.variantRef,
      });
      prices.push({ ...price, sku: product.sku });
      yield* Console.log(`Price ${product.sku}: ${price.amount} CZK net (${price.priceId})`);
    }
    const taxTenant = yield* connectHttpTenant(ORIGIN, TenantIdSchema.make(TENANT_ID), OWNER_EMAIL, owner.password);
    const taxCompany = taxTenant.companies.filter(({ legalEntityId }) => legalEntityId === SELLER_ID);
    if (taxCompany.length !== 1) {
      return yield* fail('demo-owner cannot select the OntOS Demo company for the tax baseline.');
    }
    const taxScope = { ...taxTenant, companies: taxCompany };
    const taxPlan = yield* runTaxBaseline('dry-run', taxScope, Option.none());
    yield* runTaxBaseline('apply', taxScope, Option.some(taxPlan.fingerprint), { companiesExpected: 1 });
    yield* Console.log('Tax: VAT payer regime and cz.vat.standard / cz.vat.reduced verified.');
    const paymentTerm = yield* seedPaymentTerm(company);
    yield* Console.log(`Payment term ${PAYMENT_TERM_CODE}: ${paymentTerm.paymentTermRef.resourceId}`);
    const buyer = yield* seedBuyerParty(company);
    yield* Console.log(
      `Buyer ${BUYER_NAME}: party ${buyer.partyRef.resourceId}, counterparty ${buyer.counterpartyRef.resourceId}`,
    );
    const context = yield* seedCustomerContext(company, tenant.callWithOwnApiKey, buyer, principals, paymentTerm);
    const report = {
      approver: { email: OWNER_EMAIL, principalId: principals.owner.principalId },
      buyer: { email: BUYER_EMAIL, principalId: principals.buyer.principalId },
      counterparty: { name: BUYER_NAME, ...buyer },
      customerContext: context,
      kind: 'ontos.dev.order-buyer-seed',
      market: marketReport,
      paymentTerm: { code: PAYMENT_TERM_CODE, ...paymentTerm },
      prices,
      products: products.map(({ productRef, sku, variantRef }) => ({
        productId: productRef.resourceId,
        sku,
        variantId: variantRef.resourceId,
      })),
      seller: { legalEntityId: SELLER_ID, tenantId: TENANT_ID },
      unitId: unitRef.resourceId,
    };
    const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(report);
    if (Option.isSome(options.out)) {
      yield* fs.writeFileString(options.out.value, `${json}\n`);
    }
    yield* Console.log(json);
    return report;
  }).pipe(
    Effect.tapError((problem) => Console.error('reason' in problem ? problem.reason : `Seed stopped: ${problem._tag}`)),
  );

const command = Command.make(
  'seed-dev-order-buyer',
  {
    accounts: Flag.String('accounts').pipe(Flag.optional),
    out: Flag.String('out').pipe(Flag.optional),
  },
  (options) => program(options),
);

if (import.meta.main) {
  const runtime = Layer.effectDiscard(Command.run(command, { version: '1.0.0' })).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
  );
  const result = await Effect.runPromiseExit(Effect.scoped(Layer.build(runtime)));
  process.exitCode = Exit.isFailure(result) ? 1 : 0;
}
