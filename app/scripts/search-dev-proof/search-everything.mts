#!/usr/bin/env node
/**
 * The DEV proof of OntOS staff search over the records #1599 made searchable last: Brands, Assortment Rules, their
 * Revisions and Bindings, and records already on DEV such as Orders. Every check prints one table line (README.md).
 *
 *   node scripts/search-dev-proof/search-everything.mts brand
 *   node scripts/search-dev-proof/search-everything.mts assortment
 *   node scripts/search-dev-proof/search-everything.mts work
 *   node scripts/search-dev-proof/search-everything.mts commerce
 *   node scripts/search-dev-proof/search-everything.mts codes
 *   node scripts/search-dev-proof/search-everything.mts property
 *   node scripts/search-dev-proof/search-everything.mts existing <label> <query> <resourceId> <visible account keys>
 *   node scripts/search-dev-proof/search-everything.mts discover <query>…
 *
 * Every record a run creates is named by a letters-only run word. For each one every proof account searches the full
 * word (search page) and its prefix (suggestions): an account with the record's read finds it in both, every other
 * account gets no hit and no count. `brand` also renames the Brand and searches the new and the old word at once.
 * `assortment` creates a VISIBILITY Rule for a run Product and a SHARED B2C Binding that starts tomorrow, and proves
 * the owner's refusals: a Rule for a Product Catalog does not hold as ACTIVE, and a Closed Boundary, are refused with
 * their reason. `property` creates a Property, its Unit and Asset, a lease of the Unit, a Contract and its Document
 * through Property Portfolio, Property Leasing and Legal Agreements, and searches each by its run word and by the first
 * letters of its code or id. `existing` judges one record already on DEV; `discover` lists what demo-owner finds for a query.
 * Credentials are read inside the run (`config.mts`) and never printed.
 */
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Config, Console, DateTime, Effect, Layer, Match, Option, Redacted, Ref, Schema } from 'effect';
import { Argument, Command } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import {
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
import type { HarnessStepError } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { runToken } from '../search-local/seed-data.mts';
import { ownerCallContext, signIn } from '../search-local/session.mts';
import type { StaffSession } from '../search-local/session.mts';
import { activateProduct } from '../search-local/storefront-setup.mts';
import { PROOF_ACCOUNT_KEYS, loadConfig } from './config.mts';
import type { DevProofConfig, ProofAccountKey } from './config.mts';
import { decodeAnswer, shellPost } from './http.mts';
import { ProofRecorder, ProofRecorderLive, check, record } from './report.mts';
import { seedRun } from './seed.mts';
import { signInAll } from './staff.mts';
import type { StaffBrowser } from './staff.mts';

const PHASE = 'staff-search';
const CATALOG_MODULE = 'commerce.catalog';
const SEED = 'seed';
const PRODUCT_NOT_ACTIVE = 'deny.owner.product_not_active';
const BOUNDARY_UNPROVABLE = 'deny.owner.boundary_subject_currentness_unpublished';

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
        const hidden = !answer.fullHit && !answer.suggestHit && (answer.total ?? 0) === 0 && answer.results <= 0;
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

    // A Closed Boundary for a fixture customer of the demo company is refused at once, with its reason.
    const partyContext = yield* ownerCallContext(session, SEED, 'counterparty', 'party-registry');
    const counterpartyQuery = yield* Config.String('SEARCH_EVERYTHING_COUNTERPARTY').pipe(
      Config.withDefault('adrp3p99m5'),
    );
    const counterparties = yield* loadCounterpartiesClientWithAuthorization(
      { query: counterpartyQuery },
      Redacted.value(partyContext.credential),
      yield* newId,
      { baseUrl: partyContext.baseUrl, compositionRevision: partyContext.compositionRevision },
    ).pipe(Effect.orDie);
    const [counterparty] = counterparties;
    if (counterparty === undefined) {
      yield* record(check(SEED, 'a Closed Boundary is refused', 'BLOCKED', { expected: 'a fixture Counterparty' }));
    } else {
      const boundary = yield* Effect.flip(
        governedAction({
          audience: 'assortment',
          candidate: {
            ...provenance,
            admissionSet: { entries: [{ kind: 'PRODUCT', productRef }] },
            commercialScope,
            decisionPurpose: 'PURCHASE',
            effectiveFrom: tomorrow,
            subject: { counterpartyRef: counterparty.ref, kind: 'COUNTERPARTY' },
          },
          context: ownerCallContext(session, SEED, 'boundary', 'assortment'),
          execute: executeCreateClosedAssortmentBoundaryWithAuthorization,
          idempotencyKey: `search-everything-${ruleWord}-boundary`,
          phase: SEED,
          schema: CreateClosedAssortmentBoundaryPayloadSchema,
          session,
          step: 'create boundary',
        }),
      );
      yield* refusalCheck('a Closed Boundary is refused', boundary, BOUNDARY_UNPROVABLE);
    }

    const visibleKeys = yield* Config.String('SEARCH_EVERYTHING_ASSORTMENT_VISIBLE').pipe(Config.withDefault('owner'));
    const visibleTo = accountKeys(visibleKeys);
    const isRule: HitMatch = (_, id) => id === rule.stableRuleRef.resourceId;
    const isRevision: HitMatch = (title) => title === `${ruleWord} #1`;
    const isBinding: HitMatch = (_, id) => id === bindingId;
    yield* visibility(signed, fallback, 'Assortment Rule', ruleWord, isRule, visibleTo);
    yield* visibility(signed, fallback, 'Assortment Rule Revision', ruleWord, isRevision, visibleTo);
    yield* visibility(signed, fallback, 'scheduled Assortment Binding', ruleWord, isBinding, visibleTo);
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

/** Who must find a record of `module`: demo-owner, plus the accounts whose roles hold its read (`SEARCH_EVERYTHING_<MODULE>`). */
const visibleFor = (module: string) =>
  Config.String(`SEARCH_EVERYTHING_${module}`).pipe(Config.withDefault('owner'), Effect.map(accountKeys));

/** demo-owner creates a Task titled by the run word through Work Tasks' own Action; its id, empty when none came back. */
const createTask = (session: StaffSession, taskWord: string) =>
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
    return taskId;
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

const workProof = ({ config, fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* work() {
    const tasks = yield* visibleFor('WORK_TASKS');
    const workforce = yield* visibleFor('WORKFORCE');
    const tagging = yield* visibleFor('TAGGING');
    const facility = yield* visibleFor('FACILITY');

    // A Task, found by its title and its id.
    const taskWord = word('ukol');
    const taskId = yield* createTask(session, taskWord);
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
    yield* visibility(signed, fallback, 'Employee', employeeWord, byId(employeeId), workforce);
    yield* visibility(signed, fallback, 'Employee by e-mail', email, byId(employeeId), workforce, email, true);

    // A tag, found by name and by id.
    const tagWord = word('stitek');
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
    yield* visibility(signed, fallback, 'Asset', assetWord, byId(asset), facility);
    yield* visibility(signed, fallback, 'Asset by inventory number', inventory, byId(asset), facility);
    const deviceWord = word('kamera');
    const serial = `CAM-${word('').toUpperCase()}-7`;
    const device = yield* facilityRecord(`create device ${deviceWord}`, {
      _tag: 'SecurityDeviceCreate',
      deviceType: 'camera',
      name: `Proof ${deviceWord}`,
      serialNumber: serial,
    });
    yield* visibility(signed, fallback, 'Security device', deviceWord, byId(device), facility);
    yield* visibility(signed, fallback, 'Security device by serial number', serial, byId(device), facility);
    const documentWord = word('dokument');
    const document = yield* facilityRecord(`create document ${documentWord}`, {
      _tag: 'DocumentCreate',
      category: 'other',
      title: `Proof ${documentWord}`,
    });
    yield* visibility(signed, fallback, 'Document', documentWord, byId(document), facility);
    const meterSerial = `EL-${word('').toUpperCase()}-42`;
    const supplyPoint = `EAN${String(DateTime.toEpochMillis(yield* DateTime.now))}`;
    const meter = yield* facilityRecord(`create meter ${meterSerial}`, {
      _tag: 'MeterCreate',
      medium: 'ELECTRICITY',
      serialNumber: meterSerial,
      supplyPoint,
      unit: 'kWh',
    });
    yield* visibility(signed, fallback, 'Meter', meterSerial, byId(meter), facility);
    yield* visibility(signed, fallback, 'Meter by supply point', supplyPoint, byId(meter), facility, supplyPoint, true);
  });

/**
 * Codes are found by their start as they are typed (#1599): demo-owner creates a meter whose serial is `KVX2025-<n>` and
 * a Task, and every proof account types `KVX20`, the start of the meter's supply point and the first characters of the
 * Task's id. The id is a code only, never text, so only the code prefix can find it. An account without the unit's read,
 * demo-norole and the other tenant find nothing and get no count.
 */
const codesProof = ({ config, fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* codes() {
    const tasks = yield* visibleFor('WORK_TASKS');
    const facility = yield* visibleFor('FACILITY');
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
    yield* visibility(
      signed,
      fallback,
      'Task by id prefix',
      taskId.slice(0, 13),
      byId(taskId),
      tasks,
      taskId.slice(0, 8),
    );
  });

/** The base URL and composition revision of a governed owner call. */
const callOptions = (context: { readonly baseUrl: string; readonly compositionRevision: string }) => ({
  baseUrl: context.baseUrl,
  compositionRevision: context.compositionRevision,
});

/** The first letters of a code or id as staff type them. */
const codePrefix = (code: string) => code.slice(0, 8);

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
        audience: 'property-portfolio',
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
    const portfolioContext = yield* ownerCallContext(
      session,
      SEED,
      'property-portfolio revision',
      'property-portfolio',
    );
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
    const partyContext = yield* ownerCallContext(session, SEED, 'counterparty', 'party-registry');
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
    yield* governedAction({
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
      execute: executeLeasingCommand,
      idempotencyKey: `search-everything-${unitWord}-lease`,
      phase: SEED,
      schema: LeasingCommandSchema,
      session,
      step: 'create lease',
    });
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
    ) =>
      governedAction({
        audience: 'legal-agreements',
        candidate: { command, expectedRevision: revision },
        execute: executeAgreementsCommand,
        idempotencyKey: `search-everything-${contractWord}-${step}`,
        phase: SEED,
        schema: AgreementsCommandSchema,
        session,
        step,
      });
    const contract = yield* agreementsCommand('create contract', agreementsRevision, {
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
    });
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* agreementsCommand('create document', contract.revision, {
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
    });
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

/**
 * A Variant by the typed start of its SKU, a Promotion by its name and a Privacy Processing Purpose by its business
 * code, each created by demo-owner through its owner's Action in OntOS Demo's company. Who must find each is
 * `SEARCH_EVERYTHING_CATALOG`, `SEARCH_EVERYTHING_PROMOTION` and `SEARCH_EVERYTHING_PRIVACY` (demo-owner by default);
 * demo-norole and the other Tenant never find them.
 */
const commerceProof = ({ config, fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* commerce() {
    const catalog = yield* visibleFor('CATALOG');
    const promotion = yield* visibleFor('PROMOTION');
    const privacy = yield* visibleFor('PRIVACY');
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
    yield* visibility(signed, fallback, 'Variant by SKU prefix', skuStart, byId(product.variantId), catalog, skuStart);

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
    yield* visibility(signed, fallback, 'Promotion', promotionWord, byId(promotionId), promotion);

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
    yield* visibility(signed, fallback, 'Processing Purpose', purposeWord, byId(purposeId), privacy);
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
    'demo-owner signed in',
  );
  const session = yield* signIn(SEED, config.shellOrigin, {
    email: config.accounts.owner.email,
    legalEntityId: config.demoTenant.legalEntityId,
    password: config.accounts.owner.password,
  });
  const token = runToken(yield* newId).slice(2);
  yield* Console.log(`run ${token}`);
  const run: ProofRun = { config, fallback, session, signed, word: (prefix) => `${prefix}${token}` };
  return run;
});

const discover = (query: string) =>
  Effect.gen(function* discoverOne() {
    const { fallback, signed } = yield* proofRun;
    const owner = yield* required(Option.fromUndefinedOr(signed.owner), 'demo-owner signed in');
    const { hits, total } = yield* ask(owner, revisionOf(owner, fallback), query, () => true);
    return yield* Console.log(`${query}: total ${String(total)} ${hits.slice(0, 12).join(' | ')}`);
  });

const cli = Command.make('search-everything').pipe(
  Command.withSubcommands([
    Command.make('brand', {}, () => proofRun.pipe(Effect.flatMap(brandProof))),
    Command.make('assortment', {}, () => proofRun.pipe(Effect.flatMap(assortmentProof))),
    Command.make('work', {}, () => proofRun.pipe(Effect.flatMap(workProof))),
    Command.make('commerce', {}, () => proofRun.pipe(Effect.flatMap(commerceProof))),
    Command.make('codes', {}, () => proofRun.pipe(Effect.flatMap(codesProof))),
    Command.make('property', {}, () => proofRun.pipe(Effect.flatMap(propertyProof))),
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
