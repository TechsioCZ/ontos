#!/usr/bin/env node
import { createHash } from 'node:crypto';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Duration, Effect, FileSystem, Layer, Match, Option, Ref, Schema } from 'effect';
import type { Redacted } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import {
  OntosSearchRequestSchema,
  OntosSearchResponseSchema,
  ResourceRefSchema,
} from '../../../apps/shell-super-app/shared/browser-api.ts';
import type { OntosSearchResponse } from '../../../apps/shell-super-app/shared/browser-api.ts';
import {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchResponseSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { readPasswords } from './accounts.mts';
import { decodeCapacityFixtureManifest, decodeCapacityQuestion } from './manifest.mts';
import type { AttemptOutcome } from './measure.mts';
import type { CapacityFixtureManifestJson, CapacityQuestionJson, StaffAccount } from './manifest.mts';
import { CapacityTargetError, issueStorefrontToken, runAttempt, signInStaff } from './targets.mts';
import type { CapacityClients, CapacityTarget, StaffSession } from './targets.mts';

/*
 * The capacity manifest of a live deployment, built from the data it already holds (DEV: OntOS Demo's staff records in
 * every unit, the Commerce Search storefront's catalog, Categories and Content), so the sizes are the real ones rather
 * than a synthetic population. seed.mts adds the run-unique worst cases (1,000 Variants, deep Category chains, long
 * multilocale texts) on top; this manifest names them unmeasured until a seeding is merged in.
 *
 * - Staff: sample the owner's seed and grant evidence, not the answers under test. Each record names the exact
 *   callers allowed or denied in the selected company and its indexed terms (not necessarily its display title).
 *   Only operator opens use discovery probes.
 * - Storefront: Products the probes find are asked by name (listing, full search) and by the start of their name
 *   (suggestions), their Categories browsed, and the Categories and Content units Full Search serves asked by name.
 * - At-rest failures stay in the run; failed discovery or an invalid question stops generation.
 *
 * Secrets: passwords come from the accounts file, the storefront client's key from its file; neither is printed.
 */

const PROBES = [
  'pro',
  'nov',
  'zak',
  'obj',
  'fak',
  'sml',
  'dok',
  'ukol',
  'kli',
  'par',
  'pek',
  'sro',
  'mat',
  'pod',
  'vrt',
  'kot',
  'tes',
  'demo',
  'fir',
  'spo',
  'sta',
  'jan',
  'pet',
  'pra',
  'brn',
  'ost',
  'byt',
  'kan',
  'ser',
  'tag',
  'akc',
  'cen',
  'dan',
  'nab',
  'pri',
  'zbo',
  'alfa',
  'proof',
] as const;
// The DEV projection is built for this exact language tag (ops/zerops-dev/demo-storefront.mjs).
export const liveSearchLocale = 'cs';
const PROBE_PAGES = 3;
const LONG_TITLE = 40;
const MAX_QUERY = 200;
const SHELL_API = '/shell-super-app-api';
const STOREFRONT_API = '/commerce-storefront-api-api/storefront/v1';
const ORDINARY = 'ordinary';
const LONG = 'long-multilocale-texts';
const RESTRICTED = 'restricted-staff-units';

interface LiveOptions {
  readonly accountsPath: string;
  readonly categories: number;
  readonly locale: string;
  readonly manifestPath: string;
  readonly origin: string;
  readonly ownerEmail: string;
  readonly perUnit: number;
  readonly products: number;
  readonly restrictedEmails: string;
  readonly seed: number;
  readonly staffProofPath: string;
  readonly storefrontClientPath: string;
}

const StorefrontClientFileSchema = Schema.Struct({
  clientId: Schema.String.pipe(Schema.brand('LiveStorefrontClientId')),
  legalEntityId: Schema.String.pipe(Schema.brand('LiveLegalEntityId')),
  secret: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1))),
  storefrontAppId: Schema.String.pipe(Schema.brand('LiveStorefrontAppId')),
  tenantId: Schema.String.pipe(Schema.brand('LiveTenantId')),
});

