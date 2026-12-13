#!/usr/bin/env node
import { createHash } from 'node:crypto';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Duration, Effect, FileSystem, Layer, Match, Option, Ref, Schema } from 'effect';
import type { Redacted } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { OntosSearchResponseSchema } from '../../../apps/shell-super-app/shared/browser-api.ts';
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
 * - Staff: the owner and each restricted caller ask a fixed list of probe prefixes; every unit the owner finds is
 *   sampled (seeded, `--per-unit` records), each record asked by its title (full search) and its first word (typeahead).
 *   A restricted caller must find the records of its own units and must never be answered a record of a unit it found
 *   nothing of in any probe.
 * - Storefront: Products the probes find are asked by name (listing, full search) and by the start of their name
 *   (suggestions), their Categories browsed, and the Categories and Content units Full Search serves asked by name.
 * - Every question is asked once at rest before it is written: its oracle is the answer the deployment gives one caller
 *   alone, and the capacity run requires the same answer at 50 in flight. A question the deployment fails at rest is not
 *   written; the manifest names how many as unmeasured, so a broken unit is visible instead of averaged in.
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

/** One request's decoded answer, or none on any refusal, transport failure or answer outside the schema. */
const answerOf = <A, I>(
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Codec<A, I>,
) =>
  client.execute(request).pipe(
    Effect.flatMap((response) => response.text.pipe(Effect.map((text) => ({ status: response.status, text })))),
    Effect.option,
    Effect.flatMap((answered) =>
      Option.isSome(answered) && answered.value.status === 200
        ? Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(answered.value.text).pipe(Effect.option)
        : Effect.succeed(Option.none<A>()),
    ),
  );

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
      const answer = yield* answerOf(session.client, request, OntosSearchResponseSchema);
      found.push(...Option.match(answer, { onNone: () => [], onSome: ({ results }) => results }));
      cursor = answer.pipe(Option.flatMap(({ next }) => Option.fromUndefinedOr(next)));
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
    const decoded = yield* decodeCapacityQuestion(question).pipe(Effect.option);
    if (Option.isNone(decoded)) {
      yield* Ref.update(dropped, (counts) => counts.set('undecodable', (counts.get('undecodable') ?? 0) + 1));
      return Option.none<CapacityQuestionJson>();
    }
    const record = yield* runAttempt(target, clients, {
      cohort: decoded.value.cohort,
      phase: 'mixed',
      question: decoded.value,
      sequence: 0,
      window: 0,
    });
    if (record.outcome.kind !== 'answered') {
      const reason = `${question.class}: ${outcomeText(record.outcome)}`;
      yield* Ref.update(dropped, (counts) => counts.set(reason, (counts.get(reason) ?? 0) + 1));
    }
    // Kept either way: a question the deployment already fails at rest fails the capacity run too, never hidden.
    return Option.some(question);
  });

interface StaffCaller {
  readonly account: StaffAccount;
  readonly session: StaffSession;
  /** Units this caller found at least one record of in any probe. */
  readonly units: ReadonlySet<string>;
}

