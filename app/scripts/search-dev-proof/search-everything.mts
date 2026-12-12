#!/usr/bin/env node
/**
 * The DEV proof of OntOS staff search over the records #1599 made searchable last: Brands, Assortment Rules, their
 * Revisions and Bindings, and records already on DEV such as Orders. Every check prints one table line (README.md).
 *
 *   node scripts/search-dev-proof/search-everything.mts brand
 *   node scripts/search-dev-proof/search-everything.mts assortment
 *   node scripts/search-dev-proof/search-everything.mts existing <label> <query> <resourceId> <visible account keys>
 *   node scripts/search-dev-proof/search-everything.mts discover <query>…
 *
 * Every record a run creates is named by a letters-only run word. For each one every proof account searches the full
 * word (search page) and its prefix (suggestions): an account with the record's read finds it in both, every other
 * account gets no hit and no count. `brand` also renames the Brand and searches the new and the old word at once.
 * `assortment` creates a VISIBILITY Rule for a run Product and a SHARED B2C Binding that starts tomorrow, and proves
 * the owner's refusals: a Rule for a Product Catalog does not hold as ACTIVE, and a Closed Boundary, are refused with
 * their reason. `existing` judges one record already on DEV; `discover` lists what demo-owner finds for a query.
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
import { executeCreateBrandWithAuthorization } from '../../verticals/catalog/src/api/create-brand-action-client.ts';
import { executeRenameBrandWithAuthorization } from '../../verticals/catalog/src/api/rename-brand-action-client.ts';
import { loadCounterpartiesClientWithAuthorization } from '../../verticals/party-registry/src/api/counterparties-search-client.ts';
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
        const passes = visible ? answer.fullHit && answer.suggestHit : hidden;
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