type Hit = OntosSearchResponse['results'][number];
type StaffRef = Pick<Hit['ref'], 'moduleId' | 'resourceId' | 'resourceType'>;
const STAFF_FULL = 'staff.full';
const STAFF_SUGGESTIONS = 'staff.suggestions';
const STOREFRONT_FULL = 'storefront.full';
const STOREFRONT_SUGGESTIONS = 'storefront.suggestions';
const RESULTS = 'results';
const OPERATOR = 'operator';
const SUGGESTED = 'suggestions';

const unitOf = ({ moduleId, resourceType }: StaffRef) => `${moduleId}/${resourceType}`;
const refKey = (ref: StaffRef) => `${unitOf(ref)}/${ref.resourceId}`;
const bareRef = ({ moduleId, resourceId, resourceType }: StaffRef): StaffRef => ({
  moduleId,
  resourceId,
  resourceType,
});
const accountKeyOf = (email: string) =>
  (email.split('@')[0] ?? email)
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/gu, '-')
    .slice(0, 40);
/** A readable, unique question identifier: its parts (cut to fit) and a digest of all of them. */
const questionIdOf = (...parts: readonly string[]) => {
  const full = parts.join('.').toLowerCase();
  const readable = full.replaceAll(/[^a-z0-9.-]/gu, '-').slice(0, 70);
  return `${readable}.${createHash('sha256').update(full).digest('hex').slice(0, 8)}`;
};
/** A seeded, stable sample: the items ranked by SHA-256 of the seed and their key. */
const sample = <Item,>(items: readonly Item[], seed: number, count: number, key: (item: Item) => string) =>
  items
    .map((item) => ({
      item,
      rank: createHash('sha256')
        .update(`${String(seed)}:${key(item)}`)
        .digest('hex'),
    }))
    .toSorted((left, right) => left.rank.localeCompare(right.rank))
    .slice(0, count)
    .map(({ item }) => item);
const clip = (text: string) => text.trim().slice(0, MAX_QUERY).trim();
const firstWord = (text: string) => clip(text.split(/\s+/u).find((word) => word.length >= 3) ?? text.slice(0, 3));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const cohortOfText = (text: string) => (text.length > LONG_TITLE ? LONG : ORDINARY);

/** Failed discovery cannot be treated as an empty result: it would silently remove a route from the run. */
const answerOf = <A, I>(
  target: CapacityTarget,
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Codec<A, I>,
) => {
  const step = `discovery ${new URL(request.url).pathname}`;
  return client.execute(request).pipe(
    Effect.flatMap((response) =>
      response.status === 200
        ? response.text.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
            Effect.mapError(() => new CapacityTargetError({ reason: `${step} answered outside its schema` })),
          )
        : Effect.fail(new CapacityTargetError({ reason: `${step} answered ${String(response.status)}` })),
    ),
    Effect.timeout(target.timeout),
    Effect.mapError((cause) =>
      Schema.is(CapacityTargetError)(cause)
        ? cause
        : new CapacityTargetError({ reason: `${step} failed (${cause._tag})` }),
    ),
  );
};

type OwnerPage = (query: string, cursor: string | undefined) => Effect.Effect<OntosSearchResponse, CapacityTargetError>;

const ownerPage =
  (target: CapacityTarget, session: StaffSession): OwnerPage =>
  (query, cursor) => {
    const request = HttpClientRequest.post(new URL(`${SHELL_API}/shell/search`, target.origin).toString()).pipe(
      HttpClientRequest.bodyJsonUnsafe({ compositionRevision: session.compositionRevision, cursor, query }),
    );
    return answerOf(target, session.client, request, OntosSearchResponseSchema);
  };

/** Every question is asked once at rest; the ones the deployment already fails are counted by what they got. */
/** An at-rest failure as the manifest names it: its kind and what the oracle or the refusal said. */
const outcomeText = (outcome: AttemptOutcome) =>
  Match.value(outcome).pipe(
    Match.discriminatorsExhaustive('kind')({
      answered: () => 'answered',
      cached: ({ header }) => `cached (${header})`,
      refused: ({ code, status }) => `refused ${String(status)} ${code ?? ''}`.trim(),
      reset: () => 'reset',
      timeout: () => 'timeout',
      transport: ({ reason }) => `transport ${reason}`,
      'wrong-answer': ({ reason }) => `wrong answer: ${reason}`,
    }),
  );

