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
import { CapacityTargetError, issueStorefrontToken, runAttempt, signInStaff, withStaffSessions } from './targets.mts';
import type { CapacityClients, CapacityTarget, RegisterSignOut, StaffSession } from './targets.mts';

/*
 * The capacity manifest of a live deployment, built from the data it already holds (DEV: OntOS Demo's staff records in
 * every unit, the Commerce Search storefront's catalog, Categories and Content), so the sizes are the real ones rather
 * than a synthetic population. seed.mts adds the run-unique worst cases (1,000 Variants, deep Category chains, long
 * multilocale texts) on top; this manifest names them unmeasured until a seeding is merged in.
 *
 * - Staff: the trusted owner fixture supplies verified terms and explicit record decisions for every actor.
 *   Search can discover an operator link, never a permission or a query oracle.
 * - Storefront: Products the probes find are asked by name (listing, full search) and by the start of their name
 *   (suggestions), their Categories browsed, and the Categories and Content units Full Search serves asked by name.
 * - Keep failures at rest in the workload: a broken question must fail the run.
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
const OPEN_HIT_GATE = 'operator.open-hit';
const SUGGESTED = 'suggestions';

const unitOf = ({ moduleId, resourceType }: StaffRef) => `${moduleId}/${resourceType}`;
const refKey = ({ moduleId, resourceId, resourceType }: StaffRef) =>
  `${String(moduleId.length)}:${moduleId}${String(resourceType.length)}:${resourceType}${resourceId}`;
const bareRef = ({ moduleId, resourceId, resourceType }: StaffRef): StaffRef => ({
  moduleId,
  resourceId,
  resourceType,
});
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

const failure = (reason: string) => new CapacityTargetError({ reason });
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
            Effect.mapError(() => failure(`${step} answered outside its schema`)),
          )
        : Effect.fail(failure(`${step} answered ${String(response.status)}`)),
    ),
    Effect.timeout(target.timeout),
    Effect.mapError((cause) =>
      Schema.is(CapacityTargetError)(cause) ? cause : failure(`${step} failed (${cause._tag})`),
    ),
  );
};

/** Every hit one caller's full search answers for one query, following `next` up to PROBE_PAGES pages. */
const staffHits = (target: CapacityTarget, session: StaffSession, query: string) =>
  Effect.gen(function* hits() {
    const found: Hit[] = [];
    let cursor: Option.Option<string> = Option.none();
    let page = 0;
    do {
      const body = { compositionRevision: session.compositionRevision, query };
      const request = HttpClientRequest.post(new URL(`${SHELL_API}/shell/search`, target.origin).toString()).pipe(
        HttpClientRequest.bodyJsonUnsafe(
          Option.match(cursor, { onNone: () => body, onSome: (next) => ({ ...body, cursor: next }) }),
        ),
      );
      const answer = yield* answerOf(target, session.client, request, OntosSearchResponseSchema);
      if (answer.partial) {
        return yield* failure('partial staff discovery');
      }
      found.push(...answer.results);
      cursor = Option.fromUndefinedOr(answer.next);
      page += 1;
    } while (Option.isSome(cursor) && page < PROBE_PAGES);
    return found;
  });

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

const keptAtRest = (
  target: CapacityTarget,
  clients: CapacityClients,
  dropped: Ref.Ref<Map<string, number>>,
  question: CapacityQuestionJson,
) =>
  Effect.gen(function* atRest() {
    const decoded = yield* decodeCapacityQuestion(question).pipe(
      Effect.mapError(() => failure('invalid capacity question')),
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
      yield* Ref.update(dropped, (counts) => counts.set(reason, (counts.get(reason) ?? 0) + 1));
    }
    // Kept either way: a question the deployment already fails at rest fails the capacity run too, never hidden.
    return question;
  });

interface StaffCaller {
  readonly account: StaffAccount;
  readonly session: StaffSession;
}

