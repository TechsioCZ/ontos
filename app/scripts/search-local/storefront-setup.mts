import { Clock, DateTime, Duration, Effect, Option, Redacted, Ref, Schedule, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import { ChangeSystemWorkloadEnrollmentPayloadSchema } from '../../apps/shell-super-app/shared/browser-api.ts';
import { issueApiKeyGatewayContext } from '../../packages/shared-contracts/src/gateway-context-api-key.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../verticals/assortment/shared/actions/policy-administration.ts';
import { executeCreateApplicabilityBindingWithAuthorization } from '../../verticals/assortment/src/api/create-applicability-binding-action-client.ts';
import { executeCreateRuleWithAuthorization } from '../../verticals/assortment/src/api/create-rule-action-client.ts';
import { ConfirmVariantCombinationPayloadSchema } from '../../verticals/catalog/shared/actions/confirm-variant-combination.ts';
import { GovernDiscoveryAuthorityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { GovernVariantAxesPayloadSchema } from '../../verticals/catalog/shared/actions/govern-variant-axes.ts';
import { UpdateProductPayloadSchema } from '../../verticals/catalog/shared/actions/update-product.ts';
import { executeConfirmVariantCombinationWithAuthorization } from '../../verticals/catalog/src/api/confirm-variant-combination-action-client.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { executeGovernVariantAxesWithAuthorization } from '../../verticals/catalog/src/api/govern-variant-axes-action-client.ts';
import { executeUpdateProductWithAuthorization } from '../../verticals/catalog/src/api/update-product-action-client.ts';
import type { CreateMarketResultSchema } from '../../verticals/commerce-market-catalog/shared/action-contracts.ts';
import { AssociateStorefrontPayloadSchema } from '../../verticals/commerce-market-catalog/shared/action-contracts.ts';
import { executeAssociateStorefrontWithAuthorization } from '../../verticals/commerce-market-catalog/src/api/associate-storefront-action-client.ts';
import { ActivateStorefrontSearchConfigurationPayloadSchema } from '../../verticals/commerce-search/shared/actions/activate-storefront-search-configuration.ts';
import { RequestSearchProjectionWorkPayloadSchema } from '../../verticals/commerce-search/shared/actions/request-search-projection-work.ts';
import { SaveSearchConfigurationDraftPayloadSchema } from '../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import { ValidateSearchConfigurationPayloadSchema } from '../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import { executeActivateStorefrontSearchConfigurationWithAuthorization } from '../../verticals/commerce-search/src/api/activate-storefront-search-configuration-action-client.ts';
import { RebuildProductTitleProjectionPayloadSchema } from '../../verticals/commerce-search/shared/actions/rebuild-product-title-projection.ts';
import { executeRebuildProductTitleProjectionWithAuthorization } from '../../verticals/commerce-search/src/api/rebuild-product-title-projection-action-client.ts';
import { executeRequestSearchProjectionWorkWithAuthorization } from '../../verticals/commerce-search/src/api/request-search-projection-work-action-client.ts';
import { executeSearchConfigurationRevisionsWithAuthorization } from '../../verticals/commerce-search/src/api/search-configuration-revisions-client.ts';
import { executeSaveSearchConfigurationDraftWithAuthorization } from '../../verticals/commerce-search/src/api/save-search-configuration-draft-action-client.ts';
import { executeValidateSearchConfigurationWithAuthorization } from '../../verticals/commerce-search/src/api/validate-search-configuration-action-client.ts';
import { RegisterStorefrontApplicationPayloadSchema } from '../../verticals/storefront-registry/shared/actions/register-storefront-application.ts';
import { RegisterStorefrontClientBindingPayloadSchema } from '../../verticals/storefront-registry/shared/actions/storefront-client-binding.ts';
import { executeRegisterStorefrontApplicationWithAuthorization } from '../../verticals/storefront-registry/src/api/register-storefront-application-action-client.ts';
import { executeRegisterStorefrontClientBindingWithAuthorization } from '../../verticals/storefront-registry/src/api/register-storefront-client-binding-action-client.ts';
import { missingCapability } from './capabilities.mts';
import { governedAction } from './owner-call.mts';
import {
  blocked,
  capabilityMissing,
  describeFailure,
  FailedOutcomeSchema,
  ownerRefused,
  passed,
  stepFailed,
} from './outcomes.mts';
import type { HarnessStepError } from './outcomes.mts';
import { record, runStep } from './recorder.mts';
import type { Recorder } from './recorder.mts';
import { decodePayload, ownerCallContext } from './session.mts';
import type { OwnerCallContext, StaffSession } from './session.mts';

/*
 * Puts the run's seeded Products on a storefront of the run's market, through the owners' governed Actions as the
 * Local Tenant's owner: Storefront Registry registers the run's storefront application, Market Catalog associates it
 * with the market, Catalog makes each Product ACTIVE (its initial Variant confirmed) and grants the worst-case
 * Variant's codes for guest lookup, and Assortment publishes each Product with one VISIBILITY rule and one shared
 * Binding over the storefront's commercial scope. The Commerce Search projection of that storefront is then enrolled:
 * the Tenant's system Principal of Search's projection worker through the Shell, the projection request through
 * Search's own Action.
 */

const PHASE = 'storefront';
const CATALOG = 'catalog';
const ASSORTMENT = 'assortment';
const REGISTRY = 'storefront-registry';
const SEARCH = 'commerce-search';
const CHANNEL = 'B2C';
const APPLICATION_STEP = 'storefront application';
const BINDING_STEP = 'storefront client binding';
const ENROLLMENT_STEP = 'search projection enrollment';
const TITLE_REBUILD_STEP = 'product title projection rebuild';
const WORKLOAD_STEP = 'search projection workload';
const TENANT_KEY_STEP = 'owner api key for the tenant context';
const SHELL = 'shell-super-app';
const CONFIGURATION_STEP = 'storefront search configuration';
const isFailed = Schema.is(FailedOutcomeSchema);
/** Validation problems that clear on their own: the storefront's first slice and its profile lanes are still building. */
const BUILDING_PROBLEMS: ReadonlySet<string> = new Set(['NO_ACTIVE_SLICE', 'PROFILE_GENERATION_REQUIRED']);
const ASSOCIATION_STEP = 'storefront market association';

export type StorefrontMarket = Pick<typeof CreateMarketResultSchema.Type, 'definitionRevisionRef' | 'marketRef'>;

/** One seeded Product as Catalog created it: its revision and the initial Variant the storefront offers. */
export interface StorefrontProductSeed {
  readonly productId: string;
  /** The Product's current revision: activation advances it, and a later retire expects the advanced one. */
  readonly revision: Ref.Ref<number>;
  readonly step: string;
  readonly variantId: string;
}

export interface StorefrontSetupInput {
  /** The Storefront Client Principal to bind to the run's application (its token reaches the storefront search). */
  readonly clientPrincipalId: Option.Option<string>;
  /** How many times validation is repeated, a second apart, while the storefront has no ACTIVE slice yet. */
  readonly configurationAttempts: number;
  /** The storefront language the projection is built for and searched in. */
  readonly languageTag: string;
  readonly legalEntityId: string;
  readonly market: Option.Option<StorefrontMarket>;
  readonly products: readonly StorefrontProductSeed[];
  /** The API key of the integration Principal bound to `commerce.search.discovery-projection`, when one exists. */
  readonly projectionApiKey: Option.Option<Redacted.Redacted>;
  readonly runId: string;
  readonly session: StaffSession;
  readonly worstCase: Option.Option<StorefrontProductSeed>;
}

export interface StorefrontSetup {
  readonly languageTag: string;
  readonly marketId: string;
  readonly productIds: readonly string[];
  readonly storefrontAppId: string;
}

/** The storefront, market and language search is enabled for. */
export type StorefrontSearchTarget = Pick<StorefrontSetup, 'languageTag' | 'marketId' | 'storefrontAppId'>;

/** What a storefront step needs of the run: its id (idempotency keys and reasons) and the owner's session. */
export type StorefrontRun = Pick<StorefrontSetupInput, 'runId' | 'session'>;

const idempotencyKey = (input: StorefrontRun, step: string) =>
  `search-local:${input.runId}:storefront:${step}`.slice(0, 200);
const reason = (input: StorefrontRun) => `Local search harness run ${input.runId}`;
const nowIso = Clock.currentTimeMillis.pipe(Effect.map((millis) => DateTime.formatIso(DateTime.makeUnsafe(millis))));
const newId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

const tenantRef = (input: StorefrontRun, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: input.session.tenantId,
});
const productRef = (input: StorefrontRun, productId: string) =>
  tenantRef(input, 'commerce.catalog', 'commerce.catalog.product', productId);
const variantRef = (input: StorefrontRun, variantId: string) =>
  tenantRef(input, 'commerce.catalog', 'commerce.catalog.variant', variantId);
const sellingLegalEntityRef = (input: StorefrontSetupInput) =>
  tenantRef(input, 'core.identity', 'core.identity.legal-entity', input.legalEntityId);

/** The run's storefront application. Its id is a canonical UUID, the one spelling Assortment and Search compare. */
/** The storefront's external app id and the id Storefront Registry gave its application. */
interface RegisteredStorefront {
  readonly storefrontAppId: string;
  readonly storefrontApplicationId: string;
}

const registerApplication = (input: StorefrontSetupInput, storefrontAppId: string) =>
  Effect.gen(function* register() {
    const registered = yield* governedAction({
      audience: REGISTRY,
      candidate: {
        allowedChannels: [CHANNEL],
        allowedOrigins: [],
        effectiveInterval: { effectiveFrom: yield* nowIso },
        lifecycle: 'ACTIVE',
        reason: reason(input),
        storefrontAppId,
      },
      execute: executeRegisterStorefrontApplicationWithAuthorization,
      idempotencyKey: idempotencyKey(input, APPLICATION_STEP),
      phase: PHASE,
      schema: RegisterStorefrontApplicationPayloadSchema,
      session: input.session,
      step: APPLICATION_STEP,
    });
    return {
      storefrontAppId,
      storefrontApplicationId: registered.storefrontApplicationRef.resourceId,
    } satisfies RegisteredStorefront;
  });

const associateWithMarket = (input: StorefrontSetupInput, market: StorefrontMarket, storefrontAppId: string) =>
  Effect.gen(function* associate() {
    const step = ASSOCIATION_STEP;
    yield* governedAction({
      audience: 'commerce-market-catalog',
      candidate: {
        associationId: yield* newId,
        channel: CHANNEL,
        effectivePeriod: { startsAt: yield* nowIso },
        expectedMarketDefinitionRevisionRef: market.definitionRevisionRef,
        marketRef: market.marketRef,
        provenance: { kind: 'CONFIGURATION_ACTION', reference: `search-local:${input.runId}` },
        reason: reason(input),
        sellingLegalEntityRef: sellingLegalEntityRef(input),
        storefrontRef: { appId: storefrontAppId, tenantId: input.session.tenantId },
      },
      execute: executeAssociateStorefrontWithAuthorization,
      idempotencyKey: idempotencyKey(input, step),
      phase: PHASE,
      schema: AssociateStorefrontPayloadSchema,
      session: input.session,
      step,
    });
  });

/** The Storefront Client the run searches with is bound to the run's application and seller. */
const bindClient = (input: StorefrontSetupInput, storefrontAppId: string, clientPrincipalId: string) =>
  governedAction({
    audience: REGISTRY,
    candidate: {
      clientPrincipalId,
      reason: reason(input),
      sellingLegalEntityIds: [input.legalEntityId],
      storefrontAppId,
    },
    execute: executeRegisterStorefrontClientBindingWithAuthorization,
    idempotencyKey: idempotencyKey(input, BINDING_STEP),
    phase: PHASE,
    schema: RegisterStorefrontClientBindingPayloadSchema,
    session: input.session,
    step: BINDING_STEP,
  });

/**
 * Catalog: no variant axes, the initial Variant confirmed, the Product ACTIVE. The seed activates the worst-case
 * Product itself, because Catalog assigns codes only to a Variant of an ACTIVE Product.
 */
export const activateProduct = (input: StorefrontRun, product: StorefrontProductSeed) =>
  Effect.gen(function* activate() {
    const evidenceRefs = [`search-local:${input.runId}`];
    const ref = productRef(input, product.productId);
    const axes = yield* governedAction({
      audience: CATALOG,
      candidate: {
        axes: [],
        classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason: reason(input) },
        expectedAxisRevision: 0,
        productRef: ref,
        reason: reason(input),
      },
      execute: executeGovernVariantAxesWithAuthorization,
      idempotencyKey: idempotencyKey(input, `${product.step} axes`),
      phase: PHASE,
      schema: GovernVariantAxesPayloadSchema,
      session: input.session,
      step: `${product.step} axes`,
    });
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        evidenceRefs,
        expectedAxisRevision: axes.axisRevision,
        expectedVariantRevision: 1,
        productRef: ref,
        reason: reason(input),
        variantRef: variantRef(input, product.variantId),
      },
      execute: executeConfirmVariantCombinationWithAuthorization,
      idempotencyKey: idempotencyKey(input, `${product.step} variant`),
      phase: PHASE,
      schema: ConfirmVariantCombinationPayloadSchema,
      session: input.session,
      step: `${product.step} variant`,
    });
    const activated = yield* governedAction({
      audience: CATALOG,
      candidate: {
        expectedRevision: yield* Ref.get(product.revision),
        productRef: ref,
        reason: reason(input),
        targetLifecycle: 'ACTIVE',
      },
      execute: executeUpdateProductWithAuthorization,
      idempotencyKey: idempotencyKey(input, `${product.step} activate`),
      phase: PHASE,
      schema: UpdateProductPayloadSchema,
      session: input.session,
      step: `${product.step} activate`,
    });
    yield* Ref.set(product.revision, activated.product.revision);
  });