const checkAtRest = (
  target: CapacityTarget,
  clients: CapacityClients,
  failures: Ref.Ref<Map<string, number>>,
  question: CapacityQuestionJson,
) =>
  Effect.gen(function* atRest() {
    const decoded = yield* decodeCapacityQuestion(question).pipe(
      Effect.mapError(() => new CapacityTargetError({ reason: `invalid ${question.class} question ${question.id}` })),
    );
    const record = yield* runAttempt(target, clients, {
      cohort: decoded.cohort,
      phase: 'mixed',
      question: decoded,
      sequence: 0,
      window: 0,
    });
    if (record.outcome.kind !== 'answered') {
      const reason = `${question.class}: ${outcomeText(record.outcome)}`;
      yield* Ref.update(failures, (counts) => counts.set(reason, (counts.get(reason) ?? 0) + 1));
    }
  });

interface StaffCaller {
  readonly account: StaffAccount;
  readonly session: StaffSession;
}

// Supplied by the fixture owner from creation receipts and verified grants, never from search responses.
// A missing decision is unknown, not a denial. Set typed to null only for exact-only values (search-everything.mts).
const term = OntosSearchRequestSchema.fields.query.check(Schema.isMinLength(3), Schema.isTrimmed());
const StaffProofSchema = Schema.Struct({
  legalEntityId: Schema.String.check(Schema.isUUID(), Schema.isLowercased()).pipe(
    Schema.brand('CapacityLegalEntityId'),
  ),
  records: Schema.NonEmptyArray(
    Schema.Struct({
      ref: ResourceRefSchema,
      terms: Schema.NonEmptyArray(Schema.Struct({ query: term, typed: Schema.OptionFromNullOr(term) })),
      visibility: Schema.Record(Schema.String, Schema.Literals(['allow', 'deny'])),
    }),
  ),
});
type StaffProof = typeof StaffProofSchema.Type;
export const decodeStaffProof = Schema.decodeUnknownEffect(StaffProofSchema);

export const staffOracle = (proof: StaffProof, accounts: readonly StaffAccount[], seed: number, perUnit: number) =>
  Effect.gen(function* oracle() {
    if (perUnit < 1) {
      return yield* new CapacityTargetError({ reason: 'staff sampling requires a positive per-unit count' });
    }
    const seen = new Set<string>();
    for (const { ref, visibility } of proof.records) {
      const key = refKey(ref);
      if (seen.has(key)) {
        return yield* new CapacityTargetError({ reason: `duplicate staff proof for ${key}` });
      }
      seen.add(key);
      for (const account of accounts) {
        if (
          account.legalEntityId !== proof.legalEntityId ||
          visibility[account.email] === undefined ||
          (account.key === 'owner' && visibility[account.email] !== 'allow')
        ) {
          return yield* new CapacityTargetError({
            reason: `missing or inconsistent staff proof for ${account.key}: ${key}`,
          });
        }
      }
    }
    const byUnit = Map.groupBy(proof.records, ({ ref }) => unitOf(ref));
    const questions: CapacityQuestionJson[] = [];
    // A unit can contain both assigned and unassigned records. Keep each visibility pattern in the sample.
    const strata = Map.groupBy(proof.records, ({ ref, visibility }) =>
      [unitOf(ref), ...accounts.map(({ email }) => visibility[email])].join(':'),
    );
    for (const records of strata.values()) {
      for (const { ref, terms, visibility } of sample(records, seed, perUnit, (record) => record.ref.resourceId)) {
        for (const account of accounts) {
          const allowed = visibility[account.email] === 'allow';
          const expect = allowed ? { requiredRefs: [bareRef(ref)] } : { forbiddenRefs: [bareRef(ref)] };
          for (const [index, { query, typed }] of terms.entries()) {
            const cohort = account.key === 'owner' ? cohortOfText(query) : RESTRICTED;
            const parts = [account.key, refKey(ref), String(index)];
            questions.push({
              account: account.key,
              class: STAFF_FULL,
              cohort,
              expect,
              id: questionIdOf(STAFF_FULL, ...parts),
              request: { query },
            });
            if (Option.isSome(typed)) {
              questions.push({
                account: account.key,
                class: STAFF_SUGGESTIONS,
                cohort: account.key === 'owner' ? ORDINARY : RESTRICTED,
                expect: { ...expect, returned: { atLeast: allowed ? 1 : 0 } },
                id: questionIdOf(STAFF_SUGGESTIONS, ...parts),
                request: { query: typed.value },
              });
            }
          }
        }
      }
    }
    if (
      accounts.length > 1 &&
      !questions.some((question) => question.class === STAFF_FULL && question.expect.forbiddenRefs !== undefined)
    ) {
      return yield* new CapacityTargetError({ reason: 'staff proof contains no restricted denial' });
    }
    return { questions, staffUnits: byUnit.size, units: [...byUnit.keys()].toSorted() };
  });