const termText = OntosSearchRequestSchema.fields.query.check(Schema.isTrimmed(), Schema.isMinLength(1));
const proofSchema = Schema.Struct({
  legalEntityId: Schema.String.check(Schema.isUUID(), Schema.isLowercased()).pipe(
    Schema.brand('CapacityLegalEntityId'),
  ),
  records: Schema.NonEmptyArray(
    Schema.Struct({
      ref: Schema.Struct({
        moduleId: ResourceRefSchema.fields.moduleId,
        resourceId: ResourceRefSchema.fields.resourceId,
        resourceType: ResourceRefSchema.fields.resourceType,
      }),
      terms: Schema.NonEmptyArray(Schema.Struct({ query: termText, typed: Schema.OptionFromNullOr(termText) })),
      visibility: Schema.Record(Schema.String, Schema.Literals(['allow', 'deny'])),
    }),
  ),
});
type Proof = typeof proofSchema.Type;
export const readStaffProof = (text: string, owner: string, restricted: readonly string[]) =>
  Effect.gen(function* decodeProof() {
    const proof = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(proofSchema))(text, {
      onExcessProperty: 'error',
    }).pipe(Effect.mapError(() => failure('invalid staff fixture receipts')));
    if (
      !restricted.length ||
      new Set([owner, ...restricted].map((email) => email.toLowerCase())).size !== restricted.length + 1
    ) {
      return yield* failure('missing or ambiguous staff actors');
    }
    const seen = new Set<string>();
    for (const { ref, visibility } of proof.records) {
      if (
        seen.has(refKey(ref)) ||
        visibility[owner] !== 'allow' ||
        restricted.some((email) => !Object.hasOwn(visibility, email))
      ) {
        return yield* failure('duplicate record or missing staff grant evidence');
      }
      seen.add(refKey(ref));
    }
    if (!proof.records.some(({ visibility }) => restricted.some((email) => visibility[email] === 'deny'))) {
      return yield* failure('staff fixture has no verified denial for the selected actors');
    }
    return proof;
  });

// A unit may include assigned and unassigned records. Probe both even if one outcome is rare.
export const sampleStaffReceipts = (proof: Proof, emails: readonly string[], seed: number, perUnit: number) => {
  const groups = Map.groupBy(proof.records, ({ ref, visibility }) =>
    [unitOf(ref), ...emails.map((email) => visibility[email])].join(':'),
  );
  return [...groups.values()].flatMap((records) => sample(records, seed, perUnit, ({ ref }) => refKey(ref)));
};

export const receiptQuestions = (
  proof: Proof,
  records: readonly Proof['records'][number][],
  owner: StaffAccount,
  restricted: readonly StaffAccount[],
) => {
  const questions: CapacityQuestionJson[] = [];
  for (const [actorIndex, actor] of [owner, ...restricted].entries()) {
    const forbiddenRefs = proof.records.flatMap((record) =>
      record.visibility[actor.email] === 'deny' ? [record.ref] : [],
    );
    for (const [index, { ref, terms, visibility }] of records.entries()) {
      const requiredRefs = visibility[actor.email] === 'allow' ? [ref] : [];
      for (const [ordinal, { query, typed }] of terms.entries()) {
        const parts = [String(actorIndex), String(index), String(ordinal)];
        questions.push({
          account: actor.key,
          class: STAFF_FULL,
          cohort: actor === owner ? cohortOfText(query) : RESTRICTED,
          expect: { forbiddenRefs, partial: false, requiredRefs },
          id: questionIdOf(STAFF_FULL, ...parts),
          request: { query },
        });
        if (Option.isSome(typed)) {
          questions.push({
            account: actor.key,
            class: STAFF_SUGGESTIONS,
            cohort: actor === owner ? ORDINARY : RESTRICTED,
            expect: { forbiddenRefs, requiredRefs, returned: { atLeast: requiredRefs.length } },
            id: questionIdOf(STAFF_SUGGESTIONS, ...parts),
            request: { query: typed.value },
          });
        }
      }
    }
  }
  return questions;
};

/** Decodes an independent staff proof (demo: exported from task receipts and scoped access decisions). */
export const decodeStaffProof = Schema.decodeUnknownEffect(proofSchema);

/**
 * Demo: every sampled receipt asked as every given caller, each caller's expectation taken from the receipt's own
 * decision for that caller. A missing decision or another company stops generation rather than guessing visibility.
 */