/** Catalog: the worst-case Variant's SKU and GTIN become guest lookup keys and its identity displayable. */
const grantCodeLookup = (input: StorefrontSetupInput, product: StorefrontProductSeed) =>
  Effect.gen(function* grant() {
    const effectiveFrom = yield* nowIso;
    const target = variantRef(input, product.variantId);
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        changes: [
          { field: 'SKU', use: 'LOOKUP' },
          { field: 'GTIN', use: 'LOOKUP' },
          { field: 'VARIANT_IDENTITY', use: 'DISPLAY' },
        ].map(({ field, use }) => ({
          decision: {
            effectiveFrom,
            revision: 1,
            state: 'GRANTED',
            target: {
              field,
              memberVariantId: product.variantId,
              resourceId: target.resourceId,
              resourceType: target.resourceType,
              scope: 'B2C_GUEST_DISCOVERY',
              tenantId: input.session.tenantId,
            },
            use,
          },
          evidenceRefs: [`search-local:${input.runId}`],
          expectedRevision: 0,
          kind: 'FIELD_GRANT',
        })),
        reason: reason(input),
      },
      execute: executeGovernDiscoveryAuthorityWithAuthorization,
      idempotencyKey: idempotencyKey(input, `${product.step} code lookup`),
      phase: PHASE,
      schema: GovernDiscoveryAuthorityPayloadSchema,
      session: input.session,
      step: `${product.step} code lookup`,
    });
  });