// The oracle has verified owner access to every receipt. Search only determines the Shell destination.
export const operatorOpens = (proof: StaffProof, seed: number, ownerKey: string, read: OwnerPage) =>
  Effect.gen(function* discoverOpens() {
    const opened: CapacityQuestionJson[] = [];
    const records = sample(proof.records, seed + 1, 6, ({ ref }) => refKey(ref));
    const byQuery = Map.groupBy(records, ({ terms }) => terms[0].query);
    for (const [query, candidates] of byQuery) {
      const views = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      do {
        const answer = yield* read(query, cursor);
        if (answer.partial) {
          return yield* new CapacityTargetError({ reason: 'operator discovery returned partial results' });
        }
        for (const hit of answer.results) {
          if (hit.opens?.kind === 'record-view') {
            views.add(refKey(hit.ref));
          }
        }
        cursor = answer.next;
        pages += 1;
      } while (cursor !== undefined && pages < PROBE_PAGES);
      if (cursor !== undefined) {
        return yield* new CapacityTargetError({ reason: 'operator discovery exceeded its page limit' });
      }
      for (const { ref } of candidates) {
        if (!views.has(refKey(ref))) {
          continue;
        }
        opened.push({
          account: ownerKey,
          class: OPERATOR,
          cohort: ORDINARY,
          id: questionIdOf('operator.open-hit', unitOf(ref).replaceAll('/', '-'), String(opened.length)),
          operation: { kind: 'open-hit', ref: bareRef(ref) },
        });
      }
    }
    const unmeasured =
      opened.length === 0
        ? [{ gate: 'operator.open-hit', reason: 'No sampled owner receipt matched a Shell record view.' }]
        : [];
    return { opened, unmeasured };
  });

const staffQuestions = (
  options: LiveOptions,
  target: CapacityTarget,
  owner: StaffCaller,
  restricted: readonly StaffCaller[],
  proof: StaffProof,
) =>
  Effect.gen(function* staff() {
    const oracle = yield* staffOracle(
      proof,
      [owner.account, ...restricted.map(({ account }) => account)],
      options.seed,
      options.perUnit,
    );
    const ownerKey = owner.account.key;
    const { opened, unmeasured } = yield* operatorOpens(
      proof,
      options.seed,
      ownerKey,
      ownerPage(target, owner.session),
    );
    const searchOperator: readonly CapacityQuestionJson[] = [
      {
        account: ownerKey,
        class: OPERATOR,
        cohort: ORDINARY,
        id: 'operator.projection-status',
        operation: { kind: 'projection-status', minServingSlices: 1 },
      },
      {
        account: ownerKey,
        class: OPERATOR,
        cohort: ORDINARY,
        id: 'operator.configuration-revisions',
        operation: { kind: 'configuration-revisions', request: { limit: 20 } },
      },
    ];
    return {
      ...oracle,
      questions: [...oracle.questions, ...opened, ...searchOperator],
      unmeasured,
    };
  });

/** A probe question of the storefront: a locale and a query text. */
interface StorefrontProbe {
  readonly locale: string;
  readonly query: string;
}

interface StorefrontAsker {
  readonly http: HttpClient.HttpClient;
  readonly target: CapacityTarget;
  readonly token: Ref.Ref<Redacted.Redacted>;
}