export const staffOracle = (proof: Proof, accounts: readonly StaffAccount[], seed: number, perUnit: number) =>
  Effect.gen(function* oracle() {
    if (perUnit < 1) {
      return yield* failure('staff sampling requires a positive per-unit count');
    }
    const seen = new Set<string>();
    for (const { ref, visibility } of proof.records) {
      const key = refKey(ref);
      if (seen.has(key)) {
        return yield* failure(`duplicate staff proof for ${key}`);
      }
      seen.add(key);
      for (const account of accounts) {
        if (
          account.legalEntityId !== proof.legalEntityId ||
          visibility[account.email] === undefined ||
          (account.key === 'owner' && visibility[account.email] !== 'allow')
        ) {
          return yield* failure(`missing or inconsistent staff proof for ${account.key}: ${key}`);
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
      return yield* failure('staff proof contains no restricted denial');
    }
    return { questions, staffUnits: byUnit.size, units: [...byUnit.keys()].toSorted() };
  });

type OwnerPage = (query: string, cursor: string | undefined) => Effect.Effect<OntosSearchResponse, CapacityTargetError>;

// The oracle has verified owner access to every receipt. Search only determines the Shell destination.
export const operatorOpens = (proof: Proof, seed: number, ownerKey: string, read: OwnerPage) =>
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
          return yield* failure('operator discovery returned partial results');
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
        return yield* failure('operator discovery exceeded its page limit');
      }
      for (const { ref } of candidates) {
        if (!views.has(refKey(ref))) {
          continue;
        }
        opened.push({
          account: ownerKey,
          class: OPERATOR,
          cohort: ORDINARY,
          id: questionIdOf(OPEN_HIT_GATE, unitOf(ref).replaceAll('/', '-'), String(opened.length)),
          operation: { kind: 'open-hit', ref: bareRef(ref) },
        });
      }
    }
    const unmeasured =
      opened.length === 0
        ? [{ gate: OPEN_HIT_GATE, reason: 'No sampled owner receipt matched a Shell record view.' }]
        : [];
    return { opened, unmeasured };
  });