/**
 * The owner's own API key for calls in the Tenant context. A Stable Rule is a Tenant record: Assortment runs its
 * Actions on the Tenant (`legalEntityScope: 'forbidden'`), and its database login takes the scope from the gateway
 * assertion. A session assertion always carries the company the person selected, so its scope would never match;
 * an API-key assertion requested without a company is the Tenant-context assertion such an Action needs.
 */
const issueOwnerApiKey = (input: StorefrontSetupInput) =>
  Effect.gen(function* issueKey() {
    const step = TENANT_KEY_STEP;
    const issued = yield* input.session.client.identity
      .issueSelfApiKey({
        headers: { 'idempotency-key': idempotencyKey(input, step) },
        payload: { name: `search-local-${input.runId.replaceAll('-', '').slice(0, 18)}` },
      })
      .pipe(Effect.mapError((error) => ownerRefused(PHASE, step, SHELL, describeFailure(error))));
    return issued.secret;
  });

/** A fresh Tenant-context assertion of the owner's API key for one owner audience. */
const tenantContext = (
  input: StorefrontSetupInput,
  apiKey: Redacted.Redacted,
  audience: string,
  step: string,
): Effect.Effect<OwnerCallContext, HarnessStepError, HttpClient.HttpClient | SecureRandom.SecureRandom> =>
  Effect.gen(function* issueTenantContext() {
    const context = yield* issueApiKeyGatewayContext(
      { audience, compositionRevision: input.session.compositionRevision },
      {
        apiKey,
        baseUrl: `${input.session.shellOrigin}/shell-super-app-api`,
        requestCorrelation: yield* newId,
      },
    ).pipe(Effect.mapError((error) => ownerRefused(PHASE, step, SHELL, describeFailure(error))));
    return {
      baseUrl: new URL(context.apiBaseUrl, input.session.shellOrigin).toString(),
      compositionRevision: context.compositionRevision,
      credential: Redacted.make(`Bearer ${context.token}`),
    };
  });

