#!/usr/bin/env node
/**
 * The DEV proof of OntOS staff search over the records #1599 made searchable last: Brands, Assortment Rules, their
 * Revisions and Bindings, and records already on DEV such as Orders. Every check prints one table line (README.md).
 *
 *   node scripts/search-dev-proof/search-everything.mts brand
 *   node scripts/search-dev-proof/search-everything.mts assortment
 *   node scripts/search-dev-proof/search-everything.mts work
 *   node scripts/search-dev-proof/search-everything.mts staff-proof <new-private-file>
 *   node scripts/search-dev-proof/search-everything.mts commerce
 *   node scripts/search-dev-proof/search-everything.mts codes
 *   node scripts/search-dev-proof/search-everything.mts property
 *   node scripts/search-dev-proof/search-everything.mts storefront-orders
 *   node scripts/search-dev-proof/search-everything.mts existing <label> <query> <resourceId> <visible account keys>
 *   node scripts/search-dev-proof/search-everything.mts discover <query>…
 *
 * Every record a run creates is named by a letters-only run word. For each one every proof account searches the full
 * word (search page) and its prefix (suggestions): an account with the record's read finds it in both, every other
 * account gets no hit and no count. `brand` also renames the Brand and searches the new and the old word at once.
 * `assortment` creates a VISIBILITY Rule for a run Product and a SHARED B2C Binding that starts tomorrow, and proves
 * the owner's refusals: a Rule for a Product Catalog does not hold as ACTIVE, and a Closed Boundary for a Counterparty
 * the company does not have, are refused with their reason. It creates a Closed Boundary for a Current Counterparty of
 * the company and searches it by its Counterparty id. `property` creates a Property, its Unit and Asset, a lease of the Unit, a Contract and its Document
 * through Property Portfolio, Property Leasing and Legal Agreements, and searches each by its run word and by the first
 * letters of its code or id. `existing` judges one record already on DEV; `discover` lists what demo-owner finds for a query.
 * Credentials are read inside the run (`config.mts`) and never printed.
 */
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Config, Console, DateTime, Effect, Layer, Match, Option, Redacted, Ref, Schema } from 'effect';
import { Argument, Command } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { ExplainAccessResponseSchema } from '../../apps/shell-super-app/shared/access-admin-api.ts';
import {
  CurrentSessionSchema,
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import { issueApiKeyGatewayContext } from '../../packages/shared-contracts/src/gateway-context-api-key.ts';
import { CreateClosedAssortmentBoundaryPayloadSchema } from '../../verticals/assortment/shared/actions/boundary-administration.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../verticals/assortment/shared/actions/policy-administration.ts';
import { executeCreateApplicabilityBindingWithAuthorization } from '../../verticals/assortment/src/api/create-applicability-binding-action-client.ts';
import { executeCreateClosedAssortmentBoundaryWithAuthorization } from '../../verticals/assortment/src/api/create-closed-assortment-boundary-action-client.ts';
import { executeCreateRuleWithAuthorization } from '../../verticals/assortment/src/api/create-rule-action-client.ts';
import {
  CreateBrandPayloadSchema,
  RenameBrandPayloadSchema,
} from '../../verticals/catalog/shared/actions/brand-mutations.ts';
import { AssignSkuPayloadSchema } from '../../verticals/catalog/shared/actions/assign-sku.ts';
import { executeAssignSkuWithAuthorization } from '../../verticals/catalog/src/api/assign-sku-action-client.ts';
import { CreateProcessingPurposePayloadSchema } from '../../verticals/privacy/shared/actions/create-processing-purpose.ts';
import { executeCreateProcessingPurposeWithAuthorization } from '../../verticals/privacy/src/api/create-processing-purpose-action-client.ts';
import { CreatePromotionDraftPayloadSchema } from '../../verticals/promotion/shared/actions/create-promotion-draft.ts';
import { executeCreatePromotionDraftWithAuthorization } from '../../verticals/promotion/src/api/create-promotion-draft-action-client.ts';
import { executeCreateBrandWithAuthorization } from '../../verticals/catalog/src/api/create-brand-action-client.ts';
import { executeRenameBrandWithAuthorization } from '../../verticals/catalog/src/api/rename-brand-action-client.ts';
import { ApplyCommandPayloadSchema as AgreementsCommandSchema } from '../../verticals/legal-agreements/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executeAgreementsCommand } from '../../verticals/legal-agreements/src/api/apply-command-action-client.ts';
import { executeRecordsWithAuthorization as executeAgreementsRecords } from '../../verticals/legal-agreements/src/api/records-client.ts';
import { ApplyCommandPayloadSchema as LeasingCommandSchema } from '../../verticals/property-leasing/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executeLeasingCommand } from '../../verticals/property-leasing/src/api/apply-command-action-client.ts';
import { executeRecordsWithAuthorization as executeLeasingRecords } from '../../verticals/property-leasing/src/api/records-client.ts';
import { ApplyCommandPayloadSchema as PortfolioCommandSchema } from '../../verticals/property-portfolio/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executePortfolioCommand } from '../../verticals/property-portfolio/src/api/apply-command-action-client.ts';
import { executeRecordsWithAuthorization as executePortfolioRecords } from '../../verticals/property-portfolio/src/api/records-client.ts';
import { ApplyCommandPayloadSchema as CrmCommandPayloadSchema } from '../../verticals/crm/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executeCrmCommand } from '../../verticals/crm/src/api/apply-command-action-client.ts';
import { executeRecordsWithAuthorization as executeCrmRecords } from '../../verticals/crm/src/api/records-client.ts';
import { ApplyCommandPayloadSchema as ActivityCommandPayloadSchema } from '../../verticals/crm-activities/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executeActivityCommand } from '../../verticals/crm-activities/src/api/apply-command-action-client.ts';
import { executeRecordsWithAuthorization as executeActivityRecords } from '../../verticals/crm-activities/src/api/records-client.ts';
import { ApplyCommandPayloadSchema as PipelineCommandPayloadSchema } from '../../verticals/sales-pipeline/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executePipelineCommand } from '../../verticals/sales-pipeline/src/api/apply-command-action-client.ts';
import { executeRecordsWithAuthorization as executePipelineRecords } from '../../verticals/sales-pipeline/src/api/records-client.ts';
import { ApplyCommandPayloadSchema as MetricCommandPayloadSchema } from '../../verticals/sales-insights/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executeMetricCommand } from '../../verticals/sales-insights/src/api/apply-command-action-client.ts';
import { executeRecordsWithAuthorization as executeMetricRecords } from '../../verticals/sales-insights/src/api/records-client.ts';
import { loadCounterpartiesClientWithAuthorization } from '../../verticals/party-registry/src/api/counterparties-search-client.ts';
import { ApplyCommandPayloadSchema as FacilityCommandPayloadSchema } from '../../verticals/facility-operations/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executeFacilityCommand } from '../../verticals/facility-operations/src/api/apply-command-action-client.ts';
import { ApplyCommandPayloadSchema as TagCreatePayloadSchema } from '../../verticals/tagging/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executeTaggingCommand } from '../../verticals/tagging/src/api/apply-command-action-client.ts';
import { executeRecordsWithAuthorization as executeTaggingRecords } from '../../verticals/tagging/src/api/records-client.ts';
import { ApplyCommandPayloadSchema as WorkCommandPayloadSchema } from '../../verticals/work-tasks/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executeWorkCommand } from '../../verticals/work-tasks/src/api/apply-command-action-client.ts';
import { executeRecordsWithAuthorization as executeWorkRecords } from '../../verticals/work-tasks/src/api/records-client.ts';
import { ApplyCommandPayloadSchema as EmployeeCreatePayloadSchema } from '../../verticals/workforce/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executeWorkforceCommand } from '../../verticals/workforce/src/api/apply-command-action-client.ts';
import { executeRecordsWithAuthorization as executeWorkforceRecords } from '../../verticals/workforce/src/api/records-client.ts';
import { ApplyCommandPayloadSchema as FinanceCommandPayloadSchema } from '../../verticals/finance-billing/shared/actions/apply-command.ts';
import { executeApplyCommandWithAuthorization as executeFinanceCommand } from '../../verticals/finance-billing/src/api/apply-command-action-client.ts';
import { executeRecordsWithAuthorization as executeFinanceRecords } from '../../verticals/finance-billing/src/api/records-client.ts';
import {
  ApplyCommandPayloadSchema as MerchandiseCommandPayloadSchema,
  ManageCatalogPayloadSchema,
  RecordStockMovementPayloadSchema,
} from '../../verticals/merchandise/shared/actions/apply-command.ts';
import { executeRecordStockMovementWithAuthorization as executeRecordStockMovement } from '../../verticals/merchandise/src/api/record-stock-movement-action-client.ts';
import { OrderIdSchema, PartyIdSchema, ProductIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { executeManageCatalogWithAuthorization as executeManageCatalog } from '../../verticals/merchandise/src/api/manage-catalog-action-client.ts';
import { executeApplyCommandWithAuthorization as executeMerchandiseCommand } from '../../verticals/merchandise/src/api/apply-command-action-client.ts';
import { executeOrderDetailWithAuthorization } from '../../verticals/merchandise/src/api/order-detail-client.ts';
import { executeRecordsWithAuthorization as executeMerchandiseRecords } from '../../verticals/merchandise/src/api/records-client.ts';
import { CreatePartyPayloadSchema } from '../../verticals/party-registry/shared/command-api.ts';
import { createPartyWithAuthorization } from '../../verticals/party-registry/src/api/party-command-client.ts';
import type { HarnessStepError } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { runToken } from '../search-local/seed-data.mts';
import { ownerCallContext, signIn } from '../search-local/session.mts';
import type { StaffSession } from '../search-local/session.mts';
import { activateProduct } from '../search-local/storefront-setup.mts';
import { PROOF_ACCOUNT_KEYS, loadConfig, loadNamedAccounts } from './config.mts';
import type { DevProofConfig, ProofAccountKey } from './config.mts';
import { decodeAnswer, exchange, shellGet, shellPost, statusField } from './http.mts';
import type { JsonBody } from './http.mts';
import { ProofRecorder, ProofRecorderLive, check, record } from './report.mts';
import { seedRun } from './seed.mts';
import { explainedReaders, signInAccount, signInAll } from './staff.mts';
import type { StaffBrowser } from './staff.mts';
import { taskProof, witnesses as taskWitnesses, writeTaskProof } from './task-proof.mts';

const PHASE = 'staff-search';
const PHASE_STOREFRONT = 'storefront';
const CATALOG_MODULE = 'commerce.catalog';
const SEED = 'seed';
const PARTY_AUDIENCE = 'party-registry';
const PRODUCT_NOT_ACTIVE = 'deny.owner.product_not_active';
const NOT_COUNTERPARTY = 'deny.owner.boundary_counterparty_not_found';

export type Signed = Readonly<Partial<Record<ProofAccountKey, StaffBrowser>>>;
export type HitMatch = (title: string, resourceId: string) => boolean;

class ProofInputMissing extends Schema.TaggedError<ProofInputMissing>()('ProofInputMissing', {
  message: Schema.String,
}) {}

export const required = <A,>(value: Option.Option<A>, what: string) =>
  Option.match(value, {
    onNone: () => Effect.fail(new ProofInputMissing({ message: what })),
    onSome: (present) => Effect.succeed(present),
  });

const revisionOf = (staff: StaffBrowser, fallback: string) =>
  Option.getOrElse(staff.compositionRevision, () => fallback);

export const newId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

/**
 * The full search of `query` and the suggestions of what is typed: its prefix, or `typed` for a value that is only
 * ever looked up whole (an id).
 */
const ask = (staff: StaffBrowser, revision: string, query: string, match: HitMatch, typed?: string) =>
  Effect.gen(function* askOne() {
    const suggestionQuery = typed ?? query.slice(0, Math.max(3, query.length - 2));
    const full = yield* shellPost(staff.browser, '/shell/search', { compositionRevision: revision, query });
    const suggested = yield* shellPost(staff.browser, '/shell/search-suggestions', {
      compositionRevision: revision,
      purpose: 'suggestions',
      query: suggestionQuery,
    });
    const page = decodeAnswer(OntosSearchResponseSchema, full);
    const suggestions = decodeAnswer(OntosSearchSuggestionsResponseSchema, suggested);
    return {
      fullHit: Option.exists(page, ({ results }) =>
        results.some(({ ref, title }) => match(title ?? '', ref.resourceId)),
      ),
      fullStatus: full.status ?? 0,
      hits: Option.match(page, {
        onNone: () => [],
        onSome: ({ results }) =>
          results.map(({ ref, title }) => `${ref.resourceType}:${ref.resourceId}:${title ?? ''}`),
      }),
      results: Option.match(page, { onNone: () => -1, onSome: ({ results }) => results.length }),
      suggestHit: Option.exists(suggestions, (answer) =>
        answer.suggestions.some(({ ref, title }) => match(title ?? '', ref.resourceId)),
      ),
      suggestStatus: suggested.status ?? 0,
      total: Option.match(page, { onNone: () => null, onSome: ({ total }) => total ?? null }),
      typed: suggestionQuery,
    };
  });

/**
 * Every account searches the record: one holding its read finds it in both answers, every other one neither finds it
 * nor gets a count (the words are the run's own, so any count could only be this record).
 */
export const visibility = (
  signed: Signed,
  fallback: string,
  label: string,
  query: string,
  match: HitMatch,
  visibleTo: ReadonlySet<ProofAccountKey>,
  typed?: string,
  /** An exact code a record is found by only whole: the search page alone must find it. */
  exactOnly = false,
  /**
   * Other records the run word names may be visible to an account without the record's read (a CRM client's Party):
   * that account must still not find the record, and its count must be exactly the hits it is shown.
   */
  othersVisible = false,
) =>
  Effect.forEach(
    PROOF_ACCOUNT_KEYS,
    (key) =>
      Effect.gen(function* oneAccount() {
        const staff = signed[key];
        if (staff === undefined) {
          return yield* record(check(PHASE, `${key} ${label}`, 'BLOCKED', { expected: 'signed in' }));
        }
        const answer = yield* ask(staff, revisionOf(staff, fallback), query, match, typed);
        const visible = visibleTo.has(key);
        const counted = othersVisible
          ? (answer.total ?? 0) === Math.max(answer.results, 0)
          : (answer.total ?? 0) === 0 && answer.results <= 0;
        const hidden = !answer.fullHit && !answer.suggestHit && counted;
        const passes = visible ? answer.fullHit && (exactOnly || answer.suggestHit) : hidden;
        return yield* record(
          check(PHASE, `${key} ${visible ? 'finds' : 'does not find'} ${label} "${query}"`, passes ? 'PASS' : 'FAIL', {
            fields: {
              fullHit: answer.fullHit,
              fullStatus: answer.fullStatus,
              results: answer.results,
              suggestHit: answer.suggestHit,
              suggestStatus: answer.suggestStatus,
              total: answer.total,
              typed: answer.typed,
            },
          }),
        );
      }),
    { discard: true },
  );

const tenantRef = (session: StaffSession, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: session.tenantId,
});

export const accountKeys = (keys: string): ReadonlySet<ProofAccountKey> =>
  new Set(PROOF_ACCOUNT_KEYS.filter((key) => keys.split(',').includes(key)));

/** Whether the owner refused the step and named `reason` among its reason codes. */
const refusedWith = ({ outcome }: HarnessStepError, reason: string) =>
  Match.value(outcome).pipe(
    Match.tag('OwnerRefused', (refused) => refused.reason.includes(reason)),
    Match.orElse(() => false),
  );

const refusalCheck = (step: string, refused: HarnessStepError, reason: string) =>
  record(
    check(SEED, step, refusedWith(refused, reason) ? 'PASS' : 'FAIL', {
      expected: `a refusal naming ${reason}`,
      fields: {
        outcome: refused.outcome._tag,
        reason: Match.value(refused.outcome).pipe(
          Match.tag('OwnerRefused', (refusal) => refusal.reason),
          Match.orElse(() => null),
        ),
      },
    }),
  );

export interface ProofRun {
  readonly config: DevProofConfig;
  readonly fallback: string;
  readonly session: StaffSession;
  readonly signed: Signed;
  readonly word: (prefix: string) => string;
}

const brandProof = ({ fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* brand() {
    const created = word('brand');
    const renamed = word('marke');
    const brandId = yield* newId;
    const brandRef = tenantRef(session, CATALOG_MODULE, 'commerce.catalog.brand', brandId);
    const evidence = { evidenceRefs: [`search-everything:${created}`], reason: `Search DEV proof ${created}` };
    const first = yield* governedAction({
      audience: 'catalog',
      candidate: { ...evidence, brandRef, name: `Proof ${created}` },
      execute: executeCreateBrandWithAuthorization,
      idempotencyKey: `search-everything-${created}`,
      phase: SEED,
      schema: CreateBrandPayloadSchema,
      session,
      step: 'create brand',
    });
    yield* record(check(SEED, `create brand "${created}"`, 'PASS', { fields: { brandId, revision: first.revision } }));
    const visibleTo = accountKeys('owner,sales,warehouse');
    const isBrand: HitMatch = (_, id) => id === brandId;
    yield* visibility(signed, fallback, 'Brand', created, isBrand, visibleTo);
    yield* governedAction({
      audience: 'catalog',
      candidate: { ...evidence, brandRef, expectedRevision: first.revision, name: `Proof ${renamed}` },
      execute: executeRenameBrandWithAuthorization,
      idempotencyKey: `search-everything-${created}-rename`,
      phase: SEED,
      schema: RenameBrandPayloadSchema,
      session,
      step: 'rename brand',
    });
    yield* visibility(signed, fallback, 'renamed Brand (new word, at once)', renamed, isBrand, visibleTo);
    yield* visibility(signed, fallback, 'renamed Brand (old word gone)', created, isBrand, new Set());
  });

/** demo-owner's own API key for the Tenant-context Rule Action, revoked again once it is done. */
const withOwnerApiKey = <A, E, R>(
  session: StaffSession,
  name: string,
  body: (apiKey: Redacted.Redacted) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* ownerApiKey() {
    const issued = yield* session.client.identity
      .issueSelfApiKey({ headers: { 'idempotency-key': `${name}-key` }, payload: { name } })
      .pipe(Effect.orDie);
    const revoke = session.client.identity
      .setSelfApiKeyStatus({
        headers: { 'idempotency-key': `${name}-key-revoke` },
        payload: { authBindingId: issued.authBindingId, expectedStatus: 'active', newStatus: 'revoked', reason: name },
      })
      .pipe(Effect.ignore);
    return yield* body(issued.secret).pipe(Effect.ensuring(revoke));
  });

const tenantContext = (session: StaffSession, apiKey: Redacted.Redacted) =>
  Effect.gen(function* issueTenantContext() {
    const context = yield* issueApiKeyGatewayContext(
      { audience: 'assortment', compositionRevision: session.compositionRevision },
      { apiKey, baseUrl: `${session.shellOrigin}/shell-super-app-api`, requestCorrelation: yield* newId },
    ).pipe(Effect.orDie);
    return {
      baseUrl: new URL(context.apiBaseUrl, session.shellOrigin).toString(),
      compositionRevision: context.compositionRevision,
      credential: Redacted.make(`Bearer ${context.token}`),
    };
  });

const createRule = (session: StaffSession, apiKey: Redacted.Redacted, stableCode: string, productId: string) =>
  governedAction({
    audience: 'assortment',
    candidate: {
      effect: 'ALLOW',
      provenanceRef: `search-everything:${stableCode}`,
      purpose: 'VISIBILITY',
      reason: `Search DEV proof ${stableCode}`,
      selector: {
        kind: 'PRODUCT',
        productRef: tenantRef(session, CATALOG_MODULE, 'commerce.catalog.product', productId),
      },
      stableCode,
    },
    context: tenantContext(session, apiKey),
    execute: executeCreateRuleWithAuthorization,
    idempotencyKey: `search-everything-${stableCode}`,
    phase: SEED,
    schema: CreateRulePayloadSchema,
    session,
    step: `create rule ${stableCode}`,
  });

const assortmentProof = ({ config, fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* assortment() {
    const client = yield* required(config.storefrontClient, 'the DEV Storefront Client file');
    const runId = yield* newId;
    const seeded = yield* seedRun({ runId, session, token: word('zz') });
    const product = yield* required(seeded.product, 'the run Product');
    const productRef = tenantRef(session, CATALOG_MODULE, 'commerce.catalog.product', product.productId);
    const ruleWord = word('regel');
    const rule = yield* withOwnerApiKey(session, `se-${ruleWord}`, (apiKey) =>
      Effect.gen(function* rules() {
        // The run Product is not active yet: a Rule for it is refused at once, with its reason.
        const inactive = yield* Effect.flip(createRule(session, apiKey, word('ruhend'), product.productId));
        yield* refusalCheck('a Rule for a Product that is not active is refused', inactive, PRODUCT_NOT_ACTIVE);
        const revision = yield* Ref.make(product.revision);
        yield* activateProduct(
          { runId, session },
          { productId: product.productId, revision, step: 'search everything product', variantId: product.variantId },
        );
        return yield* createRule(session, apiKey, ruleWord, product.productId);
      }),
    );
    yield* record(
      check(SEED, `create rule "${ruleWord}"`, 'PASS', { fields: { stableRuleId: rule.stableRuleRef.resourceId } }),
    );
    const tomorrow = DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 1 }));
    const commercialScope = {
      channelRef: tenantRef(session, 'commerce.channel', 'commerce.channel.channel', 'B2C'),
      commerceMarketRef: tenantRef(
        session,
        'commerce.market-catalog',
        'commerce.market-catalog.market',
        client.marketId,
      ),
      sellingLegalEntityRef: tenantRef(
        session,
        'core.identity',
        'core.identity.legal-entity',
        client.sellingLegalEntityId,
      ),
      storefrontRef: tenantRef(
        session,
        'commerce.storefront-registry',
        'commerce.storefront-registry.storefront-application',
        client.storefrontApplicationId,
      ),
    };
    const provenance = { provenanceRef: `search-everything:${ruleWord}`, reason: `Search DEV proof ${ruleWord}` };
    const binding = yield* governedAction({
      audience: 'assortment',
      candidate: {
        ...provenance,
        audience: { kind: 'SHARED' },
        commercialScope,
        effectiveFrom: tomorrow,
        ruleRevisionRef: rule.initialRuleRevisionRef,
      },
      context: ownerCallContext(session, SEED, 'binding', 'assortment'),
      execute: executeCreateApplicabilityBindingWithAuthorization,
      idempotencyKey: `search-everything-${ruleWord}-binding`,
      phase: SEED,
      schema: CreateApplicabilityBindingPayloadSchema,
      session,
      step: 'create binding',
    });
    const bindingId = binding.applicabilityBindingRef.resourceId;
    yield* record(check(SEED, `create binding effective ${tomorrow}`, 'PASS', { fields: { bindingId } }));

    // A Closed Boundary for a Current Counterparty of the demo company is created: Party Registry proves the
    // Counterparty Current, Catalog the admitted Product. A Counterparty the company does not have is refused, with its
    // reason. A Boundary cannot be ended yet, so each run takes the first Counterparty and purpose still free of one.
    const partyContext = yield* ownerCallContext(session, SEED, 'counterparty', PARTY_AUDIENCE);
    const counterpartyQuery = yield* Config.String('SEARCH_EVERYTHING_COUNTERPARTY').pipe(
      Config.withDefault('adrp3p99m5'),
    );
    const counterparties = yield* loadCounterpartiesClientWithAuthorization(
      { query: counterpartyQuery },
      Redacted.value(partyContext.credential),
      yield* newId,
      { baseUrl: partyContext.baseUrl, compositionRevision: partyContext.compositionRevision },
    ).pipe(Effect.orDie);
    const boundaryScope = {
      channelRef: tenantRef(session, 'commerce.channel', 'commerce.channel.channel', 'B2B'),
      sellingLegalEntityRef: commercialScope.sellingLegalEntityRef,
    };
    const createBoundary = (
      counterpartyRef: { readonly resourceId: string },
      purpose: 'PURCHASE' | 'VISIBILITY',
      key: string,
    ) =>
      governedAction({
        audience: 'assortment',
        candidate: {
          ...provenance,
          admissionSet: { entries: [{ kind: 'PRODUCT', productRef }] },
          commercialScope: boundaryScope,
          decisionPurpose: purpose,
          effectiveFrom: tomorrow,
          subject: { counterpartyRef, kind: 'COUNTERPARTY' },
        },
        context: ownerCallContext(session, SEED, 'boundary', 'assortment'),
        execute: executeCreateClosedAssortmentBoundaryWithAuthorization,
        idempotencyKey: `search-everything-${ruleWord}-${key}`,
        phase: SEED,
        schema: CreateClosedAssortmentBoundaryPayloadSchema,
        session,
        step: 'create boundary',
      });
    const unknown = tenantRef(session, 'party.registry', 'party.registry.counterparty', yield* newId);
    const foreign = yield* Effect.flip(createBoundary(unknown, 'PURCHASE', 'boundary-unknown'));
    yield* refusalCheck(
      'a Boundary for a Counterparty the company does not have is refused',
      foreign,
      NOT_COUNTERPARTY,
    );
    const candidates = counterparties.flatMap((counterparty) =>
      (['PURCHASE', 'VISIBILITY'] as const).map((purpose) => ({ counterparty, purpose })),
    );
    const createdBoundary = yield* Effect.reduce(
      candidates,
      () => Option.none<{ readonly boundaryId: string; readonly counterpartyId: string }>(),
      (found, { counterparty, purpose }) =>
        Option.isSome(found)
          ? Effect.succeed(found)
          : createBoundary(counterparty.ref, purpose, `boundary-${counterparty.ref.resourceId}-${purpose}`).pipe(
              Effect.map((boundary) =>
                Option.some({
                  boundaryId: boundary.boundaryRef.resourceId,
                  counterpartyId: counterparty.ref.resourceId,
                }),
              ),
              Effect.orElseSucceed(() => found),
            ),
    );
    yield* record(
      Option.match(createdBoundary, {
        onNone: () =>
          check(SEED, 'create a Closed Boundary', 'FAIL', {
            expected: `a free Counterparty for "${counterpartyQuery}"`,
          }),
        onSome: (created) => check(SEED, 'create a Closed Boundary', 'PASS', { fields: { ...created } }),
      }),
    );

    const visibleKeys = yield* Config.String('SEARCH_EVERYTHING_ASSORTMENT_VISIBLE').pipe(Config.withDefault('owner'));
    const visibleTo = accountKeys(visibleKeys);
    const isRule: HitMatch = (_, id) => id === rule.stableRuleRef.resourceId;
    const isRevision: HitMatch = (title) => title === `${ruleWord} #1`;
    const isBinding: HitMatch = (_, id) => id === bindingId;
    yield* visibility(signed, fallback, 'Assortment Rule', ruleWord, isRule, visibleTo);
    yield* visibility(signed, fallback, 'Assortment Rule Revision', ruleWord, isRevision, visibleTo);
    yield* visibility(signed, fallback, 'scheduled Assortment Binding', ruleWord, isBinding, visibleTo);
    if (Option.isSome(createdBoundary)) {
      const { boundaryId, counterpartyId } = createdBoundary.value;
      const isBoundary: HitMatch = (_, id) => id === boundaryId;
      yield* visibility(signed, fallback, 'Closed Assortment Boundary', counterpartyId, isBoundary, visibleTo);
    }
  });