/** One storefront Search route asked with the client's current token, as a storefront backend asks it. */
const askStorefront = <A, I>(
  asker: StorefrontAsker,
  route: string,
  body: StorefrontProbe,
  schema: Schema.Codec<A, I>,
) =>
  Effect.flatMap(Ref.get(asker.token), (bearer) =>
    answerOf(
      asker.target,
      asker.http,
      HttpClientRequest.post(new URL(`${STOREFRONT_API}/${route}`, asker.target.origin).toString()).pipe(
        HttpClientRequest.bearerToken(bearer),
        HttpClientRequest.setHeader('ontos-channel', 'B2C'),
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
      schema,
    ),
  );

export const storefrontQuestions = (
  options: Pick<LiveOptions, 'categories' | 'locale' | 'products' | 'seed'>,
  target: CapacityTarget,
  http: HttpClient.HttpClient,
  token: Ref.Ref<Redacted.Redacted>,
) =>
  Effect.gen(function* storefront() {
    const { locale } = options;
    const asker: StorefrontAsker = { http, target, token };
    const products = new Map<string, string>();
    const categories = new Map<string, string>();
    const contents = new Map<string, string>();
    for (const probe of PROBES) {
      const listing = yield* askStorefront(
        asker,
        'product-searches',
        { locale, query: probe },
        StorefrontProductSearchResponseSchema,
      );
      if (listing.state === RESULTS) {
        for (const item of listing.items) {
          products.set(item.productId, item.name);
        }
      }
      const full = yield* askStorefront(asker, 'searches', { locale, query: probe }, StorefrontSearchResponseSchema);
      if (full.state === RESULTS) {
        const { categories: categoryGroup, content: contentGroup } = full;
        for (const item of categoryGroup.state === 'ready' ? categoryGroup.items : []) {
          categories.set(item.categoryId, item.name);
        }
        for (const item of contentGroup.state === 'ready' ? contentGroup.items : []) {
          contents.set(item.contentId, item.name);
        }
      }
    }
    if (products.size === 0 || options.products < 1) {
      return yield* new CapacityTargetError({ reason: 'storefront discovery requires at least one sampled Product' });
    }
    const chosen = sample([...products], options.seed, options.products, ([productId]) => productId);
    const questions: CapacityQuestionJson[] = chosen.flatMap(([productId, name], index): CapacityQuestionJson[] => {
      const cohort = cohortOfText(name);
      return [
        {
          class: 'storefront.listing',
          cohort,
          expect: { requiredProductIds: [productId], state: RESULTS },
          id: questionIdOf('sf.listing', cohort, String(index)),
          request: { locale, query: clip(name) },
        },
        {
          class: STOREFRONT_FULL,
          cohort,
          expect: { products: { requiredProductIds: [productId] }, state: RESULTS },
          id: questionIdOf('sf.full', cohort, String(index)),
          request: { locale, query: clip(name) },
        },
        {
          class: STOREFRONT_SUGGESTIONS,
          cohort: ORDINARY,
          expect: { state: SUGGESTED },
          id: questionIdOf('sf.sugg', String(index)),
          request: { locale, query: firstWord(name) },
        },
      ];
    });
    const groupQuestions = [
      ...sample([...categories], options.seed, options.categories, ([id]) => id).flatMap(
        ([categoryId, name], index): CapacityQuestionJson[] => [
          {
            class: STOREFRONT_FULL,
            cohort: ORDINARY,
            expect: { products: {}, requiredCategoryIds: [categoryId], servedGroups: ['categories'], state: RESULTS },
            id: questionIdOf('sf.full.category', String(index)),
            request: { locale, query: clip(name) },
          },
          {
            class: STOREFRONT_SUGGESTIONS,
            cohort: ORDINARY,
            expect: { requiredCategoryIds: [categoryId], state: SUGGESTED },
            id: questionIdOf('sf.sugg.category', String(index)),
            request: { locale, query: clip(name) },
          },
          {
            class: 'storefront.listing',
            cohort: ORDINARY,
            expect: { facets: 'present', state: RESULTS },
            id: questionIdOf('sf.listing.browse', String(index)),
            request: { facets: true, filters: { categoryIds: [categoryId] }, locale },
          },
        ],
      ),
      ...sample([...contents], options.seed, options.categories, ([id]) => id).flatMap(
        ([contentId, name], index): CapacityQuestionJson[] => [
          {
            class: STOREFRONT_FULL,
            cohort: ORDINARY,
            expect: { products: {}, requiredContentIds: [contentId], servedGroups: ['content'], state: RESULTS },
            id: questionIdOf('sf.full.content', String(index)),
            request: { locale, query: clip(name) },
          },
          {
            class: STOREFRONT_SUGGESTIONS,
            cohort: ORDINARY,
            expect: { requiredContentIds: [contentId], state: SUGGESTED },
            id: questionIdOf('sf.sugg.content', String(index)),
            request: { locale, query: clip(name) },
          },
        ],
      ),
    ];
    return {
      categories: categories.size,
      contents: contents.size,
      products: products.size,
      questions: [...questions, ...groupQuestions],
    };
  });

const buildLiveManifest = Effect.fn('SearchCapacity.liveManifest')(function* buildLiveManifest(options: LiveOptions) {
  const fs = yield* FileSystem.FileSystem;
  const target: CapacityTarget = { origin: new URL(options.origin), timeout: Duration.seconds(30) };
  const passwords = yield* readPasswords(options.accountsPath);
  const client = yield* fs.readFileString(options.storefrontClientPath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontClientFileSchema))),
    Effect.mapError(() => new CapacityTargetError({ reason: 'the storefront client file is not readable' })),
  );
  const signIn = (account: StaffAccount) => {
    const password = passwords.get(account.email);
    return password === undefined
      ? Effect.fail(new CapacityTargetError({ reason: `the accounts file has no password for ${account.key}` }))
      : signInStaff(target, account, password);
  };
  const proof = yield* fs.readFileString(options.staffProofPath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(StaffProofSchema))),
    Effect.mapError(() => new CapacityTargetError({ reason: 'invalid staff proof file' })),
  );
  const ownerAccount: StaffAccount = {
    email: options.ownerEmail,
    key: 'owner',
    legalEntityId: proof.legalEntityId,
    purpose: 'owner: every unit of the tenant',
  };
  const ownerSession = yield* signIn(ownerAccount);
  const restricted = yield* Effect.forEach(
    options.restrictedEmails
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter((email) => email.length > 0),
    (email) =>
      Effect.gen(function* restrictedCaller() {
        const account: StaffAccount = {
          email,
          key: accountKeyOf(email),
          legalEntityId: proof.legalEntityId,
          purpose: `restricted: ${accountKeyOf(email)}`,
        };
        return { account, session: yield* signIn(account) } satisfies StaffCaller;
      }),
  );
  const owner: StaffCaller = { account: ownerAccount, session: ownerSession };
  const staff = yield* staffQuestions(options, target, owner, restricted, proof);
  const credentials = { clientId: client.clientId, legalEntityId: client.legalEntityId, secret: client.secret };
  const token = yield* Ref.make(yield* issueStorefrontToken(target, credentials));
  const http = yield* HttpClient.HttpClient;
  const storefront = yield* storefrontQuestions(options, target, http, token);
  const clients: CapacityClients = {
    http,
    staff: new Map([owner, ...restricted].map(({ account, session }) => [account.key, session] as const)),
    storefrontToken: token,
  };
  const failures = yield* Ref.make(new Map<string, number>());
  const candidates = [...storefront.questions, ...staff.questions];
  for (const question of candidates) {
    yield* checkAtRest(target, clients, failures, question);
  }
  const failureCounts = [...(yield* Ref.get(failures))].toSorted(([left], [right]) => left.localeCompare(right));
  const population = {
    categoryDepth: 0,
    locales: [options.locale],
    longestTextCharacters: Math.max(
      0,
      ...candidates.flatMap((question) =>
        'request' in question && 'query' in question.request ? [question.request.query?.length ?? 0] : [],
      ),
    ),
    maxCodesPerProduct: 0,
    maxVariantsPerProduct: 0,
    products: storefront.products,
    staffUnits: staff.staffUnits,
    variants: 0,
  };
  const unmeasured = [
    ...staff.unmeasured,
    {
      gate: '1,000-Variant Product, 4,000 codes and deep Category chains',
      reason:
        'The live data holds none; seed.mts seeds them run-unique on a capacity tenant and its manifest asks them.',
    },
    ...failureCounts.map(([reason, count]) => ({
      gate: `${String(count)} questions already fail at rest (${reason})`.slice(0, 200),
      reason: 'One caller alone already gets this answer; the questions stay in the run and fail it until fixed.',
    })),
  ];
  const accounts = [ownerAccount, ...restricted.map(({ account }) => account)];
  const storefrontPins = {
    legalEntityId: client.legalEntityId,
    storefrontAppId: client.storefrontAppId,
    tenantId: client.tenantId,
  };
  const digested = yield* encodeJson({ accounts, population, questions: candidates, storefrontPins, unmeasured });
  const digest = createHash('sha256').update(digested).digest('hex');
  const manifest: CapacityFixtureManifestJson = {
    fixtureId: `live.${digest.slice(0, 12)}`,
    kind: 'ontos.search-capacity.fixture',
    population,
    questions: candidates,
    schemaVersion: 1,
    seed: { digest, generator: 'scripts/bench/search-foundation/live-manifest.mts', seed: options.seed },
    staff: { accounts },
    storefront: storefrontPins,
    unmeasured,
  };
  const text = `${yield* encodeJson(manifest)}\n`;
  yield* decodeCapacityFixtureManifest(text).pipe(
    Effect.mapError((issue) => new CapacityTargetError({ reason: `the built manifest is invalid: ${issue.message}` })),
  );
  yield* fs.writeFileString(options.manifestPath, text, { flag: 'wx', mode: 0o600 });
  const byClass = Map.groupBy(candidates, ({ class: asked }) => asked);
  const classCounts = [...byClass].map(([asked, list]) => [asked, String(list.length)].join(' '));
  const restrictedAccounts = restricted.map(({ account }) => account.key);
  yield* Console.log(
    [
      `manifest ${manifest.fixtureId}: ${String(candidates.length)} questions written`,
      `classes: ${classCounts.join(', ')}`,
      `staff units ${String(staff.staffUnits)} (${staff.units.join(', ')}); restricted ${restrictedAccounts.join(', ')}`,
      `storefront: ${String(storefront.products)} Products, ${String(storefront.categories)} Categories, ${String(storefront.contents)} Content units seen`,
      ...failureCounts.map(([reason, count]) => `fails at rest: ${reason} ×${String(count)}`),
    ].join('\n'),
  );
});