/** Assortment: one VISIBILITY ALLOW rule for the Product and one shared Binding over the storefront's scope. */
const publishProduct = (
  input: StorefrontSetupInput,
  ownerApiKey: Redacted.Redacted,
  product: StorefrontProductSeed,
  market: StorefrontMarket,
  storefront: RegisteredStorefront,
) =>
  Effect.gen(function* publish() {
    const rule = yield* governedAction({
      audience: ASSORTMENT,
      candidate: {
        effect: 'ALLOW',
        provenanceRef: `search-local:${input.runId}`,
        purpose: 'VISIBILITY',
        reason: reason(input),
        selector: { kind: 'PRODUCT', productRef: productRef(input, product.productId) },
        stableCode: `search-local-${product.productId}`,
      },
      context: tenantContext(input, ownerApiKey, ASSORTMENT, `${product.step} rule`),
      execute: executeCreateRuleWithAuthorization,
      idempotencyKey: idempotencyKey(input, `${product.step} rule`),
      phase: PHASE,
      schema: CreateRulePayloadSchema,
      session: input.session,
      step: `${product.step} rule`,
    });
    yield* governedAction({
      audience: ASSORTMENT,
      candidate: {
        audience: { kind: 'SHARED' },
        commercialScope: {
          channelRef: tenantRef(input, 'commerce.channel', 'commerce.channel.channel', CHANNEL),
          commerceMarketRef: market.marketRef,
          sellingLegalEntityRef: sellingLegalEntityRef(input),
          storefrontRef: tenantRef(
            input,
            'commerce.storefront-registry',
            'commerce.storefront-registry.storefront-application',
            storefront.storefrontApplicationId,
          ),
        },
        effectiveFrom: yield* nowIso,
        provenanceRef: `search-local:${input.runId}`,
        reason: reason(input),
        ruleRevisionRef: rule.initialRuleRevisionRef,
      },
      execute: executeCreateApplicabilityBindingWithAuthorization,
      idempotencyKey: idempotencyKey(input, `${product.step} binding`),
      phase: PHASE,
      schema: CreateApplicabilityBindingPayloadSchema,
      session: input.session,
      step: `${product.step} binding`,
    });
  });