const staffQuestions = (
  options: LiveOptions,
  target: CapacityTarget,
  owner: StaffCaller,
  restricted: readonly StaffCaller[],
) =>
  Effect.gen(function* staff() {
    const titled = new Map<string, Hit & { readonly title: string }>();
    for (const probe of PROBES) {
      for (const hit of yield* staffHits(target, owner.session, probe)) {
        if (hit.title !== undefined && hit.title.trim().length >= 3) {
          titled.set(refKey(hit.ref), { ...hit, title: hit.title });
        }
      }
    }
    const byUnit = Map.groupBy(titled.values(), ({ ref }) => unitOf(ref));
    const chosen = [...byUnit.values()].flatMap((hits) =>
      sample(hits, options.seed, options.perUnit, ({ ref }) => ref.resourceId),
    );
    const questions: CapacityQuestionJson[] = [];
    const ownerKey = owner.account.key;
    for (const [index, hit] of chosen.entries()) {
      const ref = bareRef(hit.ref);
      const query = clip(hit.title);
      const unit = unitOf(ref).replaceAll('/', '-');
      questions.push(
        {
          account: ownerKey,
          class: STAFF_FULL,
          cohort: cohortOfText(hit.title),
          expect: { requiredRefs: [ref] },
          id: questionIdOf(STAFF_FULL, ownerKey, unit, String(index)),
          request: { query },
        },
        {
          account: ownerKey,
          class: STAFF_SUGGESTIONS,
          cohort: ORDINARY,
          expect: { returned: { atLeast: 1 } },
          id: questionIdOf(STAFF_SUGGESTIONS, ownerKey, unit, String(index)),
          request: { query: firstWord(hit.title) },
        },
      );
      // What the owner is answered for this title and the caller may not see: records of units it never found.
      const ownerAnswer = yield* staffHits(target, owner.session, query);
      for (const caller of restricted) {
        const callerKey = caller.account.key;
        const forbiddenRefs = ownerAnswer
          .filter((answered) => !caller.units.has(unitOf(answered.ref)))
          .slice(0, 24)
          .map(({ ref: hidden }) => bareRef(hidden));
        const visible = caller.units.has(unitOf(ref));
        if (visible || forbiddenRefs.length > 0) {
          const requiredRefs = visible ? [ref] : [];
          questions.push(
            {
              account: callerKey,
              class: STAFF_FULL,
              cohort: RESTRICTED,
              expect: { forbiddenRefs, requiredRefs },
              id: questionIdOf(STAFF_FULL, callerKey, unit, String(index)),
              request: { query },
            },
            {
              account: callerKey,
              class: STAFF_SUGGESTIONS,
              cohort: RESTRICTED,
              expect: { forbiddenRefs, returned: { atLeast: requiredRefs.length } },
              id: questionIdOf(STAFF_SUGGESTIONS, callerKey, unit, String(index)),
              request: { query: firstWord(hit.title) },
            },
          );
        }
      }
    }
    // Only a record whose owner opens it in the Shell's record view has a Shell resource read to open.
    const recordViews = [...titled.values()].filter(({ opens }) => opens?.kind === 'record-view');
    const opened = sample(recordViews, options.seed + 1, 6, ({ ref }) => ref.resourceId).map(
      (hit, index): CapacityQuestionJson => ({
        account: ownerKey,
        class: OPERATOR,
        cohort: ORDINARY,
        id: questionIdOf('operator.open-hit', unitOf(hit.ref).replaceAll('/', '-'), String(index)),
        operation: { kind: 'open-hit', ref: bareRef(hit.ref) },
      }),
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
      questions: [...questions, ...opened, ...searchOperator],
      staffUnits: byUnit.size,
      units: [...byUnit.keys()].toSorted(),
    };
  });