/** The current revision an owner's records read answers, which its next command must name. */
const currentRevision = <Failure, Requirements>(
  session: StaffSession,
  audience: string,
  read: (
    payload: Record<string, never>,
    header: string,
    requestCorrelation: string,
    options: { readonly baseUrl: string; readonly compositionRevision: string },
  ) => Effect.Effect<{ readonly revision: number }, Failure, Requirements>,
) =>
  Effect.gen(function* revision() {
    const context = yield* ownerCallContext(session, SEED, `${audience} records`, audience);
    const answer = yield* read({}, Redacted.value(context.credential), yield* newId, {
      baseUrl: context.baseUrl,
      compositionRevision: context.compositionRevision,
    }).pipe(Effect.orDie);
    return answer.revision;
  });

/** DEV grants the CRM, Activity and Opportunity list reads to demo-owner and the Obchod role (demo-sales). */
const CRM_READERS = 'owner,sales';
/** DEV grants the Sales Insights Metric list read to demo-owner and the Obchod and Finance roles. */
const METRIC_READERS = 'owner,sales,finance';

/**
 * Who must find a record of `module` whose read the Shell explains only per record id the proof cannot name up front:
 * the accounts in `SEARCH_EVERYTHING_<MODULE>`, by default the roles DEV grants that read.
 */