/**
 * Search's own Action enrolls the storefront's projection. Its caller is an integration Principal bound to the
 * `commerce.search.discovery-projection` workload, authenticated by its managed API key.
 */
const requestProjection = (input: StorefrontSetupInput, apiKey: Redacted.Redacted, setup: StorefrontSearchTarget) =>
  Effect.gen(function* request() {
    const step = ENROLLMENT_STEP;
    const correlation = yield* newId;
    const context = yield* issueApiKeyGatewayContext(
      {
        audience: SEARCH,
        compositionRevision: input.session.compositionRevision,
        legalEntityId: input.legalEntityId,
      },
      { apiKey, baseUrl: `${input.session.shellOrigin}/shell-super-app-api`, requestCorrelation: correlation },
    ).pipe(Effect.mapError((error) => ownerRefused(PHASE, step, SHELL, describeFailure(error))));
    const payload = yield* decodePayload(PHASE, step, SEARCH, RequestSearchProjectionWorkPayloadSchema, {
      kind: 'ENROLL',
      languageTag: setup.languageTag,
      marketId: setup.marketId,
      storefrontAppId: setup.storefrontAppId,
    });
    return yield* executeRequestSearchProjectionWorkWithAuthorization(payload, `Bearer ${context.token}`, correlation, {
      baseUrl: new URL(context.apiBaseUrl, input.session.shellOrigin).toString(),
      compositionRevision: context.compositionRevision,
      idempotencyKey: idempotencyKey(input, step),
    }).pipe(Effect.mapError((error) => ownerRefused(PHASE, step, SEARCH, describeFailure(error))));
  });