const staffQuestions = (
  options: LiveOptions,
  target: CapacityTarget,
  storefrontAppId: string,
  owner: StaffCaller,
  restricted: readonly StaffCaller[],
  proof: Proof,
) =>
  Effect.gen(function* staff() {
    const ownerKey = owner.account.key;
    const byUnit = Map.groupBy(proof.records, ({ ref }) => unitOf(ref));
    const chosen = sampleStaffReceipts(
      proof,
      restricted.map(({ account }) => account.email),
      options.seed,
      options.perUnit,
    );
    const questions = receiptQuestions(
      proof,
      chosen,
      owner.account,
      restricted.map(({ account }) => account),
    );
    const recordViews: Hit[] = [];
    for (const record of chosen) {
      const hits = yield* staffHits(target, owner.session, record.terms[0].query);
      const match = hits.find((hit) => refKey(hit.ref) === refKey(record.ref));
      if (match?.opens?.kind === 'record-view') {
        recordViews.push(match);
      }
    }
    const opened = sample(recordViews, options.seed + 1, 6, ({ ref }) => ref.resourceId).map(
      (hit, index): CapacityQuestionJson => ({
        account: ownerKey,
        class: OPERATOR,
        cohort: ORDINARY,
        id: questionIdOf(OPEN_HIT_GATE, unitOf(hit.ref).replaceAll('/', '-'), String(index)),
        operation: { kind: 'open-hit', ref: bareRef(hit.ref) },
      }),
    );
    const searchOperator: readonly CapacityQuestionJson[] = [
      {
        account: ownerKey,
        class: OPERATOR,
        cohort: ORDINARY,
        id: 'operator.projection-status',
        operation: { kind: 'projection-status', languageTag: options.locale, storefrontAppId },
      },
      {
        account: ownerKey,
        class: OPERATOR,
        cohort: ORDINARY,
        id: 'operator.configuration-current',
        operation: {
          kind: 'configuration-current',
          request: { languageTag: options.locale, target: { kind: 'STOREFRONT', storefrontAppId } },
        },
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
      opened: opened.length,
      questions: [...questions, ...opened, ...searchOperator],
      staffUnits: byUnit.size,
      units: [...byUnit.keys()].toSorted(),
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
      // Demo: a storefront may serve Categories or Content disabled; their questions are then simply not asked.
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
      return yield* failure('storefront discovery requires at least one sampled Product');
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

const collectLiveManifest = Effect.fn('SearchCapacity.collectLiveManifest')(function* collectLiveManifest(
  register: RegisterSignOut,
  options: LiveOptions,
) {
  if (
    !options.locale.trim() ||
    options.locale !== options.locale.trim() ||
    options.perUnit < 1 ||
    options.products < 1
  ) {
    return yield* failure('expected exact locale and positive sample sizes');
  }
  const fs = yield* FileSystem.FileSystem;
  const target: CapacityTarget = { origin: new URL(options.origin), timeout: Duration.seconds(30) };
  const passwords = yield* readPasswords(options.accountsPath);
  const client = yield* fs.readFileString(options.storefrontClientPath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontClientFileSchema))),
    Effect.mapError(() => new CapacityTargetError({ reason: 'the storefront client file is not readable' })),
  );
  const emails = options.restrictedEmails
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  const proof = yield* readStaffProof(yield* fs.readFileString(options.staffProofPath), options.ownerEmail, emails);
  const signIn = (account: StaffAccount) =>
    Effect.gen(function* signInAccount() {
      const password = passwords.get(account.email);
      if (password === undefined) {
        return yield* failure(`missing password for ${account.key}`);
      }
      const session = yield* signInStaff(register, target, account, password, client.tenantId);
      return { account, session };
    });
  const owner = yield* signIn({
    email: options.ownerEmail,
    key: 'owner',
    legalEntityId: proof.legalEntityId,
    purpose: 'fixture owner',
  });
  const restricted = yield* Effect.forEach((email: string, index: number) =>
    signIn({
      email,
      key: `restricted-${String(index)}`,
      legalEntityId: proof.legalEntityId,
      purpose: 'restricted staff',
    }),
  )(emails);
  const staff = yield* staffQuestions(options, target, client.storefrontAppId, owner, restricted, proof);
  const credentials = { clientId: client.clientId, legalEntityId: client.legalEntityId, secret: client.secret };
  const token = yield* Ref.make(yield* issueStorefrontToken(target, credentials));
  const http = yield* HttpClient.HttpClient;
  const storefront = yield* storefrontQuestions(options, target, http, token);
  const clients: CapacityClients = {
    http,
    staff: new Map([owner, ...restricted].map(({ account, session }) => [account.key, session] as const)),
    storefrontToken: token,
  };
  const dropped = yield* Ref.make(new Map<string, number>());
  const candidates = [...storefront.questions, ...staff.questions];
  const kept: CapacityQuestionJson[] = [];
  for (const question of candidates) {
    kept.push(yield* keptAtRest(target, clients, dropped, question));
  }
  const droppedCounts = [...(yield* Ref.get(dropped))].toSorted(([left], [right]) => left.localeCompare(right));
  return {
    accounts: [owner, ...restricted].map(({ account }) => account),
    candidateCount: candidates.length,
    droppedCounts,
    kept,
    staff,
    storefront,
    storefrontPins: {
      legalEntityId: client.legalEntityId,
      storefrontAppId: client.storefrontAppId,
      tenantId: client.tenantId,
    },
  };
});

const buildLiveManifest = Effect.fn('SearchCapacity.liveManifest')(function* buildLiveManifest(options: LiveOptions) {
  const fs = yield* FileSystem.FileSystem;
  const { failedSignOuts, value } = yield* withStaffSessions((register) => collectLiveManifest(register, options));
  if (failedSignOuts > 0) {
    return yield* failure('staff sign-out was not confirmed');
  }
  const { accounts, candidateCount, droppedCounts, kept, staff, storefront, storefrontPins } = value;
  const population = {
    categoryDepth: 0,
    locales: [options.locale],
    longestTextCharacters: Math.max(
      0,
      ...kept.flatMap((question) =>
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
    ...(staff.opened === 0
      ? [{ gate: 'Staff record opening', reason: 'No sampled owner receipt resolved to a record-view link.' }]
      : []),
    {
      gate: '1,000-Variant Product, 4,000 codes and deep Category chains',
      reason: 'Live discovery alone does not establish these worst cases.',
    },
    ...droppedCounts.map(([reason, count]) => ({
      gate: `${String(count)} questions already fail at rest (${reason})`.slice(0, 200),
      reason: 'One caller alone already gets this answer; the questions stay in the run and fail it until fixed.',
    })),
  ];
  const digested = yield* encodeJson({ accounts, population, questions: kept, storefrontPins, unmeasured });
  const digest = createHash('sha256').update(digested).digest('hex');
  const manifest: CapacityFixtureManifestJson = {
    fixtureId: `live.${digest.slice(0, 12)}`,
    kind: 'ontos.search-capacity.fixture',
    population,
    questions: kept,
    schemaVersion: 1,
    seed: { digest, generator: 'scripts/bench/search-foundation/live-manifest.mts', seed: options.seed },
    staff: { accounts },
    storefront: storefrontPins,
    unmeasured,
  };
  const text = `${yield* encodeJson(manifest)}\n`;
  yield* decodeCapacityFixtureManifest(text).pipe(
    Effect.mapError(() => new CapacityTargetError({ reason: 'the built manifest is invalid' })),
  );
  yield* fs.writeFileString(options.manifestPath, text, { flag: 'wx', mode: 0o600 });
  const byClass = Map.groupBy(kept, ({ class: asked }) => asked);
  const classCounts = [...byClass].map(([asked, list]) => [asked, String(list.length)].join(' '));
  yield* Console.log(
    [
      `manifest ${manifest.fixtureId}: ${String(kept.length)} of ${String(candidateCount)} questions written`,
      `classes: ${classCounts.join(', ')}`,
      `staff units ${String(staff.staffUnits)} (${staff.units.join(', ')})`,
      `storefront: ${String(storefront.products)} Products, ${String(storefront.categories)} Categories, ${String(storefront.contents)} Content units seen`,
      ...droppedCounts.map(([reason, count]) => `fails at rest: ${reason} ×${String(count)}`),
    ].join('\n'),
  );
  return yield* Effect.void;
});

const cli = Command.make(
  'search-capacity-live-manifest',
  {
    accountsPath: Flag.String('accounts').pipe(Flag.withDescription('The DEV account file; read, never printed')),
    categories: Flag.Int('categories').pipe(Flag.withDefault(6)),
    locale: Flag.String('locale').pipe(
      Flag.withDescription(`Exact locale configured for this storefront (DEV: ${liveSearchLocale})`),
    ),
    manifestPath: Flag.String('out').pipe(Flag.withDescription('Where the manifest is written')),
    origin: Flag.String('origin').pipe(Flag.withDefault('https://ontos.web-revolution.cz')),
    ownerEmail: Flag.String('owner-email').pipe(Flag.withDefault('demo-owner@ontos.web-revolution.cz')),
    perUnit: Flag.Int('per-unit').pipe(
      Flag.withDefault(3),
      Flag.withDescription('Samples per staff unit and visibility pattern'),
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
      Flag.withDescription('Independent owner fixture receipts, terms and per-actor visibility'),
    ),
    storefrontClientPath: Flag.String('storefront-client').pipe(
      Flag.withDescription('JSON file {clientId, secret, legalEntityId, storefrontAppId, tenantId}; never printed'),
    ),
  },
  (options) =>
    buildLiveManifest(options).pipe(Effect.tapError((cause) => Console.error(`Live manifest: ${cause.message}`))),
);

if (import.meta.main) {
  const services = Layer.mergeAll(
    NodeServices.layer,
    FetchHttpClient.layer,
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' }),
  );
  NodeRuntime.runMain(Command.run(cli, { version: '1.0.0' }).pipe(Effect.provide(services)));
}