const cli = Command.make(
  'search-capacity-live-manifest',
  {
    accountsPath: Flag.String('accounts').pipe(Flag.withDescription('The DEV account file; read, never printed')),
    categories: Flag.Int('categories').pipe(Flag.withDefault(6)),
    locale: Flag.String('locale').pipe(Flag.withDefault(liveSearchLocale)),
    manifestPath: Flag.String('out').pipe(Flag.withDescription('Where the manifest is written')),
    origin: Flag.String('origin').pipe(Flag.withDefault('https://ontos.web-revolution.cz')),
    ownerEmail: Flag.String('owner-email').pipe(Flag.withDefault('demo-owner@ontos.web-revolution.cz')),
    perUnit: Flag.Int('per-unit').pipe(
      Flag.withDefault(3),
      Flag.withDescription('Records per staff unit and visibility pattern'),
    ),
    products: Flag.Int('products').pipe(Flag.withDefault(24)),
    restrictedEmails: Flag.String('restricted').pipe(
      Flag.withDefault(
        'demo-sales@ontos.web-revolution.cz,demo-warehouse@ontos.web-revolution.cz,demo-finance@ontos.web-revolution.cz',
      ),
      Flag.withDescription('Comma-separated staff callers of the same Tenant with restricted roles'),
    ),
    seed: Flag.Int('seed').pipe(Flag.withDefault(1599)),
    staffProofPath: Flag.String('staff-proof').pipe(
      Flag.withDescription(
        'Independent JSON {legalEntityId, records:[{ref, terms:[{query, typed: string | null}], visibility:{email: "allow" | "deny"}}]}',
      ),
    ),
    storefrontClientPath: Flag.String('storefront-client').pipe(
      Flag.withDescription('JSON file {clientId, secret, legalEntityId, storefrontAppId, tenantId}; never printed'),
    ),
  },
  (options) =>
    buildLiveManifest(options).pipe(Effect.tapError((failure) => Console.error(`Live manifest: ${failure.message}`))),
);

if (import.meta.main) {
  const services = Layer.mergeAll(
    NodeServices.layer,
    FetchHttpClient.layer,
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' }),
  );
  NodeRuntime.runMain(Command.run(cli, { version: '1.0.0' }).pipe(Effect.provide(services)));
}