/**
 * The Tenant's product title projection in the storefront language, which full search and suggestions match titles
 * against: the same integration Principal requests its rebuild in the Tenant context (a rerun builds it again).
 */
const requestTitleRebuild = (input: StorefrontSetupInput, apiKey: Redacted.Redacted, setup: StorefrontSearchTarget) =>
  Effect.gen(function* request() {
    const step = TITLE_REBUILD_STEP;
    const correlation = yield* newId;
    const context = yield* issueApiKeyGatewayContext(
      { audience: SEARCH, compositionRevision: input.session.compositionRevision },
      { apiKey, baseUrl: `${input.session.shellOrigin}/shell-super-app-api`, requestCorrelation: correlation },
    ).pipe(Effect.mapError((error) => ownerRefused(PHASE, step, SHELL, describeFailure(error))));
    const payload = yield* decodePayload(PHASE, step, SEARCH, RebuildProductTitleProjectionPayloadSchema, {
      languageTag: setup.languageTag,
    });
    return yield* executeRebuildProductTitleProjectionWithAuthorization(
      payload,
      `Bearer ${context.token}`,
      correlation,
      {
        baseUrl: new URL(context.apiBaseUrl, input.session.shellOrigin).toString(),
        compositionRevision: context.compositionRevision,
        idempotencyKey: idempotencyKey(input, step),
      },
    ).pipe(Effect.mapError((error) => ownerRefused(PHASE, step, SEARCH, describeFailure(error))));
  });

/** The Shell enrolls the Tenant's system Principal that runs Search's projection work (a rerun is ALREADY_ENROLLED). */
const enrollProjectionWorkload = (input: StorefrontSetupInput) =>
  Effect.gen(function* enroll() {
    const payload = yield* decodePayload(PHASE, WORKLOAD_STEP, SHELL, ChangeSystemWorkloadEnrollmentPayloadSchema, {
      _tag: 'ENROLL',
      moduleKey: 'commerce.search',
      reason: reason(input),
      workloadKey: 'commerce.search.run-search-projection-work',
    });
    const answer = yield* input.session.client.identity
      .changeSystemWorkloadEnrollment({ headers: { 'idempotency-key': yield* newId }, payload })
      .pipe(Effect.mapError((error) => ownerRefused(PHASE, WORKLOAD_STEP, SHELL, describeFailure(error))));
    return answer._tag;
  });

/**
 * The Tenant's configuration head as its history shows it: the draft version (every storefront's draft edit advances
 * the one Tenant draft) and the active generation (every activation in the Tenant advances it), which a validation and
 * an activation must name. The history is newest first and paged, and every validation attempt adds an item, so the
 * whole history is read: a later page can hold the last revision or activation.
 */
interface ConfigurationHead {
  readonly draftVersion: number;
  readonly generation: number;
}

const configurationHead = (input: StorefrontSetupInput) => {
  const step = `${CONFIGURATION_STEP} head`;
  const fold = (
    seen: ConfigurationHead,
    cursor?: string,
  ): Effect.Effect<ConfigurationHead, HarnessStepError, HttpClient.HttpClient | SecureRandom.SecureRandom> =>
    Effect.gen(function* readPage() {
      const owner = yield* ownerCallContext(input.session, PHASE, step, SEARCH);
      const page = yield* executeSearchConfigurationRevisionsWithAuthorization(
        cursor === undefined ? { limit: 100 } : { cursor, limit: 100 },
        Redacted.value(owner.credential),
        yield* newId,
        { baseUrl: owner.baseUrl, compositionRevision: owner.compositionRevision },
      ).pipe(Effect.mapError((error) => ownerRefused(PHASE, step, SEARCH, describeFailure(error))));
      const head = {
        draftVersion: Math.max(
          seen.draftVersion,
          ...page.items.map((item) => (item.kind === 'REVISION' ? item.revision.revisionNumber : 0)),
        ),
        generation: Math.max(
          seen.generation,
          ...page.items.map((item) => (item.kind === 'ACTIVATION' ? item.activation.generation : 0)),
        ),
      };
      return page.next === undefined ? head : yield* fold(head, page.next);
    });
  return fold({ draftVersion: 0, generation: 0 });
};