const visibleFor = (module: string, granted = 'owner') =>
  Config.String(`SEARCH_EVERYTHING_${module}`).pipe(Config.withDefault(granted), Effect.map(accountKeys));

const OWNER_SIGNED_IN = 'demo-owner signed in';
const METER = 'facility.operations.meter';

/** Who must find the record `resourceId`: the Shell's own access explanation of its read, never a guess from roles. */
const readersOf = (config: ProofRun['config'], signed: Signed, resourceType: string, resourceId: string) =>
  Effect.gen(function* readers() {
    const owner = yield* required(Option.fromUndefinedOr(signed.owner), OWNER_SIGNED_IN);
    return yield* explainedReaders(config, owner, { resourceId, resourceType });
  });

/** demo-owner creates a Task titled by the run word through Work Tasks' own Action and keeps its receipt. */
const createTaskReceipt = (session: StaffSession, taskWord: string) =>
  Effect.gen(function* task() {
    const work = 'work-tasks';
    const created = yield* governedAction({
      audience: work,
      candidate: {
        command: { _tag: 'CreateTask', description: `Search DEV proof ${taskWord}`, title: `Proof ${taskWord}` },
        expectedRevision: yield* currentRevision(session, work, executeWorkRecords),
      },
      execute: executeWorkCommand,
      idempotencyKey: `search-everything-${taskWord}`,
      phase: SEED,
      schema: WorkCommandPayloadSchema,
      session,
      step: 'create task',
    });
    const taskId = created.task?.ref.resourceId ?? '';
    yield* record(check(SEED, `create task "${taskWord}"`, taskId === '' ? 'FAIL' : 'PASS', { fields: { taskId } }));
    return yield* required(Option.fromUndefinedOr(created.task), 'created Task receipt');
  });

const createTask = (session: StaffSession, taskWord: string) =>
  createTaskReceipt(session, taskWord).pipe(Effect.map((task) => task.ref.resourceId));

const createTagReceipt = (session: StaffSession, tagWord: string) =>
  Effect.gen(function* createTag() {
    const tag = yield* governedAction({
      audience: 'tagging',
      candidate: {
        command: { _tag: 'CreateTag', color: 'blue', name: `Proof ${tagWord}`, subjectKinds: ['customer'] },
        expectedRevision: yield* currentRevision(session, 'tagging', executeTaggingRecords),
      },
      execute: executeTaggingCommand,
      idempotencyKey: `search-everything-${tagWord}`,
      phase: SEED,
      schema: TagCreatePayloadSchema,
      session,
      step: 'create tag',
    });
    yield* record(check(SEED, `create tag "${tagWord}"`, 'PASS', { fields: { tagId: tag.tagId } }));
    return tag;
  });

const exportTaskProof = (path: string, { config, session, signed, word }: ProofRun) =>
  Effect.gen(function* exportFixture() {
    const { legalEntityId, tenantId } = config.demoTenant;
    const query = word('ukol');
    const owner = yield* required(Option.fromUndefinedOr(signed.owner), OWNER_SIGNED_IN);
    const callers = yield* Effect.all(
      taskWitnesses.map((key) =>
        Effect.gen(function* verifyCaller() {
          const { account, browser } = yield* required(Option.fromUndefinedOr(signed[key]), `${key} signed in`);
          const current = yield* required(
            decodeAnswer(CurrentSessionSchema, yield* shellGet(browser, '/auth/session')),
            `${key} session`,
          );
          if (
            current.state !== 'authenticated' ||
            current.identity.impersonating ||
            current.identity.tenantId !== tenantId ||
            current.identity.legalEntityId !== legalEntityId ||
            current.identity.email !== account.email ||
            current.identity.principalId !== account.principalId ||
            (key === 'owner' && (session.tenantId !== tenantId || session.principalId !== account.principalId))
          ) {
            return yield* new ProofInputMissing({ message: `${key} identity and company coverage` });
          }
          return {
            email: account.email,
            key,
            legalEntityId: current.identity.legalEntityId,
            principalId: account.principalId,
          };
        }),
      ),
    );
    const task = yield* createTaskReceipt(session, query);
    const tagQuery = word('stitek');
    const tag = yield* createTagReceipt(session, tagQuery);
    const explain = (moduleKey: string, resourceType: string, recordKey: string) =>
      Effect.forEach(
        callers,
        Effect.fnUntraced(function* explainRecord({ principalId, ...caller }: (typeof callers)[number]) {
          const question = {
            capabilityKey: `${resourceType}.read`,
            mode: 'run',
            scope: { kind: 'company', legalEntityId },
            target: { moduleKey, recordKey },
          };
          const answer = yield* shellPost(
            owner.browser,
            '/shell/access/explain',
            caller.key === 'owner' ? question : { ...question, subjectPrincipalId: principalId },
          );
          const { outcome, reasonCodes } = yield* required(
            decodeAnswer(ExplainAccessResponseSchema, answer),
            `${caller.key} ${resourceType} access`,
          );
          return { ...caller, outcome, reasonCodes };
        }),
        { concurrency: 1 },
      );
    const proof = yield* required(
      taskProof(
        config.demoTenant,
        task,
        query,
        yield* explain(task.ref.moduleId, task.ref.resourceType, task.ref.resourceId),
        {
          decisions: yield* explain('demo.tagging', 'demo.tagging.tag', tag.tagId),
          query: tagQuery,
          tagId: tag.tagId,
        },
      ),
      'Task and Tag with verified owner access and a restricted denial',
    );
    yield* writeTaskProof(path, proof);
  });