/** The units a caller finds anything of over every probe. */
const probedUnits = (target: CapacityTarget, session: StaffSession) =>
  Effect.gen(function* units() {
    const seen = new Set<string>();
    for (const probe of PROBES) {
      for (const hit of yield* staffHits(target, session, probe)) {
        seen.add(unitOf(hit.ref));
      }
    }
    return seen;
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
      asker.http,
      HttpClientRequest.post(new URL(`${STOREFRONT_API}/${route}`, asker.target.origin).toString()).pipe(
        HttpClientRequest.bearerToken(bearer),
        HttpClientRequest.setHeader('ontos-channel', 'B2C'),
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
      schema,
    ),
  );

const storefrontQuestions = (
  options: LiveOptions,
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
      if (Option.isSome(listing) && listing.value.state === RESULTS) {
        for (const item of listing.value.items) {
          products.set(item.productId, item.name);
        }
      }
      const full = yield* askStorefront(asker, 'searches', { locale, query: probe }, StorefrontSearchResponseSchema);
      if (Option.isSome(full) && full.value.state === RESULTS) {
        const { categories: categoryGroup, content: contentGroup } = full.value;
        for (const item of categoryGroup.state === 'ready' ? categoryGroup.items : []) {
          categories.set(item.categoryId, item.name);
        }
        for (const item of contentGroup.state === 'ready' ? contentGroup.items : []) {
          contents.set(item.contentId, item.name);
        }
      }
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
  const ownerAccount: StaffAccount = {
    email: options.ownerEmail,
    key: 'owner',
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
        const session = yield* signIn({ email, key: accountKeyOf(email), purpose: `restricted: ${email}'s own role` });
        const units = yield* probedUnits(target, session);
        const account: StaffAccount = {
          email,
          key: accountKeyOf(email),
          purpose: `restricted: the role of ${accountKeyOf(email)}, ${String(units.size)} units`,
        };
        return { account, session: { ...session, account }, units } satisfies StaffCaller;
      }),
  );
  const owner: StaffCaller = { account: ownerAccount, session: ownerSession, units: new Set() };
  const staff = yield* staffQuestions(options, target, owner, restricted);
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
    kept.push(...Option.toArray(yield* keptAtRest(target, clients, dropped, question)));
  }
  const droppedCounts = [...(yield* Ref.get(dropped))].toSorted(([left], [right]) => left.localeCompare(right));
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
    {
      gate: '1,000-Variant Product, 4,000 codes and deep Category chains',
      reason:
        'The live data holds none; seed.mts seeds them run-unique on a capacity tenant and its manifest asks them.',
    },
    ...droppedCounts.map(([reason, count]) => ({
      gate: `${String(count)} questions already fail at rest (${reason})`.slice(0, 200),
      reason: 'One caller alone already gets this answer; the questions stay in the run and fail it until fixed.',
    })),
  ];
  const accounts = [ownerAccount, ...restricted.map(({ account }) => account)].map((account) => ({
    email: account.email,
    key: account.key,
    purpose: account.purpose,
  }));
  const storefrontPins = {
    legalEntityId: client.legalEntityId,
    storefrontAppId: client.storefrontAppId,
    tenantId: client.tenantId,
  };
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
    Effect.mapError((issue) => new CapacityTargetError({ reason: `the built manifest is invalid: ${issue.message}` })),
  );
  yield* fs.writeFileString(options.manifestPath, text);
  const byClass = Map.groupBy(kept, ({ class: asked }) => asked);
  const classCounts = [...byClass].map(([asked, list]) => [asked, String(list.length)].join(' '));
  const restrictedUnits = restricted.map(({ account, units }) => [account.key, String(units.size)].join(' '));
  yield* Console.log(
    [
      `manifest ${manifest.fixtureId}: ${String(kept.length)} of ${String(candidates.length)} questions written`,
      `classes: ${classCounts.join(', ')}`,
      `staff units ${String(staff.staffUnits)} (${staff.units.join(', ')}); restricted ${restrictedUnits.join(', ')}`,
      `storefront: ${String(storefront.products)} Products, ${String(storefront.categories)} Categories, ${String(storefront.contents)} Content units seen`,
      ...droppedCounts.map(([reason, count]) => `fails at rest: ${reason} ×${String(count)}`),
    ].join('\n'),
  );
});

const cli = Command.make(
  'search-capacity-live-manifest',
  {
    accountsPath: Flag.String('accounts').pipe(Flag.withDescription('The DEV account file; read, never printed')),
    categories: Flag.Int('categories').pipe(Flag.withDefault(6)),
    locale: Flag.String('locale').pipe(Flag.withDefault('cs-CZ')),
    manifestPath: Flag.String('out').pipe(Flag.withDescription('Where the manifest is written')),
    origin: Flag.String('origin').pipe(Flag.withDefault('https://ontos.web-revolution.cz')),
    ownerEmail: Flag.String('owner-email').pipe(Flag.withDefault('demo-owner@ontos.web-revolution.cz')),
    perUnit: Flag.Int('per-unit').pipe(Flag.withDefault(3)),
    products: Flag.Int('products').pipe(Flag.withDefault(24)),
    restrictedEmails: Flag.String('restricted').pipe(
      Flag.withDefault(
        'demo-sales@ontos.web-revolution.cz,demo-warehouse@ontos.web-revolution.cz,demo-finance@ontos.web-revolution.cz',
      ),
      Flag.withDescription('Comma-separated staff callers of the same Tenant with restricted roles'),
    ),
    seed: Flag.Int('seed').pipe(Flag.withDefault(1599)),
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