/**
 * The storefront's own search configuration, saved, validated and activated through Search's Actions. It turns off
 * what no installed owner can answer here: the Category and Content groups of Full Search and suggestions (no
 * `catalog.category-public` or `content.publication` reader) and price-matched selections (no `pricing.listing-price`).
 * Validation needs an ACTIVE slice of the storefront and the profile lanes it requests, so it is repeated while they
 * are still building.
 */
const configureStorefrontSearch = (input: StorefrontSetupInput, storefrontAppId: string, attempts: number) =>
  Effect.gen(function* configure() {
    const target = { kind: 'STOREFRONT', storefrontAppId };
    const head = yield* configurationHead(input);
    const saved = yield* governedAction({
      audience: SEARCH,
      candidate: {
        expectedDraftVersion: head.draftVersion,
        options: [
          {
            kind: 'STOREFRONT',
            options: {
              autocompleteLimits: { categories: 0, content: 0 },
              fullSearch: { categories: false, content: false },
              priceAvailabilityPolicy: 'PRODUCT_LEVEL',
            },
            storefrontAppId,
          },
        ],
        target,
      },
      execute: executeSaveSearchConfigurationDraftWithAuthorization,
      idempotencyKey: idempotencyKey(input, `${CONFIGURATION_STEP} draft`),
      phase: PHASE,
      schema: SaveSearchConfigurationDraftPayloadSchema,
      session: input.session,
      step: `${CONFIGURATION_STEP} draft`,
    });
    const attempt = yield* Ref.make(0);
    const validation = yield* Ref.getAndUpdate(attempt, (count) => count + 1).pipe(
      Effect.flatMap((count) =>
        governedAction({
          audience: SEARCH,
          candidate: { expectedGeneration: head.generation, revisionId: saved.revisionId, target },
          execute: executeValidateSearchConfigurationWithAuthorization,
          idempotencyKey: idempotencyKey(input, `${CONFIGURATION_STEP} validate ${String(count)}`),
          phase: PHASE,
          schema: ValidateSearchConfigurationPayloadSchema,
          session: input.session,
          step: `${CONFIGURATION_STEP} validate`,
        }),
      ),
      Effect.flatMap((verdict) =>
        verdict.outcome === 'READY'
          ? Effect.succeed(verdict)
          : Effect.fail(stepFailed(PHASE, CONFIGURATION_STEP, 'READY', verdict.problems.join(', '))),
      ),
      Effect.retry({
        schedule: Schedule.spaced(Duration.seconds(1)),
        times: attempts,
        while: ({ outcome }) =>
          isFailed(outcome) && outcome.observed.split(', ').every((problem) => BUILDING_PROBLEMS.has(problem)),
      }),
    );
    return yield* governedAction({
      audience: SEARCH,
      candidate: {
        expectedGeneration: head.generation,
        operation: { kind: 'ACTIVATE', revisionId: saved.revisionId, validationId: validation.validationId },
        storefrontAppId,
      },
      execute: executeActivateStorefrontSearchConfigurationWithAuthorization,
      idempotencyKey: idempotencyKey(input, `${CONFIGURATION_STEP} activate`),
      phase: PHASE,
      schema: ActivateStorefrontSearchConfigurationPayloadSchema,
      session: input.session,
      step: `${CONFIGURATION_STEP} activate`,
    });
  });