/**
 * Work Tasks, Workforce, Tagging and Facility Operations: demo-owner creates one record of each unit through the owner's
 * own Action, named by run words, and every proof account searches it by its title word and its code: an account whose
 * role holds the unit's read finds it (by the word's prefix too, and by a code's prefix where the code is also text),
 * every other one finds nothing and no count.
 */
/** A hit of the record `id`. */
const byId =
  (id: string): HitMatch =>
  (_, resourceId) =>
    resourceId === id;

/** The owner credential, base URL and release of one audience for a run step. */
const ownerOptions = (session: StaffSession, step: string, audience: string) =>
  ownerCallContext(session, SEED, step, audience).pipe(
    Effect.map((context) => ({
      credential: Redacted.value(context.credential),
      options: { baseUrl: context.baseUrl, compositionRevision: context.compositionRevision },
    })),
  );

/**
 * Merchandise and Finance (#1599 demo modules): demo-owner creates, through the owners' own Actions, a customer Party,
 * a product with a run code, a staff order of that product for that customer and an incoming invoice with an
 * uploaded document. The order is found by its number, a prefix of its number and its customer's name; the product
 * by its name and a prefix of its code; the invoice by its supplier's name and a prefix of its number; the document
 * by its file name. Accounts without the module's read find nothing and count nothing.
 */
const MERCHANDISE_AUDIENCE = 'merchandise';
const PROOF_SOURCE = 'search-dev-proof';
const PROOF_CATEGORY = 'Staff search DEV proof';

const merchandiseProof = ({ fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* merchandise() {
    const orders = yield* visibleFor('MERCHANDISE');
    const ordersByCustomer = yield* visibleFor('MERCHANDISE_CUSTOMER');
    const finance = yield* visibleFor('FINANCE');

    // The customer: a Party of Party Registry, named by the run word.
    const customerWord = word('zakaznik');
    const party = yield* governedAction({
      audience: PARTY_AUDIENCE,
      candidate: {
        candidate: {
          businessName: `Proof ${customerWord} s.r.o.`,
          evidenceRefs: [],
          officialIdentifiers: [],
          partyType: 'ORGANIZATION',
          provenance: { method: 'manual', source: PROOF_SOURCE },
          subjectEvidence: [
            {
              basis: 'REVIEWED_DOCUMENT',
              evidenceRef: `${PROOF_SOURCE}/${customerWord}`,
              kind: 'ACTOR_ATTESTATION',
              observedSubject: 'ORGANIZATION',
              statement: 'Reviewed by the search DEV proof',
              subjectKey: `${PROOF_SOURCE}-${customerWord}`,
            },
          ],
          validFrom: DateTime.formatIso(yield* DateTime.now),
        },
      },
      execute: (payload, header, requestCorrelation, options) =>
        createPartyWithAuthorization(payload, header, { ...options, correlationId: requestCorrelation }),
      idempotencyKey: `search-everything-${customerWord}`,
      phase: SEED,
      schema: CreatePartyPayloadSchema,
      session,
      step: 'create customer party',
    });
    const partyId = party.outcome === 'AMBIGUOUS' ? '' : party.partyRef.resourceId;
    yield* record(
      check(SEED, `create customer "${customerWord}"`, partyId === '' ? 'FAIL' : 'PASS', { fields: { partyId } }),
    );

    const merchandiseRevision = Effect.gen(function* revision() {
      const owner = yield* ownerOptions(session, 'merchandise records', MERCHANDISE_AUDIENCE);
      const answer = yield* executeMerchandiseRecords(
        { view: { limit: 0, ordersLimit: 0 } },
        owner.credential,
        yield* newId,
        owner.options,
      ).pipe(Effect.orDie);
      return answer.revision;
    });
    // A product with a run code, found by its name and a prefix of its code.
    const productWord = word('produkt');
    const sku = `PRF-${productWord.toUpperCase()}`;
    const product = yield* governedAction({
      audience: MERCHANDISE_AUDIENCE,
      candidate: {
        command: {
          _tag: 'CreateProduct',
          active: true,
          category: PROOF_CATEGORY,
          lowStockThreshold: 0,
          name: `Proof ${productWord}`,
          priceMinor: 10_000,
          sku,
          taxClassificationCode: 'cz.vat.standard',
          unit: 'ks',
        },
        expectedRevision: yield* merchandiseRevision,
      },
      execute: executeMerchandiseCommand,
      idempotencyKey: `search-everything-${productWord}-product`,
      phase: SEED,
      schema: MerchandiseCommandPayloadSchema,
      session,
      step: 'create product',
    });
    const productId = product.entityIds[0] ?? '';
    yield* record(
      check(SEED, `create product "${productWord}"`, productId === '' ? 'FAIL' : 'PASS', { fields: { productId } }),
    );
    yield* visibility(signed, fallback, 'Product', productWord, byId(productId), orders);
    yield* visibility(signed, fallback, 'Product by code prefix', sku, byId(productId), orders, sku.slice(0, -3));

    // A staff order of that product for the customer, found by its number, a number prefix and the customer's name.
    // The order prices its line at the company's VAT rates: Merchandise takes them from Tax first.
    yield* governedAction({
      audience: MERCHANDISE_AUDIENCE,
      candidate: { command: { _tag: 'SyncTaxRates' }, expectedRevision: yield* merchandiseRevision },
      execute: executeManageCatalog,
      idempotencyKey: `search-everything-${productWord}-tax`,
      phase: SEED,
      schema: ManageCatalogPayloadSchema,
      session,
      step: 'sync tax rates',
    });
    // The order takes stock: the product is received first, as the warehouse does.
    const brandedProduct = yield* Schema.decodeEffect(ProductIdSchema)(productId).pipe(Effect.orDie);
    yield* governedAction({
      audience: MERCHANDISE_AUDIENCE,
      candidate: {
        command: { _tag: 'RecordStockMovement', delta: 5, productId: brandedProduct, reason: 'RECEIPT' },
        expectedRevision: yield* merchandiseRevision,
      },
      execute: executeRecordStockMovement,
      idempotencyKey: `search-everything-${productWord}-receipt`,
      phase: SEED,
      schema: RecordStockMovementPayloadSchema,
      session,
      step: 'receive product',
    });
    const orderId = `ord-${productWord}`;
    const order = yield* governedAction({
      audience: MERCHANDISE_AUDIENCE,
      candidate: {
        command: {
          _tag: 'CreateOrder',
          id: yield* Schema.decodeEffect(OrderIdSchema)(orderId).pipe(Effect.orDie),
          lines: [
            { productId: yield* Schema.decodeEffect(ProductIdSchema)(productId).pipe(Effect.orDie), quantity: 1 },
          ],
          partyId: yield* Schema.decodeEffect(PartyIdSchema)(partyId).pipe(Effect.orDie),
        },
        expectedRevision: yield* merchandiseRevision,
      },
      execute: executeManageCatalog,
      idempotencyKey: `search-everything-${productWord}-order`,
      phase: SEED,
      schema: ManageCatalogPayloadSchema,
      session,
      step: 'create order',
    });
    const createdOrder = order.entityIds[0] ?? orderId;
    const reader = yield* ownerOptions(session, 'order detail', MERCHANDISE_AUDIENCE);
    const detail = yield* executeOrderDetailWithAuthorization(
      { orderId: yield* Schema.decodeEffect(OrderIdSchema)(createdOrder).pipe(Effect.orDie) },
      reader.credential,
      yield* newId,
      reader.options,
    ).pipe(Effect.orDie);
    const { number } = detail.order;
    yield* record(check(SEED, `create order "${number}"`, 'PASS', { fields: { number, orderId: createdOrder } }));
    yield* visibility(signed, fallback, 'Order by number', number, byId(createdOrder), orders);
    yield* visibility(
      signed,
      fallback,
      'Order by number prefix',
      number,
      byId(createdOrder),
      orders,
      number.slice(0, -2),
    );
    yield* visibility(signed, fallback, 'Order by customer name', customerWord, byId(createdOrder), ordersByCustomer);

    // An incoming invoice with an uploaded document, found by supplier, a number prefix and the file name.
    const supplierWord = word('dodavatel');
    const documentNumber = `PF-${supplierWord.toUpperCase()}`;
    const fileWord = word('doklad');
    const financeOwner = yield* ownerOptions(session, 'finance records', 'finance-billing');
    const ledger = yield* executeFinanceRecords({}, financeOwner.credential, yield* newId, financeOwner.options).pipe(
      Effect.orDie,
    );
    const today = DateTime.formatIsoDateUtc(yield* DateTime.now);
    const invoice = yield* governedAction({
      audience: 'finance-billing',
      candidate: {
        command: {
          _tag: 'RecordIncomingInvoice',
          actorLabel: PROOF_CATEGORY,
          document: { contentBase64: 'JVBERi0xLjQK', fileName: `${fileWord}.pdf`, mimeType: 'application/pdf' },
          documentNumber,
          dueDate: today,
          issueDate: today,
          supplierName: `Proof ${supplierWord} s.r.o.`,
          totalMinor: 12_100,
        },
        expectedRevision: ledger.revision,
      },
      execute: executeFinanceCommand,
      idempotencyKey: `search-everything-${supplierWord}`,
      phase: SEED,
      schema: FinanceCommandPayloadSchema,
      session,
      step: 'record incoming invoice',
    });
    const invoiceId = invoice.invoice?.ref.resourceId ?? '';
    yield* record(
      check(SEED, `record invoice "${documentNumber}"`, invoiceId === '' ? 'FAIL' : 'PASS', { fields: { invoiceId } }),
    );
    yield* visibility(signed, fallback, 'Invoice by supplier', supplierWord, byId(invoiceId), finance);
    yield* visibility(
      signed,
      fallback,
      'Invoice by number prefix',
      documentNumber,
      byId(invoiceId),
      finance,
      documentNumber.slice(0, -3),
    );
    yield* visibility(
      signed,
      fallback,
      'Document by file name',
      fileWord,
      (title) => title.includes(fileWord),
      finance,
    );
  });

const workProof = ({ config, fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* work() {
    // A Task, found by its title and its id.
    const taskWord = word('ukol');
    const taskId = yield* createTask(session, taskWord);
    const tasks = yield* readersOf(config, signed, 'work.tasks.task', taskId);
    yield* visibility(signed, fallback, 'Task', taskWord, byId(taskId), tasks);
    yield* visibility(signed, fallback, 'Task by id', taskId, byId(taskId), tasks, taskId, true);

    // An employee, found by name and by e-mail.
    const employeeWord = word('zamestnanec');
    const employeeId = yield* newId;
    const email = `${employeeWord}@example.cz`;
    yield* governedAction({
      audience: 'workforce',
      candidate: {
        command: {
          _tag: 'CreateEmployee',
          active: true,
          department: 'Search DEV proof',
          email,
          fullName: `Proof ${employeeWord}`,
          id: employeeId,
          role: 'SUPPORT',
        },
        expectedRevision: yield* currentRevision(session, 'workforce', executeWorkforceRecords),
      },
      execute: executeWorkforceCommand,
      idempotencyKey: `search-everything-${employeeWord}`,
      phase: SEED,
      schema: EmployeeCreatePayloadSchema,
      session,
      step: 'create employee',
    });
    yield* record(check(SEED, `create employee "${employeeWord}"`, 'PASS', { fields: { employeeId } }));
    const workforce = yield* readersOf(config, signed, 'demo.workforce.employee', employeeId);
    yield* visibility(signed, fallback, 'Employee', employeeWord, byId(employeeId), workforce);
    yield* visibility(signed, fallback, 'Employee by e-mail', email, byId(employeeId), workforce, email, true);

    // A tag, found by name and by id.
    const tagWord = word('stitek');
    const tag = yield* createTagReceipt(session, tagWord);
    const tagging = yield* readersOf(config, signed, 'demo.tagging.tag', tag.tagId);
    yield* visibility(signed, fallback, 'Tag', tagWord, byId(tag.tagId), tagging);
    yield* visibility(signed, fallback, 'Tag by id', tag.tagId, byId(tag.tagId), tagging, tag.tagId, true);

    // An asset, a security device, a document and a meter, each found by its name and its number.
    const baseUpdatedAt = DateTime.formatIso(yield* DateTime.now);
    const facilityRecord = (step: string, command: (typeof FacilityCommandPayloadSchema.Encoded)['command']) =>
      governedAction({
        audience: 'facility-operations',
        candidate: { baseUpdatedAt, command, expectedRevision: 0 },
        execute: executeFacilityCommand,
        idempotencyKey: `search-everything-${step}`,
        phase: SEED,
        schema: FacilityCommandPayloadSchema,
        session,
        step,
      }).pipe(
        Effect.map(({ entityIds }) => `${config.demoTenant.legalEntityId}.${entityIds[0] ?? ''}`),
        Effect.tap((resourceId) => record(check(SEED, step, 'PASS', { fields: { resourceId } }))),
      );
    const assetWord = word('majetek');
    const inventory = `INV-${word('').toUpperCase()}-42`;
    const asset = yield* facilityRecord(`create asset ${assetWord}`, {
      _tag: 'AssetCreate',
      category: 'Search DEV proof',
      inventoryNumber: inventory,
      kind: 'equipment',
      name: `Proof ${assetWord}`,
    });
    const assets = yield* readersOf(config, signed, 'facility.operations.asset', asset);
    yield* visibility(signed, fallback, 'Asset', assetWord, byId(asset), assets);
    yield* visibility(signed, fallback, 'Asset by inventory number', inventory, byId(asset), assets);
    const deviceWord = word('kamera');
    const serial = `CAM-${word('').toUpperCase()}-7`;
    const device = yield* facilityRecord(`create device ${deviceWord}`, {
      _tag: 'SecurityDeviceCreate',
      deviceType: 'camera',
      name: `Proof ${deviceWord}`,
      serialNumber: serial,
    });
    const devices = yield* readersOf(config, signed, 'facility.operations.device', device);
    yield* visibility(signed, fallback, 'Security device', deviceWord, byId(device), devices);
    yield* visibility(signed, fallback, 'Security device by serial number', serial, byId(device), devices);
    const documentWord = word('dokument');
    const document = yield* facilityRecord(`create document ${documentWord}`, {
      _tag: 'DocumentCreate',
      category: 'other',
      title: `Proof ${documentWord}`,
    });
    const documents = yield* readersOf(config, signed, 'facility.operations.document', document);
    yield* visibility(signed, fallback, 'Document', documentWord, byId(document), documents);
    const meterSerial = `EL-${word('').toUpperCase()}-42`;
    const supplyPoint = `EAN${String(DateTime.toEpochMillis(yield* DateTime.now))}`;
    const meter = yield* facilityRecord(`create meter ${meterSerial}`, {
      _tag: 'MeterCreate',
      medium: 'ELECTRICITY',
      serialNumber: meterSerial,
      supplyPoint,
      unit: 'kWh',
    });
    const meters = yield* readersOf(config, signed, METER, meter);
    yield* visibility(signed, fallback, 'Meter', meterSerial, byId(meter), meters);
    yield* visibility(signed, fallback, 'Meter by supply point', supplyPoint, byId(meter), meters, supplyPoint, true);
  });

/**
 * Codes are found by their start as they are typed (#1599): demo-owner creates a meter whose serial is `KVX2025-<n>` and
 * a Task, and every proof account types `KVX20`, the start of the meter's supply point and the first characters of the
 * Task's id. The id is a code only, never text, so only the code prefix can find it. An account without the unit's read,
 * demo-norole and the other tenant find nothing and get no count.
 */
const codesProof = ({ config, fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* codes() {
    const millis = String(DateTime.toEpochMillis(yield* DateTime.now));
    const serial = `KVX2025-${millis.slice(-6)}`;
    const supplyPoint = `EAN${millis}`;
    const meter = yield* governedAction({
      audience: 'facility-operations',
      candidate: {
        baseUpdatedAt: DateTime.formatIso(yield* DateTime.now),
        command: { _tag: 'MeterCreate', medium: 'ELECTRICITY', serialNumber: serial, supplyPoint, unit: 'kWh' },
        expectedRevision: 0,
      },
      execute: executeFacilityCommand,
      idempotencyKey: `search-everything-${serial}`,
      phase: SEED,
      schema: FacilityCommandPayloadSchema,
      session,
      step: `create meter ${serial}`,
    }).pipe(Effect.map(({ entityIds }) => `${config.demoTenant.legalEntityId}.${entityIds[0] ?? ''}`));
    yield* record(check(SEED, `create meter ${serial}`, 'PASS', { fields: { resourceId: meter } }));
    const facility = yield* readersOf(config, signed, METER, meter);
    yield* visibility(signed, fallback, 'Meter by serial typed KVX20', serial, byId(meter), facility, 'KVX20');
    yield* visibility(
      signed,
      fallback,
      'Meter by supply point prefix',
      supplyPoint.slice(0, 11),
      byId(meter),
      facility,
      supplyPoint.slice(0, 8),
    );
    const taskWord = word('kod');
    const taskId = yield* createTask(session, taskWord);
    const tasks = yield* readersOf(config, signed, 'work.tasks.task', taskId);
    yield* visibility(
      signed,
      fallback,
      'Task by id prefix',
      taskId.slice(0, 13),
      byId(taskId),
      tasks,
      taskId.slice(0, 8),
    );

    // A CRM client found by the start of its VAT number (DIČ), a code its readers type.
    const crm = yield* visibleFor('CRM', CRM_READERS);
    const vatNo = `CZ${millis.slice(-8)}`;
    const client = yield* governedAction({
      audience: 'crm',
      candidate: {
        command: { _tag: 'CreateClient', kind: 'organization', name: `Proof ${word('klient')} s.r.o.`, vatNo },
        expectedRevision: yield* currentRevision(session, 'crm', executeCrmRecords),
      },
      execute: executeCrmCommand,
      idempotencyKey: `search-everything-${vatNo}`,
      phase: SEED,
      schema: CrmCommandPayloadSchema,
      session,
      step: `create client ${vatNo}`,
    });
    const clientId = client.entityIds[0] ?? '';
    yield* record(check(SEED, `create client ${vatNo}`, clientId === '' ? 'FAIL' : 'PASS', { fields: { clientId } }));
    const isClient: HitMatch = (_, id) => id === clientId || id.endsWith(`.${clientId}`);
    yield* visibility(
      signed,
      fallback,
      'CRM client by VAT prefix',
      vatNo.slice(0, 8),
      isClient,
      crm,
      vatNo.slice(0, 6),
    );
  });

/** The base URL and composition revision of a governed owner call. */
const callOptions = (context: { readonly baseUrl: string; readonly compositionRevision: string }) => ({
  baseUrl: context.baseUrl,
  compositionRevision: context.compositionRevision,
});

/** The first letters of a code or id as staff type them. */
const codePrefix = (code: string) => code.slice(0, 8);

const ReferenceCredentialsSchema = Schema.Array(
  Schema.Struct({ audience: Schema.String, authorization: Schema.RedactedFromValue(Schema.String) }),
);
const PROPERTY_PORTFOLIO = 'property-portfolio';

/**
 * The owners' reference credentials a command's own reference checks spend, one per call, as the Shell attaches them
 * for the browser (`x-ontos-reference-credentials`): a lease checks its Counterparty and its Unit and the Unit's
 * Property, a Contract its Counterparty.
 */
const referenceCredentials = (session: StaffSession, audiences: readonly string[]) =>
  Effect.forEach(
    audiences,
    (audience) =>
      ownerCallContext(session, SEED, `reference ${audience}`, audience).pipe(
        Effect.map(({ credential }) => ({ audience, authorization: credential })),
      ),
    { concurrency: 1 },
  ).pipe(
    Effect.flatMap((credentials) =>
      Schema.encodeEffect(Schema.fromJsonString(ReferenceCredentialsSchema))(credentials).pipe(Effect.orDie),
    ),
    Effect.map((encoded) => Redacted.make(encoded)),
  );

/** A seed step that names the owner's reason in the report before the run stops on its refusal. */
const reported = <A, R>(step: string, effect: Effect.Effect<A, HarnessStepError, R>) =>
  effect.pipe(
    Effect.tapError((refused) =>
      record(
        check(SEED, step, 'FAIL', {
          expected: 'the owner accepts the command',
          fields: {
            outcome: refused.outcome._tag,
            reason: Match.value(refused.outcome).pipe(
              Match.tag('OwnerRefused', (refusal) => refusal.reason),
              Match.orElse(() => null),
            ),
          },
        }),
      ),
    ),
  );

const propertyProof = ({ fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* property() {
    const portfolioVisible = accountKeys(
      yield* Config.String('SEARCH_EVERYTHING_PROPERTY_VISIBLE').pipe(Config.withDefault('owner,sales')),
    );
    const agreementsVisible = accountKeys(
      yield* Config.String('SEARCH_EVERYTHING_AGREEMENTS_VISIBLE').pipe(Config.withDefault('owner,finance')),
    );
    const today = DateTime.formatIsoDateUtc(yield* DateTime.now);
    const ref = (moduleId: string, resourceType: string, resourceId: string) =>
      tenantRef(session, moduleId, resourceType, resourceId);
    const portfolioCommand = (
      step: string,
      revision: number,
      command: (typeof PortfolioCommandSchema.Encoded)['command'],
    ) =>
      governedAction({
        audience: PROPERTY_PORTFOLIO,
        candidate: { command, expectedRevision: revision },
        execute: executePortfolioCommand,
        idempotencyKey: `search-everything-${word('nemo')}-${step}`,
        phase: SEED,
        schema: PortfolioCommandSchema,
        session,
        step,
      });

    // Property Portfolio: a Property, its Unit and an Asset of the Unit, each named and coded by the run word.
    const propertyWord = word('nemo');
    const unitWord = word('jedn');
    const assetWord = word('majt');
    const portfolioContext = yield* ownerCallContext(session, SEED, 'property-portfolio revision', PROPERTY_PORTFOLIO);
    const { revision: start } = yield* executePortfolioRecords(
      {},
      Redacted.value(portfolioContext.credential),
      yield* newId,
      callOptions(portfolioContext),
    ).pipe(Effect.orDie);
    const createdProperty = yield* portfolioCommand('create property', start, {
      _tag: 'CreateProperty',
      address: `Proof ${propertyWord} 1, Praha`,
      code: propertyWord.toUpperCase(),
      // A lease is admitted only for a Unit of a Property in operation.
      lifecycleState: 'ACTIVE',
      name: `Proof ${propertyWord}`,
    });
    const propertyRef = {
      moduleId: 'property.portfolio',
      resourceId: createdProperty.resourceRef.resourceId,
      resourceType: 'property.portfolio.property',
      tenantId: session.tenantId,
    } as const;
    const createdUnit = yield* portfolioCommand('create unit', createdProperty.revision, {
      _tag: 'CreateUnit',
      capacity: null,
      code: unitWord.toUpperCase(),
      name: `Proof ${unitWord}`,
      propertyRef,
    });
    const unitRef = {
      moduleId: 'property.portfolio',
      resourceId: createdUnit.resourceRef.resourceId,
      resourceType: 'property.portfolio.unit',
      tenantId: session.tenantId,
    } as const;
    const createdAsset = yield* portfolioCommand('create asset', createdUnit.revision, {
      _tag: 'CreateAsset',
      category: 'Spotřebič',
      code: assetWord.toUpperCase(),
      name: `Proof ${assetWord}`,
      propertyRef,
      unitRef,
    });
    yield* record(
      check(SEED, `create property, unit and asset "${propertyWord}"`, 'PASS', {
        fields: {
          assetId: createdAsset.resourceRef.resourceId,
          propertyId: propertyRef.resourceId,
          unitId: unitRef.resourceId,
        },
      }),
    );
    for (const [label, query, id] of [
      ['Property', propertyWord, propertyRef.resourceId],
      ['Property by code prefix', codePrefix(propertyWord.toUpperCase()), propertyRef.resourceId],
      ['Unit', unitWord, unitRef.resourceId],
      ['Unit by code prefix', codePrefix(unitWord.toUpperCase()), unitRef.resourceId],
      ['Asset', assetWord, createdAsset.resourceRef.resourceId],
      ['Asset by code prefix', codePrefix(assetWord.toUpperCase()), createdAsset.resourceRef.resourceId],
    ] as const) {
      yield* visibility(signed, fallback, label, query, (_, hit) => hit === id, portfolioVisible);
    }

    // A fixture customer of the demo company is the tenant of the lease and the Counterparty of the Contract.
    const partyContext = yield* ownerCallContext(session, SEED, 'counterparty', PARTY_AUDIENCE);
    const counterpartyQuery = yield* Config.String('SEARCH_EVERYTHING_COUNTERPARTY').pipe(
      Config.withDefault('adrp3p99m5'),
    );
    const [fixture] = yield* loadCounterpartiesClientWithAuthorization(
      { query: counterpartyQuery },
      Redacted.value(partyContext.credential),
      yield* newId,
      { baseUrl: partyContext.baseUrl, compositionRevision: partyContext.compositionRevision },
    ).pipe(Effect.orDie);
    const counterparty = yield* required(Option.fromUndefinedOr(fixture), 'a fixture Counterparty of the demo company');
    const counterpartyRef = counterparty.ref;

    // Property Leasing: a lease of the run Unit, found by the Unit's name (its related entry) and by its id.
    const occupancyId = yield* newId;
    const leasingContext = yield* ownerCallContext(session, SEED, 'property-leasing revision', 'property-leasing');
    const { revision: leasingRevision } = yield* executeLeasingRecords(
      {},
      Redacted.value(leasingContext.credential),
      yield* newId,
      callOptions(leasingContext),
    ).pipe(Effect.orDie);
    const leaseReferences = yield* referenceCredentials(session, [
      PARTY_AUDIENCE,
      PROPERTY_PORTFOLIO,
      PROPERTY_PORTFOLIO,
    ]);
    yield* reported(
      'create lease',
      governedAction({
        audience: 'property-leasing',
        candidate: {
          command: {
            _tag: 'CreateDraft',
            record: {
              contractRef: null,
              customerCounterpartyRef: counterpartyRef,
              endDate: null,
              externalBookingCorrelation: null,
              guestPartyRef: null,
              kind: 'LONG_TERM_LEASE',
              note: null,
              occupancyRef: ref('property.leasing', 'property.leasing.occupancy', occupancyId),
              peopleCount: null,
              startDate: today,
              state: 'DRAFT',
              unitRef,
            },
          },
          expectedRevision: leasingRevision,
        },
        execute: (payload, credential, correlation, options) =>
          executeLeasingCommand(payload, credential, correlation, {
            ...options,
            referenceCredentials: leaseReferences,
          }),
        idempotencyKey: `search-everything-${unitWord}-lease`,
        phase: SEED,
        schema: LeasingCommandSchema,
        session,
        step: 'create lease',
      }),
    );
    yield* record(check(SEED, `create lease of "${unitWord}"`, 'PASS', { fields: { occupancyId } }));
    yield* visibility(
      signed,
      fallback,
      'lease by its Unit name',
      unitWord,
      (_, hit) => hit === occupancyId,
      portfolioVisible,
    );
    yield* visibility(
      signed,
      fallback,
      'lease by id prefix',
      codePrefix(occupancyId),
      (_, hit) => hit === occupancyId,
      portfolioVisible,
    );

    // Legal Agreements: a Contract for the Counterparty and its Document, each titled by the run word.
    const contractWord = word('smlv');
    const documentWord = word('dokm');
    const contractId = yield* newId;
    const documentId = yield* newId;
    const contractRef = {
      moduleId: 'legal.agreements',
      resourceId: contractId,
      resourceType: 'legal.agreements.contract',
      tenantId: session.tenantId,
    } as const;
    const agreementsContext = yield* ownerCallContext(session, SEED, 'legal-agreements revision', 'legal-agreements');
    const { revision: agreementsRevision } = yield* executeAgreementsRecords(
      {},
      Redacted.value(agreementsContext.credential),
      yield* newId,
      callOptions(agreementsContext),
    ).pipe(Effect.orDie);
    const agreementsCommand = (
      step: string,
      revision: number,
      command: (typeof AgreementsCommandSchema.Encoded)['command'],
      references: Redacted.Redacted,
    ) =>
      reported(
        step,
        governedAction({
          audience: 'legal-agreements',
          candidate: { command, expectedRevision: revision },
          execute: (payload, credential, correlation, options) =>
            executeAgreementsCommand(payload, credential, correlation, {
              ...options,
              referenceCredentials: references,
            }),
          idempotencyKey: `search-everything-${contractWord}-${step}`,
          phase: SEED,
          schema: AgreementsCommandSchema,
          session,
          step,
        }),
      );
    const contract = yield* agreementsCommand(
      'create contract',
      agreementsRevision,
      {
        _tag: 'CreateContract',
        record: {
          contractRef,
          counterpartyRef,
          endDate: null,
          kind: 'OTHER',
          lifecycleState: 'DRAFT',
          note: null,
          occupancyRef: null,
          propertyRef: null,
          renewalNoticeDate: null,
          signatureState: 'NOT_SENT',
          startDate: today,
          subject: `Proof ${contractWord}`,
          supersedesContractRef: null,
          unitRef: null,
        },
      },
      yield* referenceCredentials(session, [PARTY_AUDIENCE]),
    );
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* agreementsCommand(
      'create document',
      contract.revision,
      {
        _tag: 'CreateDocument',
        record: {
          contractRef,
          createdAt: now,
          documentRef: {
            moduleId: 'legal.agreements',
            resourceId: documentId,
            resourceType: 'legal.agreements.document',
            tenantId: session.tenantId,
          },
          fileName: null,
          kind: 'Příloha',
          lifecycleState: 'DRAFT',
          signedDocumentReference: null,
          title: `Proof ${documentWord}`,
          updatedAt: now,
        },
      },
      yield* referenceCredentials(session, []),
    );
    yield* record(
      check(SEED, `create contract "${contractWord}" and document`, 'PASS', { fields: { contractId, documentId } }),
    );
    for (const [label, query, id] of [
      ['Contract', contractWord, contractId],
      ['Contract by id prefix', codePrefix(contractId), contractId],
      ['Document', documentWord, documentId],
      ['Document by id prefix', codePrefix(documentId), documentId],
    ] as const) {
      yield* visibility(signed, fallback, label, query, (_, hit) => hit === id, agreementsVisible);
    }
  });

/** One storefront whose public checkout writes a Merchandise order into its own tenant. */
interface StorefrontCheckout {
  /** The storefront's public origin. */
  readonly origin: string;
  /** Places one guest order for `customer` through the storefront's own checkout route; its order number. */
  readonly place: (
    origin: string,
    customer: { readonly email: string; readonly lastName: string },
  ) => Effect.Effect<
    Option.Option<string>,
    Config.ConfigError,
    HttpClient.HttpClient | ProofRecorder | SecureRandom.SecureRandom
  >;
  /** The storefront tenant's slug in the accounts file: its proof staff are `<slug>-reader` and `<slug>-norole`. */
  readonly slug: string;
}

const CheckoutOptionsSchema = Schema.Struct({
  paymentMethods: Schema.Array(Schema.Struct({ id: Schema.String, priceMinor: Schema.Int })),
  shippingMethods: Schema.Array(Schema.Struct({ id: Schema.String, priceMinor: Schema.Int })),
});
const StorefrontHitsSchema = Schema.Struct({
  items: Schema.Array(Schema.Struct({ hasVariants: Schema.Boolean, slug: Schema.String })),
});
const StorefrontVariantsSchema = Schema.Struct({
  product: Schema.Struct({ id: Schema.String, priceMinor: Schema.Int }),
  variants: Schema.Array(
    Schema.Struct({ id: Schema.String, priceMinor: Schema.Int, stockCount: Schema.Number, unit: Schema.String }),
  ),
});
const QuoteSchema = Schema.Struct({ canCheckout: Schema.Boolean });
const PlacedSchema = Schema.Struct({ orderNumber: Schema.String, outcome: Schema.Literals(['PLACED', 'REPLAYED']) });

/** One cart line as the AKROS storefront's browser cart holds it (`akros-storefront/src/ontos/quote.ts`). */
interface AkrosCartLine {
  readonly priceMinor: number;
  readonly productId: string;
  readonly quantity: number;
  readonly unit: string;
  readonly variantId: string;
}

/**
 * The AKROS storefront's checkout as its browser drives it: the shop search for a word, a product's variants, the
 * cart quote, the shipping options and `POST /cs/api/ontos/orders` with the checkout form (a guest order). The first
 * variant in stock that the quote lets through to checkout is ordered once.
 */
const akrosCheckout: StorefrontCheckout['place'] = (origin, customer) =>
  Effect.gen(function* akros() {
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.mapRequest(HttpClientRequest.setHeaders({ origin })));
    const api = `${origin}/cs/api/ontos`;
    const post = (path: string, body: JsonBody) =>
      exchange(client, HttpClientRequest.post(`${api}${path}`).pipe(HttpClientRequest.bodyJsonUnsafe(body)));
    const query = yield* Config.String('SEARCH_EVERYTHING_AKROS_QUERY').pipe(Config.withDefault('šroub'));
    // The shop search answers partially while its catalogue page is read; the next ask has it.
    const searched = yield* post('/search', { q: query }).pipe(
      Effect.map((answer) => decodeAnswer(StorefrontHitsSchema, answer)),
      Effect.repeat({ times: 5, until: (hits) => Option.exists(hits, ({ items }) => items.length > 0) }),
    );
    const items = Option.match(searched, { onNone: () => [], onSome: ({ items: found }) => found });
    let line: AkrosCartLine | undefined;
    for (const { slug } of items.filter(({ hasVariants }) => hasVariants).slice(0, 10)) {
      const read = decodeAnswer(
        StorefrontVariantsSchema,
        yield* exchange(client, HttpClientRequest.get(`${api}/product-variants/${slug}`)),
      );
      for (const product of Option.toArray(read)) {
        for (const variant of product.variants.filter(
          ({ priceMinor, stockCount }) => stockCount > 0 && priceMinor > 0,
        )) {
          const candidate = {
            priceMinor: variant.priceMinor,
            productId: product.product.id,
            quantity: 1,
            unit: variant.unit,
            variantId: variant.id,
          };
          const quote = decodeAnswer(
            QuoteSchema,
            yield* post('/cart', { cart: { lines: [{ ...candidate }], version: 3 } }),
          );
          if (Option.exists(quote, ({ canCheckout }) => canCheckout)) {
            line = candidate;
            break;
          }
        }
      }
      if (line !== undefined) {
        break;
      }
    }
    if (line === undefined) {
      yield* record(
        check(PHASE_STOREFRONT, `AKROS cart of "${query}" can check out`, 'FAIL', {
          expected: 'a variant in stock the quote lets through',
          fields: { products: items.length },
        }),
      );
      return Option.none<string>();
    }
    const options = decodeAnswer(
      CheckoutOptionsSchema,
      yield* exchange(client, HttpClientRequest.get(`${api}/checkout`)),
    );
    const [shipping] = Option.match(options, { onNone: () => [], onSome: ({ shippingMethods }) => shippingMethods });
    const [payment] = Option.match(options, { onNone: () => [], onSome: ({ paymentMethods }) => paymentMethods });
    const address = {
      city: 'Praha',
      country: 'CZ',
      firstName: 'Proof',
      lastName: customer.lastName,
      phone: '777123456',
      postalCode: '110 00',
      street: 'Zkušební 1',
    };
    const placed = yield* post('/orders', {
      cart: { lines: [{ ...line }], version: 3 },
      clientRequestId: `sf-${yield* newId}`,
      draft: {
        billing: address,
        company: '',
        companyId: '',
        delivery: address,
        deliveryId: shipping?.id ?? '',
        differentDeliveryAddress: false,
        email: customer.email,
        paymentMethodId: payment?.id ?? '',
        vatId: '',
      },
      // The prices a shopper is shown and accepts: the owner places the order only at these.
      terms: { paymentMinor: payment?.priceMinor ?? 0, shippingMinor: shipping?.priceMinor ?? 0 },
    });
    const order = decodeAnswer(PlacedSchema, placed);
    yield* record(
      check(
        PHASE_STOREFRONT,
        `AKROS checkout places the order of Proof ${customer.lastName}`,
        Option.isSome(order) ? 'PASS' : 'FAIL',
        {
          expected: 'an order number',
          fields: {
            orderNumber: Option.match(order, { onNone: () => null, onSome: ({ orderNumber }) => orderNumber }),
            productId: line.productId,
            variantId: line.variantId,
          },
          ...statusField(placed),
        },
      ),
    );
    return order.pipe(Option.map(({ orderNumber }) => orderNumber));
  });

const STOREFRONT_CHECKOUTS: readonly StorefrontCheckout[] = [
  { origin: 'https://ontos-akros.web-revolution.cz', place: akrosCheckout, slug: 'akros' },
];
/** Every storefront tenant with proof staff; N1 has no DEV runtime to check out in, but its staff still witness. */
const STOREFRONT_TENANTS = ['akros', 'n1'] as const;

/** One signed-in witness of a storefront order search and whether it must find the order. */
interface Witness {
  readonly label: string;
  readonly staff: StaffBrowser;
  readonly visible: boolean;
}

/** Every witness searches the order: one that must see it finds it in the answer it asks, every other one finds nothing and no count. */
const orderSearch = (
  witnesses: readonly Witness[],
  fallback: string,
  label: string,
  query: string,
  match: HitMatch,
  typed?: string,
) =>
  Effect.forEach(
    witnesses,
    ({ label: who, staff, visible }) =>
      Effect.gen(function* oneWitness() {
        const answer = yield* ask(staff, revisionOf(staff, fallback), query, match, typed);
        const hidden = !answer.fullHit && !answer.suggestHit && (answer.total ?? 0) === 0 && answer.results <= 0;
        const found = typed === undefined ? answer.fullHit : answer.suggestHit;
        const passes = visible ? found : hidden;
        return yield* record(
          check(
            PHASE,
            `${who} ${visible ? 'finds' : 'does not find'} ${label} "${typed ?? query}"`,
            passes ? 'PASS' : 'FAIL',
            {
              fields: {
                fullHit: answer.fullHit,
                results: answer.results,
                suggestHit: answer.suggestHit,
                total: answer.total,
                typed: answer.typed,
              },
            },
          ),
        );
      }),
    { discard: true },
  );

/**
 * Storefront checkout orders (#1599): each storefront's own public checkout places a guest order whose customer is
 * named by the run word, as a shopper's browser does. Its tenant's reader (Plný přístup, not the owner) finds the order
 * by its number, as the start of its number is typed and by the customer's name; its tenant's account without a role,
 * the other storefront tenant's reader and demo-owner (OntOS Demo) find nothing and get no count.
 */
const storefrontOrdersProof = Effect.gen(function* storefrontOrders() {
  const home = yield* Config.String('HOME');
  const accountsPath = `${home}/.config/ontos-dev/accounts.json`;
  const config = yield* required(
    yield* loadConfig({
      accounts: accountsPath,
      devConfig: `${home}/.config/ontos-zerops/dev-config.json`,
      outPath: `${home}/.cache/search-everything-proof.json`,
      storefrontApi: Option.none(),
      storefrontClient: `${home}/.config/ontos-dev/storefront-search-client.json`,
    }),
    'the DEV proof configuration',
  );
  const wanted = yield* Config.String('SEARCH_EVERYTHING_STOREFRONTS').pipe(Config.withDefault('akros'));
  const storefronts = STOREFRONT_CHECKOUTS.filter(({ slug }) => wanted.split(',').includes(slug));
  const domain = new URL(config.shellOrigin).hostname;
  const named = yield* required(
    yield* loadNamedAccounts(
      accountsPath,
      STOREFRONT_TENANTS.flatMap((slug) => [
        { email: `${slug}-reader@${domain}`, state: 'authenticated' as const },
        { email: `${slug}-norole@${domain}`, state: 'access_blocked' as const },
      ]),
    ),
    'the storefront tenants proof staff',
  );
  const signedIn = (account: (typeof named)[number]) =>
    signInAccount(config.shellOrigin, account).pipe(
      Effect.flatMap((staff) => required(staff, `${account.email} signed in`)),
    );
  const demoOwner = yield* signedIn(config.accounts.owner);
  const fallback = yield* required(demoOwner.compositionRevision, 'demo-owner composition');
  const staffOf = new Map<string, StaffBrowser>();
  for (const account of named) {
    staffOf.set(account.email, yield* signedIn(account));
  }
  const token = runToken(yield* newId).slice(2);
  yield* Console.log(`run ${token}`);
  for (const storefront of storefronts) {
    const lastName = `${storefront.slug}kupec${token}`;
    const number = yield* storefront.place(storefront.origin, { email: `proof-${lastName}@example.com`, lastName });
    if (Option.isNone(number)) {
      continue;
    }
    const witnesses: Witness[] = [
      ...STOREFRONT_TENANTS.flatMap((slug) => [
        {
          label: `${slug}-reader`,
          staff: staffOf.get(`${slug}-reader@${domain}`),
          visible: slug === storefront.slug,
        },
        { label: `${slug}-norole`, staff: staffOf.get(`${slug}-norole@${domain}`), visible: false },
      ]).flatMap(({ label, staff, visible }) => (staff === undefined ? [] : [{ label, staff, visible }])),
      { label: 'demo-owner', staff: demoOwner, visible: false },
    ];
    const isOrder: HitMatch = (title) => title.startsWith(`Objednávka ${number.value}`);
    const what = `${storefront.slug} order`;
    yield* orderSearch(witnesses, fallback, `${what} by number`, number.value, isOrder);
    yield* orderSearch(
      witnesses,
      fallback,
      `${what} by number prefix`,
      number.value,
      isOrder,
      number.value.slice(0, -2),
    );
    yield* orderSearch(witnesses, fallback, `${what} by customer name`, lastName, isOrder);
  }
});

/**
 * A Variant by the typed start of its SKU, a Promotion by its name and a Privacy Processing Purpose by its business
 * code, each created by demo-owner through its owner's Action in OntOS Demo's company. Who must find each is what
 * the Shell explains may read it; demo-norole and the other Tenant never find them.
 */
const commerceProof = ({ config, fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* commerce() {
    const runId = yield* newId;
    const seeded = yield* seedRun({ runId, session, token: word('zz') });
    const product = yield* required(seeded.product, 'the run Product');
    yield* activateProduct(
      { runId, session },
      {
        productId: product.productId,
        revision: yield* Ref.make(product.revision),
        step: 'search everything commerce product',
        variantId: product.variantId,
      },
    );
    const millis = String(DateTime.toEpochMillis(yield* DateTime.now)).slice(-9);
    const sku = `PRF-${millis}`;
    const evidence = { evidenceRefs: [`search-everything:${sku}`], reason: `Search DEV proof ${sku}` };
    yield* governedAction({
      audience: 'catalog',
      candidate: {
        ...evidence,
        code: sku,
        expectedRevision: 0,
        target: { kind: 'VARIANT' as const, tenantId: session.tenantId, variantId: product.variantId },
      },
      execute: executeAssignSkuWithAuthorization,
      idempotencyKey: `search-everything-${sku}`,
      phase: SEED,
      schema: AssignSkuPayloadSchema,
      session,
      step: 'assign sku',
    });
    yield* record(check(SEED, `assign SKU "${sku}"`, 'PASS', { fields: { variantId: product.variantId } }));
    // Typed as staff type it: lower case, up to and past the dash.
    const skuStart = sku.toLowerCase().slice(0, 8);
    const catalog = yield* readersOf(config, signed, 'commerce.catalog.variant', product.variantId);
    yield* visibility(signed, fallback, 'Variant by SKU prefix', skuStart, byId(product.variantId), catalog, skuStart);

    const purposeWord = word('ucel');
    const created = yield* governedAction({
      audience: 'privacy',
      candidate: {
        businessCode: purposeWord.toUpperCase(),
        effectiveFrom: DateTime.formatIso(yield* DateTime.now),
        governanceOwnerId: session.principalId,
        meaning: `Search DEV proof ${purposeWord}`,
      },
      execute: executeCreateProcessingPurposeWithAuthorization,
      idempotencyKey: `search-everything-${purposeWord}`,
      phase: SEED,
      schema: CreateProcessingPurposePayloadSchema,
      session,
      step: 'create processing purpose',
    });
    const purposeId = created.purposeRef.resourceId;
    yield* record(check(SEED, `create processing purpose "${purposeWord}"`, 'PASS', { fields: { purposeId } }));
    const privacy = yield* readersOf(config, signed, 'privacy.core.processing-purpose', purposeId);
    yield* visibility(signed, fallback, 'Processing Purpose', purposeWord, byId(purposeId), privacy);

    const promotionWord = word('akce');
    const promotionId = yield* newId;
    yield* governedAction({
      audience: 'promotion',
      candidate: {
        meaning: {
          activation: 'AUTOMATIC',
          benefit: { kind: 'PERCENTAGE', percentage: '5' },
          displayName: `Proof ${promotionWord}`,
          effectivePeriod: { from: DateTime.formatIso(yield* DateTime.now) },
          eligibility: {
            commercialScopes: [
              { channelId: 'B2C', marketId: 'cz', sellingLegalEntityId: config.demoTenant.legalEntityId },
            ],
          },
          family: 'AUTOMATIC_CART',
          target: 'MERCHANDISE_CART',
        },
        promotionId,
        reason: `Search DEV proof ${promotionWord}`,
      },
      execute: executeCreatePromotionDraftWithAuthorization,
      idempotencyKey: `search-everything-${promotionWord}`,
      phase: SEED,
      schema: CreatePromotionDraftPayloadSchema,
      session,
      step: 'create promotion draft',
    });
    yield* record(check(SEED, `create promotion "${promotionWord}"`, 'PASS', { fields: { promotionId } }));
    const promotion = yield* readersOf(config, signed, 'commerce.promotion.promotion', promotionId);
    yield* visibility(signed, fallback, 'Promotion', promotionWord, byId(promotionId), promotion);
  });

export const proofRun = Effect.gen(function* prepare() {
  const home = yield* Config.String('HOME');
  const config = yield* required(
    yield* loadConfig({
      accounts: `${home}/.config/ontos-dev/accounts.json`,
      devConfig: `${home}/.config/ontos-zerops/dev-config.json`,
      outPath: `${home}/.cache/search-everything-proof.json`,
      storefrontApi: Option.none(),
      storefrontClient: `${home}/.config/ontos-dev/storefront-search-client.json`,
    }),
    'the DEV proof configuration',
  );
  const signed = yield* signInAll(config);
  const fallback = yield* required(
    Option.flatMap(Option.fromUndefinedOr(signed.owner), ({ compositionRevision }) => compositionRevision),
    OWNER_SIGNED_IN,
  );
  const session = yield* signIn(SEED, config.shellOrigin, {
    email: config.accounts.owner.email,
    legalEntityId: config.demoTenant.legalEntityId,
    password: config.accounts.owner.password,
  });
  yield* Effect.addFinalizer(() => session.client.authentication.signOut({}).pipe(Effect.ignore));
  const token = runToken(yield* newId).slice(2);
  yield* Console.log(`run ${token}`);
  const run: ProofRun = { config, fallback, session, signed, word: (prefix) => `${prefix}${token}` };
  return run;
});

const discover = (query: string) =>
  Effect.gen(function* discoverOne() {
    const { fallback, signed } = yield* proofRun;
    const owner = yield* required(Option.fromUndefinedOr(signed.owner), OWNER_SIGNED_IN);
    const { hits, total } = yield* ask(owner, revisionOf(owner, fallback), query, () => true);
    return yield* Console.log(`${query}: total ${String(total)} ${hits.slice(0, 12).join(' | ')}`);
  });

/** The Party the run's Opportunity and Activity name: a DEV Party staff may see (`SEARCH_EVERYTHING_CRM_PARTY`). */
const crmParty = Config.String('SEARCH_EVERYTHING_CRM_PARTY').pipe(
  Config.withDefault('bcb452a3-8c28-4d14-9143-b343de4cc495'),
);

/**
 * demo-owner creates a CRM client with an IČO and a contact person, an Opportunity and an Activity through the
 * modules' own Actions. Each is found at once by its run word, the client also by the start of its IČO as it is
 * typed, by the accounts whose roles hold its staff LIST read (`SEARCH_EVERYTHING_CRM`, default demo-owner and
 * demo-sales); every other account finds nothing and gets no count.
 */
const crmProof = ({ fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* crm() {
    const visible = yield* visibleFor('CRM', CRM_READERS);
    const party = yield* crmParty;
    const clientWord = word('klient');
    const contactWord = word('osoba');
    const regNo = `7${(yield* newId).replaceAll(/\D/gu, '').slice(0, 7).padEnd(7, '0')}`;
    const client = yield* governedAction({
      audience: 'crm',
      candidate: {
        command: {
          _tag: 'CreateClient',
          contacts: [{ name: `Proof ${contactWord}`, role: 'Nákupčí' }],
          kind: 'organization',
          name: `Proof ${clientWord} s.r.o.`,
          regNo,
        },
        expectedRevision: yield* currentRevision(session, 'crm', executeCrmRecords),
      },
      execute: executeCrmCommand,
      idempotencyKey: `search-everything-${clientWord}`,
      phase: SEED,
      schema: CrmCommandPayloadSchema,
      session,
      step: 'create CRM client',
    });
    const clientId = client.entityIds.find((id) => id.endsWith('-client')) ?? client.entityIds[0] ?? '';
    yield* record(check(SEED, `create CRM client "${clientWord}" IČO ${regNo}`, 'PASS', { fields: { clientId } }));
    // CRM names the client's Party in Party Registry: an account that may see Parties sees that one, never the client.
    yield* visibility(signed, fallback, 'CRM client', clientWord, byId(clientId), visible, undefined, false, true);
    yield* visibility(signed, fallback, 'CRM client by IČO prefix', regNo, byId(clientId), visible, regNo.slice(0, 5));
    const isContact: HitMatch = (title) => title === `Proof ${contactWord}`;
    yield* visibility(signed, fallback, 'CRM contact', contactWord, isContact, visible);

    const opportunityWord = word('prilezitost');
    const opportunity = yield* governedAction({
      audience: 'sales-pipeline',
      candidate: {
        command: {
          _tag: 'CreateOpportunity',
          expectedCloseDate: '2027-03-31',
          lines: [],
          note: `Search DEV proof ${opportunityWord}`,
          partyId: party,
          title: `Proof ${opportunityWord}`,
        },
        expectedRevision: yield* currentRevision(session, 'sales-pipeline', executePipelineRecords),
      },
      execute: executePipelineCommand,
      idempotencyKey: `search-everything-${opportunityWord}`,
      phase: SEED,
      schema: PipelineCommandPayloadSchema,
      session,
      step: 'create Opportunity',
    });
    const opportunityId = opportunity.opportunities[0]?.id ?? '';
    yield* record(check(SEED, `create Opportunity "${opportunityWord}"`, 'PASS', { fields: { opportunityId } }));
    yield* visibility(signed, fallback, 'Opportunity', opportunityWord, byId(opportunityId), visible);

    const activityWord = word('aktivita');
    const { tenantId } = session;
    yield* governedAction({
      audience: 'crm-activities',
      candidate: {
        command: {
          _tag: 'RecordActivity',
          kind: 'CALL',
          occurredAt: DateTime.formatIso(yield* DateTime.now),
          ownerPrincipalRef: { principalId: session.principalId, tenantId },
          partyRef: { moduleId: 'party.registry', resourceId: party, resourceType: 'party.registry.party', tenantId },
          summary: `Proof ${activityWord}`,
        },
        expectedRevision: yield* currentRevision(session, 'crm-activities', executeActivityRecords),
      },
      execute: executeActivityCommand,
      idempotencyKey: `search-everything-${activityWord}`,
      phase: SEED,
      referenceAudiences: ['party-registry'],
      schema: ActivityCommandPayloadSchema,
      session,
      step: 'record Activity',
    }).pipe(
      // An Activity the owner refuses is a failed step with its reason, and the run goes on to its summary.
      Effect.matchEffect({
        onFailure: ({ outcome }) =>
          record(
            check(SEED, `record Activity "${activityWord}"`, 'FAIL', {
              fields: {
                outcome: outcome._tag,
                reason: Match.value(outcome).pipe(
                  Match.tag('OwnerRefused', (refusal) => refusal.reason),
                  Match.orElse(() => null),
                ),
              },
            }),
          ),
        onSuccess: ({ activity }) =>
          record(
            check(SEED, `record Activity "${activityWord}"`, 'PASS', {
              fields: { activityId: activity.ref.resourceId },
            }),
          ).pipe(
            Effect.andThen(
              visibility(signed, fallback, 'Activity', activityWord, byId(activity.ref.resourceId), visible),
            ),
          ),
      }),
    );

    // A Sales Insights Metric, found by its title word by the roles DEV grants the Metric list read.
    const metricWord = word('metrika');
    const { metric } = yield* governedAction({
      audience: 'sales-insights',
      candidate: {
        command: { _tag: 'CreateMetric', description: `Search DEV proof ${metricWord}`, title: `Proof ${metricWord}` },
        expectedRevision: yield* currentRevision(session, 'sales-insights', executeMetricRecords),
      },
      execute: executeMetricCommand,
      idempotencyKey: `search-everything-${metricWord}`,
      phase: SEED,
      schema: MetricCommandPayloadSchema,
      session,
      step: 'create Metric',
    });
    yield* record(
      check(SEED, `create Metric "${metricWord}"`, 'PASS', { fields: { metricId: metric.ref.resourceId } }),
    );
    const metricReaders = yield* visibleFor('SALES_INSIGHTS', METRIC_READERS);
    yield* visibility(signed, fallback, 'Metric', metricWord, byId(metric.ref.resourceId), metricReaders);
  });

const cli = Command.make('search-everything').pipe(
  Command.withSubcommands([
    Command.make('brand', {}, () => proofRun.pipe(Effect.flatMap(brandProof))),
    Command.make('assortment', {}, () => proofRun.pipe(Effect.flatMap(assortmentProof))),
    Command.make('staff-proof', { path: Argument.String('path') }, ({ path }) =>
      proofRun.pipe(Effect.flatMap((run) => exportTaskProof(path, run))),
    ),
    Command.make('work', {}, () => proofRun.pipe(Effect.flatMap(workProof))),
    Command.make('merchandise', {}, () => proofRun.pipe(Effect.flatMap(merchandiseProof))),
    Command.make('commerce', {}, () => proofRun.pipe(Effect.flatMap(commerceProof))),
    Command.make('codes', {}, () => proofRun.pipe(Effect.flatMap(codesProof))),
    Command.make('property', {}, () => proofRun.pipe(Effect.flatMap(propertyProof))),
    Command.make('crm', {}, () => proofRun.pipe(Effect.flatMap(crmProof))),
    Command.make('storefront-orders', {}, () => storefrontOrdersProof),
    Command.make(
      'existing',
      {
        label: Argument.String('label'),
        query: Argument.String('query'),
        resourceId: Argument.String('resourceId'),
        visible: Argument.String('visible'),
      },
      ({ label, query, resourceId, visible }) =>
        proofRun.pipe(
          Effect.flatMap(({ fallback, signed }) =>
            visibility(signed, fallback, label, query, (_, id) => id === resourceId, accountKeys(visible)),
          ),
        ),
    ),
    Command.make('discover', { query: Argument.String('query') }, ({ query }) => discover(query)),
  ]),
);

const summary = Effect.gen(function* summarize() {
  const recorder = yield* ProofRecorder;
  const checks = yield* recorder.checks;
  const failed = checks.filter(({ verdict }) => verdict !== 'PASS').length;
  yield* Console.log(`SUMMARY ${String(checks.length - failed)}/${String(checks.length)} PASS`);
  return failed;
});

/** What every proof program runs with; each script provides it once, at its own entry. */
export const proofServices = Layer.mergeAll(
  NodeServices.layer,
  ProofRecorderLive,
  SecureRandom.layerWebCrypto,
  FetchHttpClient.layer,
  // A redirect is reported with its status, never followed: it could carry a session or a secret off the origin.
  Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'manual' }),
);

/** Runs one proof program, prints the summary and fails unless every check passed. */
export const settleProof = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.scoped(program).pipe(
    Effect.andThen(summary),
    Effect.flatMap((failed) =>
      failed === 0
        ? Effect.void
        : Effect.fail(new ProofInputMissing({ message: `${String(failed)} check(s) did not pass` })),
    ),
  );

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  NodeRuntime.runMain(settleProof(Command.run(cli, { version: '1.0.0' })).pipe(Effect.provide(proofServices)));
}