/** Each seeded Product made ACTIVE and published on the storefront; the ids of those that made it. */
const publishProducts = (
  input: StorefrontSetupInput,
  ownerApiKey: Redacted.Redacted,
  market: StorefrontMarket,
  storefront: RegisteredStorefront,
) =>
  Effect.gen(function* products() {
    const published: string[] = [];
    const candidates = [
      ...input.products.map((product) => ({ isWorstCase: false, product })),
      ...Option.toArray(input.worstCase).map((product) => ({ isWorstCase: true, product })),
    ];
    for (const { isWorstCase, product } of candidates) {
      const done = yield* runStep(
        Effect.gen(function* onStorefront() {
          yield* isWorstCase ? grantCodeLookup(input, product) : activateProduct(input, product);
          yield* publishProduct(input, ownerApiKey, product, market, storefront);
          return product.productId;
        }),
        (productId) => passed(PHASE, `${product.step} on the storefront`, productId),
      );
      published.push(...Option.toArray(done));
    }
    return published;
  });

/**
 * Search on a registered storefront: the Tenant's projection workload, the projection enrollment its integration
 * Principal requests and the storefront's activated search configuration. A rerun keeps what is already there.
 */
export const enableStorefrontSearch = (input: StorefrontSetupInput, target: StorefrontSearchTarget) =>
  Effect.gen(function* storefrontSearch() {
    yield* runStep(enrollProjectionWorkload(input), (state) => passed(PHASE, WORKLOAD_STEP, state));
    yield* Option.match(input.projectionApiKey, {
      onNone: () => {
        const { capability, owner } = missingCapability('searchProjectionRequester');
        return record(capabilityMissing(PHASE, ENROLLMENT_STEP, owner, capability).outcome);
      },
      onSome: (key) =>
        Effect.andThen(
          runStep(requestProjection(input, key, target), ({ requestId }) => passed(PHASE, ENROLLMENT_STEP, requestId)),
          runStep(requestTitleRebuild(input, key, target), ({ requestId }) =>
            passed(PHASE, TITLE_REBUILD_STEP, requestId),
          ),
        ),
    });
    yield* runStep(configureStorefrontSearch(input, target.storefrontAppId, input.configurationAttempts), (activated) =>
      passed(PHASE, CONFIGURATION_STEP, `generation ${String(activated.generation)}`),
    );
  });

export const setUpStorefront = (
  input: StorefrontSetupInput,
): Effect.Effect<Option.Option<StorefrontSetup>, never, HttpClient.HttpClient | Recorder | SecureRandom.SecureRandom> =>
  Effect.gen(function* storefrontSetup() {
    if (Option.isNone(input.market)) {
      yield* record(blocked(PHASE, APPLICATION_STEP, 'market').outcome);
      return Option.none();
    }
    const market = input.market.value;
    const registered = yield* runStep(
      newId.pipe(Effect.flatMap((storefrontAppId) => registerApplication(input, storefrontAppId))),
      (storefront) => passed(PHASE, APPLICATION_STEP, storefront.storefrontAppId),
    );
    if (Option.isNone(registered)) {
      return Option.none();
    }
    const { storefrontAppId } = registered.value;
    const associated = yield* runStep(associateWithMarket(input, market, storefrontAppId), () =>
      passed(PHASE, ASSOCIATION_STEP, market.marketRef.resourceId),
    );
    if (Option.isNone(associated)) {
      return Option.none();
    }
    yield* Option.match(input.clientPrincipalId, {
      onNone: () =>
        record(
          blocked(PHASE, BINDING_STEP, 'a Storefront Client Principal (--storefront-client-principal-id)').outcome,
        ),
      onSome: (clientPrincipalId) =>
        runStep(bindClient(input, storefrontAppId, clientPrincipalId), (bound) =>
          passed(PHASE, BINDING_STEP, bound.clientPrincipalId),
        ),
    });
    const ownerApiKey = yield* runStep(issueOwnerApiKey(input), () => passed(PHASE, TENANT_KEY_STEP, 'issued'));
    const productIds = Option.isSome(ownerApiKey)
      ? yield* publishProducts(input, ownerApiKey.value, market, registered.value)
      : [];
    const setup = {
      languageTag: input.languageTag,
      marketId: market.marketRef.resourceId,
      productIds,
      storefrontAppId,
    } satisfies StorefrontSetup;
    yield* enableStorefrontSearch(input, setup);
    return Option.some(setup);
  });
