import { SUGGESTION_LIMIT_MAXIMA } from '../../verticals/commerce-search/src/configuration/policy/effective.ts';
import { Clock, Ref, DateTime, Duration, Effect, Option, Result, Schema } from 'effect';
import type { Scope } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import {
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { CreateProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/create-product-category.ts';
import {
  DISCOVERY_FIELD_GRANT_CHANGE,
  DISCOVERY_LOCALIZED_LABEL_CHANGE,
  GovernDiscoveryAuthorityPayloadSchema,
} from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { RetireProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/retire-product-category.ts';
import { executeCreateProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/create-product-category-action-client.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { executeRetireProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/retire-product-category-action-client.ts';
import {
  ChangeSelectionPayloadSchema,
  CreateContentPayloadSchema,
  CreateVariantPayloadSchema,
  PublishRevisionPayloadSchema,
  SaveRevisionPayloadSchema,
  WithdrawPublicationPayloadSchema,
} from '../../verticals/content/shared/action-contracts.ts';
import {
  executeChangeSelectionWithAuthorization,
  executeCreateContentWithAuthorization,
  executeCreateVariantWithAuthorization,
  executePublishRevisionWithAuthorization,
  executeSaveRevisionWithAuthorization,
  executeWithdrawPublicationWithAuthorization,
} from '../../verticals/content/shared/content-client.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import type { HarnessPhase, HarnessStepError } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import type { StaffSession } from '../search-local/session.mts';
import { createRunProduct, retireRunProduct } from './catalog-run.mts';
import { activateProduct } from '../search-local/storefront-setup.mts';
import { serveTextProducts } from './text-products.mts';
import { SetProductTypePayloadSchema } from '../../verticals/catalog/shared/actions/set-product-type.ts';
import { GovernProductAttributeApplicabilityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-product-attribute-applicability.ts';
import {
  SetProductAttributeValuesPayloadSchema,
  RemoveProductAttributeValuesPayloadSchema,
} from '../../verticals/catalog/shared/actions/attribute-value-mutations.ts';
import { executeSetProductTypeWithAuthorization } from '../../verticals/catalog/src/api/set-product-type-action-client.ts';
import { executeGovernProductAttributeApplicabilityWithAuthorization } from '../../verticals/catalog/src/api/govern-product-attribute-applicability-action-client.ts';
import { executeSetProductAttributeValuesWithAuthorization } from '../../verticals/catalog/src/api/set-product-attribute-values-action-client.ts';
import { executeRemoveProductAttributeValuesWithAuthorization } from '../../verticals/catalog/src/api/remove-product-attribute-values-action-client.ts';
import type { StorefrontClient } from './config.mts';
import { liveConfigurationOwner } from './configuration.mts';
import { leakedIn } from './disclosure.mts';
import { httpStatusField, problemOf } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { GUEST_ROUTES, classifyAnswer, Outcome, newTally, readAnswered } from './outcomes.mts';
import type { AvailabilityTally, GuestRead, GuestRoute } from './outcomes.mts';
import { liveSettingsOwner, readSettingsBaseline, runSettingsChange, saveLayer } from './settings.mts';
import type { SettingsChange, SettingsInput } from './settings.mts';
import { check, record } from './report.mts';
import type { ProofRecorder, ProofFields, ProofPhase, ProofVerdict } from './report.mts';
import { OWNER_ACTOR, STOREFRONT_LOCALE, idempotencyKey, ownerStep, reason, refusalFields } from './seed.mts';
import { CART_BASIS_READ_NEED, CART_SELECTIONS_NEED, emptyPopulation, readImpactBasis } from './axis-seed.mts';
import { escapeHtml, judgeAddress, judgePage, openPage, runGroupLinkChecks } from './links.mts';
import type { PinnedConfig } from './storefront.mts';
import { openGuestReader } from './storefront.mts';

/*
 * The suggestion groups and their limits on DEV (#1644, D-SUGGEST/B): suggestions answer Products, Categories and
 * published Content in separate groups, in the configured order (Products → Categories → Content by default), each
 * cut at its own limit (5/2/2 by default) after disclosure and ranking, and never filled up from another group's
 * unused room. The run seeds three Categories and three published Content pages that share one word of its own
 * (`sada<token>`), so each group has one eligible hit more than its default limit, and asks the Guest suggestions and
 * Full Search for that word: each group must show exactly the first hits of its Full Search group, up to its limit.
 * The Product limit needs more eligible Products than the run publishes; an operator-given word (`--wide-query`)
 * that finds more of them in the Demo storefront proves it, and without one that check is BLOCKED. Everything seeded
 * is retired or withdrawn again, also on a failure or interruption, and the word must then suggest none of it.
 * The limits and order are read from the storefront's effective configuration, never assumed.
 */

const PHASE = 'storefront';
const SEED_PHASE = 'seed' as const;
const CLEANUP_PHASE: ProofPhase = 'cleanup';
/** The harness phase an owner's refusal of a cleanup call is reported in; the check itself is recorded as cleanup. */
const OWNER_CLEANUP_PHASE: HarnessPhase = 'storefront';
const DISABLED = 'suggestions disabled';
const CATALOG = 'catalog';
const CONTENT = 'content';
const CATEGORY_RESOURCE_TYPE = 'commerce.catalog.product-category';
const POLL_INTERVAL = Duration.seconds(1);
const CATEGORY_TITLES = ['Misky', 'Talíře', 'Šálky'] as const;
const CONTENT_TITLES = ['Inspirace', 'Péče', 'Výroba'] as const;
const TENANT_TARGET = { kind: 'TENANT' } as const;

/** The word only this run's suggestion Categories and Content carry; `sada` starts no other run or Demo word. */
export const groupsWord = (token: string) => `sada${token}`;
/** The run-unique Content use a published page is selected for. */
const contentUseKey = (token: string, ordinal: number) => `dev-proof-${token}-${String(ordinal)}`;

const SuggestionGroupSchema = Schema.Literals(['PRODUCTS', 'CATEGORIES', 'CONTENT']);
export type SuggestionGroup = typeof SuggestionGroupSchema.Type;

/** The storefront's effective autocomplete options, as Commerce Search reports them. */
export interface AutocompleteSettings {
  readonly contentText?: boolean;
  readonly enabled: boolean;
  readonly groupOrder: readonly SuggestionGroup[];
  readonly limits: { readonly categories: number; readonly content: number; readonly products: number };
}

export const DEFAULT_AUTOCOMPLETE: AutocompleteSettings = {
  enabled: true,
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  limits: { categories: 2, content: 2, products: 5 },
};

/** What an owner call of this proof may need: HTTP and fresh correlation ids. */
type OwnerCall<A> = Effect.Effect<A, HarnessStepError, HttpClient.HttpClient | SecureRandom.SecureRandom>;

/** A hit the run seeded: its ID and the public name it must be suggested with. */
interface SeededHit {
  readonly id: string;
  readonly name: string;
}

interface SeededCategory extends SeededHit {
  /** Retires the Category again, so no Guest answer names it any more. */
  readonly retire: OwnerCall<unknown>;
}

interface PublishedContent extends SeededHit {
  readonly saveDraft: (title: string) => OwnerCall<unknown>;
  /** Selects the published variant for the run's own use, which makes it public. */
  readonly select: (useKey: string) => OwnerCall<{ readonly unset: OwnerCall<unknown> }>;
  readonly withdraw: OwnerCall<unknown>;
}

/** The owners as this proof uses them: Commerce Search settings, Catalog Categories and Content pages. */
export interface SuggestionGroupsOwner {
  readonly createCategory: (name: string, ordinal: number) => OwnerCall<SeededCategory>;
  /** Approves the Categories' labels and grants guest display and matching of their identity and label. */
  readonly discloseCategories: (categories: readonly SeededCategory[]) => OwnerCall<unknown>;
  readonly privateProduct: (
    marker: string,
    word: string,
    cleanups: Cleanup[],
    // Scope: the proof scope removes its Assortment rule at the end of the run, after the cleanup retired the Product.
  ) => Effect.Effect<
    boolean,
    HarnessStepError,
    HttpClient.HttpClient | SecureRandom.SecureRandom | ProofRecorder | Scope.Scope
  >;
  readonly profile: (
    label: string,
    settings: AutocompleteSettings,
    disabled: boolean,
    observe: SettingsChange['observe'],
  ) => ReturnType<typeof runSettingsChange>;
  readonly publishContent: (name: string, ordinal: number, language: string) => OwnerCall<PublishedContent>;
  readonly settings: OwnerCall<AutocompleteSettings>;
}

interface Judgement {
  readonly expected: string;
  readonly fields: ProofFields;
  readonly httpStatus?: number;
  readonly step: string;
  readonly verdict: ProofVerdict;
}

const strict = { onExcessProperty: 'error' } as const;
const suggestionsAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(StorefrontSearchSuggestionsResponseSchema),
  strict,
);
const fullAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResponseSchema), strict);

type SuggestionsPage = Extract<typeof StorefrontSearchSuggestionsResponseSchema.Type, { readonly groups: unknown }>;
type FullPage = Extract<typeof StorefrontSearchResponseSchema.Type, { readonly state: 'results' }>;

/** The strict suggestions of an HTTP 200 answer, or a plain reason why there are none. */
interface SuggestionsReading {
  readonly page?: SuggestionsPage;
  readonly problem: string;
}

const suggestionsOf = (answer: Exchange): SuggestionsReading => {
  if (answer.status !== 200) {
    return { problem: answer.status === null ? 'no answer' : problemOf(answer) };
  }
  return Option.match(suggestionsAnswer(answer.body), {
    onNone: () => ({ problem: 'invalid suggestions answer' }),
    onSome: (decoded) =>
      decoded.state === 'suggestions' ? { page: decoded, problem: '' } : { problem: `suggestions ${decoded.state}` },
  });
};

const fullOf = (answer: Exchange): Option.Option<FullPage> =>
  answer.status === 200
    ? fullAnswer(answer.body).pipe(Option.filter((page): page is FullPage => page.state === 'results'))
    : Option.none();

/** The hits of one suggestion group as (id, name); none when the group is absent. */
const suggestedHits = (page: SuggestionsPage, group: SuggestionGroup): readonly SeededHit[] =>
  page.groups.flatMap((entry) => {
    if (entry.group !== group) {
      return [];
    }
    if (entry.group === 'PRODUCTS') {
      return entry.items.map(({ name, productId }) => ({ id: productId, name }));
    }
    if (entry.group === 'CATEGORIES') {
      return entry.items.map(({ categoryId, name }) => ({ id: categoryId, name }));
    }
    return entry.items.map(({ contentId, name }) => ({ id: contentId, name }));
  });

/** The ready hits of one Full Search group; none when Full Search turned the group off. */
const fullHits = (page: FullPage, group: 'CATEGORIES' | 'CONTENT'): Option.Option<readonly SeededHit[]> => {
  if (group === 'CATEGORIES') {
    return page.categories.state === 'ready'
      ? Option.some(page.categories.items.map(({ categoryId, name }) => ({ id: categoryId, name })))
      : Option.none();
  }
  return page.content.state === 'ready'
    ? Option.some(page.content.items.map(({ contentId, name }) => ({ id: contentId, name })))
    : Option.none();
};

const LIMIT_KEY = { CATEGORIES: 'categories', CONTENT: 'content', PRODUCTS: 'products' } as const;
const limitOf = (settings: AutocompleteSettings, group: SuggestionGroup) => settings.limits[LIMIT_KEY[group]];

const ids = (hits: readonly SeededHit[]) => hits.map(({ id }) => id);
const distinct = (values: readonly string[]) => new Set(values).size === values.length;
const sameList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** How many hits of a group the suggestions must show: its limit, or every eligible hit when fewer. */
const expectedCount = (limit: number, eligible: number) => Math.min(limit, eligible);

export const GROUPS_STEP = 'suggestion groups and their limits';
export const ORDER_STEP = 'suggestion groups come in the configured order, a zero-limit group left out';
export const DEFAULTS_STEP =
  'the storefront suggests with the default limits 5/2/2 in the order Products, Categories, Content';
export const NO_PRODUCT_STEP = 'a word only run Categories and Content carry suggests no Product';
export const groupStep = (group: 'CATEGORIES' | 'CONTENT') =>
  `${group === 'CATEGORIES' ? 'Category' : 'Content'} suggestions are the first Full Search hits, cut at their own limit`;
export const PRODUCT_CAP_STEP = 'Product suggestions stop at their limit, one row per Product, in Full Search order';

/** The configured limits and order against the default of D-SUGGEST/B; another configuration is allowed, not a fault. */
const matchesDefaults = (settings: AutocompleteSettings) =>
  sameList(settings.groupOrder, DEFAULT_AUTOCOMPLETE.groupOrder) &&
  settings.limits.products === 5 &&
  settings.limits.categories === 2 &&
  settings.limits.content === 2;

/**
 * One optional group against the run's seeded hits and the same word's Full Search: exactly the first
 * `min(limit, seeded)` Full Search hits, all of them the run's own with their seeded names, each once. A limit not
 * below the seeded count shows no cut and is BLOCKED; a Full Search group turned off hides which hits are eligible.
 */
const judgeOptionalGroup = (
  group: 'CATEGORIES' | 'CONTENT',
  settings: AutocompleteSettings,
  page: SuggestionsPage,
  full: Option.Option<FullPage>,
  seeded: readonly SeededHit[],
  httpStatus: number,
): Judgement => {
  const step = groupStep(group);
  const limit = limitOf(settings, group);
  const suggested = suggestedHits(page, group);
  const present = page.groups.some((entry) => entry.group === group);
  const expected =
    `the first ${String(expectedCount(limit, seeded.length))} of the ${String(seeded.length)} run hits in Full ` +
    `Search order, at the group's own limit ${String(limit)}, each once with its name`;
  const fields: ProofFields = {
    limit,
    seeded: seeded.length,
    suggested: suggested.length,
  };
  if (limit === 0) {
    return {
      expected: 'a zero-limit group left out',
      fields: { ...fields, present },
      httpStatus,
      step,
      verdict: present ? 'FAIL' : 'PASS',
    };
  }
  const names = new Map(seeded.map(({ id, name }) => [id, name]));
  const ownAndNamed = suggested.every(({ id, name }) => names.get(id) === name);
  const fullGroup = full.pipe(Option.flatMap((fullPage) => fullHits(fullPage, group)));
  if (Option.isNone(fullGroup)) {
    return {
      expected: `${expected}; Full Search must answer the ${group} group to show which hits are eligible`,
      fields: { ...fields, fullSearch: Option.isNone(full) ? 'unanswered' : 'disabled' },
      httpStatus,
      step,
      verdict: 'BLOCKED',
    };
  }
  const fullIds = ids(fullGroup.value);
  const everyRunHitEligible =
    fullIds.length === seeded.length && distinct(fullIds) && fullIds.every((id) => names.has(id));
  const firstOfFull = sameList(ids(suggested), fullIds.slice(0, expectedCount(limit, seeded.length)));
  const passes = present && everyRunHitEligible && firstOfFull && ownAndNamed && distinct(ids(suggested));
  const judged = { ...fields, eligible: fullIds.length, firstOfFull, ownAndNamed };
  if (passes && limit >= seeded.length) {
    return {
      expected: `${expected}; a limit below ${String(seeded.length)} to show the cut`,
      fields: judged,
      httpStatus,
      step,
      verdict: 'BLOCKED',
    };
  }
  return { expected, fields: judged, httpStatus, step, verdict: passes ? 'PASS' : 'FAIL' };
};

/** The suggestions and Full Search of the run's group word, judged group by group. */
const judgeGroups = (input: {
  readonly categories: readonly SeededHit[];
  readonly content: readonly SeededHit[];
  readonly full: Exchange;
  readonly settings: AutocompleteSettings;
  readonly suggestions: Exchange;
}): readonly Judgement[] => {
  const { settings } = input;
  const httpStatus = httpStatusField(input.suggestions.status);
  const { page, problem } = suggestionsOf(input.suggestions);
  const steps = [ORDER_STEP, NO_PRODUCT_STEP, groupStep('CATEGORIES'), groupStep('CONTENT')];
  if (page === undefined) {
    // A disabled answer is the storefront's own setting: nothing about the groups can be seen. Anything else fails.
    const verdict: ProofVerdict = problem === DISABLED ? 'BLOCKED' : 'FAIL';
    return steps.map((step) => ({
      expected: 'HTTP 200 suggestions in the strict suggestions shape',
      fields: { problem },
      ...httpStatus,
      step,
      verdict,
    }));
  }
  const status = input.suggestions.status ?? 0;
  const configured = settings.groupOrder.filter((group) => limitOf(settings, group) > 0);
  const answered = page.groups.map(({ group }) => group);
  const products = suggestedHits(page, 'PRODUCTS');
  const full = fullOf(input.full);
  return [
    {
      expected: `groups ${configured.join(',') || 'none'}`,
      fields: { answered: answered.join(',') || 'none', configured: configured.join(',') || 'none' },
      httpStatus: status,
      step: ORDER_STEP,
      verdict: sameList(answered, configured) ? 'PASS' : 'FAIL',
    },
    {
      expected: 'no Product row: unused Product room is never filled from elsewhere',
      fields: { products: products.length },
      httpStatus: status,
      step: NO_PRODUCT_STEP,
      verdict: products.length === 0 ? 'PASS' : 'FAIL',
    },
    judgeOptionalGroup('CATEGORIES', settings, page, full, input.categories, status),
    judgeOptionalGroup('CONTENT', settings, page, full, input.content, status),
  ];
};

/**
 * The Product limit on a word that finds more Products than it: exactly `limit` rows, each Product once, all among
 * the word's Full Search Products and in their order. Too few Products for the word shows no cut and is BLOCKED.
 */
export const judgeProductCap = (input: {
  readonly full: Exchange;
  readonly settings: AutocompleteSettings;
  readonly suggestions: Exchange;
}): Judgement => {
  const limit = input.settings.limits.products;
  const expected = `exactly ${String(limit)} Product rows, each Product once, in the order of the word's Full Search`;
  const httpStatus = httpStatusField(input.suggestions.status);
  const { page, problem } = suggestionsOf(input.suggestions);
  if (page === undefined) {
    return {
      expected,
      fields: { problem },
      ...httpStatus,
      step: PRODUCT_CAP_STEP,
      verdict: problem === DISABLED ? 'BLOCKED' : 'FAIL',
    };
  }
  const full = fullOf(input.full);
  if (Option.isNone(full)) {
    return {
      expected: `${expected}; HTTP 200 Full Search results for the word`,
      fields: { fullSearch: input.full.status === 200 ? 'invalid' : problemOf(input.full) },
      ...httpStatus,
      step: PRODUCT_CAP_STEP,
      verdict: 'FAIL',
    };
  }
  const fullIds = full.value.products.items.map(({ productId }) => productId);
  const suggested = ids(suggestedHits(page, 'PRODUCTS'));
  const positions = suggested.map((id) => fullIds.indexOf(id));
  const fields: ProofFields = { eligible: fullIds.length, limit, suggested: suggested.length };
  if (limit === 0 || (full.value.products.total ?? fullIds.length) <= limit || fullIds.length < limit) {
    return {
      expected: `${expected}; a word with more than ${String(limit)} Products and a Product limit above zero`,
      fields,
      ...httpStatus,
      step: PRODUCT_CAP_STEP,
      verdict: 'BLOCKED',
    };
  }
  const inOrder = positions.every(
    (position, index) => position >= 0 && (index === 0 || position > (positions[index - 1] ?? -1)),
  );
  const passes = suggested.length === limit && distinct(suggested) && distinct(fullIds) && inOrder;
  return {
    expected,
    fields: { ...fields, inOrder },
    ...httpStatus,
    step: PRODUCT_CAP_STEP,
    verdict: passes ? 'PASS' : 'FAIL',
  };
};

/** Whether the suggestions show at least `want` run hits in each optional group: the seeded state has arrived. */
const showsRunHits = (
  answer: Exchange,
  want: { readonly categories: readonly SeededHit[]; readonly content: readonly SeededHit[] },
  counts: { readonly categories: number; readonly content: number },
) => {
  const { page } = suggestionsOf(answer);
  if (page === undefined) {
    return false;
  }
  const run = (group: 'CATEGORIES' | 'CONTENT', seeded: readonly SeededHit[]) => {
    const own = new Set(ids(seeded));
    return suggestedHits(page, group).filter(({ id }) => own.has(id)).length;
  };
  return run('CATEGORIES', want.categories) >= counts.categories && run('CONTENT', want.content) >= counts.content;
};

/** Every value only the seeded hits carry: their identities and their names, never in a Guest answer. */
const seededValues = (seeded: readonly SeededHit[]) => seeded.flatMap(({ id, name }) => [id, name]);

/** Whether a complete suggestions answer names none of the run's hits: what retirement and withdrawal must leave. */
const namesNoRunHit = (answer: Exchange, seeded: readonly SeededHit[]) => {
  const { page } = suggestionsOf(answer);
  const own = new Set(ids(seeded));
  return (
    page !== undefined &&
    leakedIn(answer, seededValues(seeded)).length === 0 &&
    page.groups.every((entry) => ids(suggestedHits(page, entry.group)).every((id) => !own.has(id)))
  );
};

/**
 * The verdict on one complete Full Search answer after cleanup: a turned-off Category or Content group proves
 * nothing and is BLOCKED, while any leaked value still fails.
 */
const fullCleanupVerdict = (answer: Exchange, seeded: readonly SeededHit[]): ProofVerdict => {
  const page = fullOf(answer);
  if (Option.isNone(page)) {
    return 'FAIL';
  }
  if (leakedIn(answer, seededValues(seeded)).length > 0) {
    return 'FAIL';
  }
  const categories = fullHits(page.value, 'CATEGORIES');
  const content = fullHits(page.value, 'CONTENT');
  if (Option.isNone(categories) || Option.isNone(content)) {
    return 'BLOCKED';
  }
  const own = new Set(ids(seeded));
  return [...categories.value, ...content.value].every(({ id }) => !own.has(id)) ? 'PASS' : 'FAIL';
};

const recordJudgement = (judgement: Judgement) => record(check(PHASE, judgement.step, judgement.verdict, judgement));

const suggestionQuestion = (query: string) => ({ locale: STOREFRONT_LOCALE, query });
const fullQuestion = (query: string) => ({ limit: 24, locale: STOREFRONT_LOCALE, query });
const unavailableCount = (tally: AvailabilityTally) => tally.unavailable + tally.undeclared + tally.lost;

/** Asks one Guest route once a second, a 503 waited out, until `done` holds or the bound passes. */
const pollAnswer = (
  read: GuestRead,
  route: GuestRoute,
  question: (query: string) => JsonBody,
  query: string,
  done: (answer: Exchange) => boolean,
  timeout: Duration.Duration,
) =>
  Effect.gen(function* poll() {
    const started = yield* Clock.currentTimeMillis;
    const tally = newTally();
    // Once a second; a bound shorter than two seconds is still asked twice, so a late answer is seen.
    const interval = Math.min(Duration.toMillis(POLL_INTERVAL), Duration.toMillis(timeout) / 2);
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const { answer } = yield* readAnswered(read, route, question(query), timeout, tally);
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      const passes = done(answer);
      if (passes || elapsedMs + interval >= Duration.toMillis(timeout)) {
        return { answer, attempts, elapsedMs, passes, unavailable: unavailableCount(tally) };
      }
      yield* Effect.sleep(Duration.millis(interval));
    }
  });

/** Full Search names exactly the two Content pages the question finds, the title match before the body match. */
const orderedContent = (content: readonly SeededHit[]) => (answer: Exchange) =>
  Option.exists(
    fullOf(answer).pipe(Option.flatMap((page) => fullHits(page, 'CONTENT'))),
    (hits) => hits.length === 2 && hits[0]?.id === content[0]?.id && hits[1]?.id === content[1]?.id,
  );

/**
 * Title before text inside the Category and Content groups (#1640): Category descriptions are not projected, so that
 * half is BLOCKED; `Inspirace <word>` must rank the page titled with it before the page carrying it only in its body,
 * BLOCKED while the storefront searches no Content text.
 */
const groupRelevance = (
  read: GuestRead,
  timeout: Duration.Duration,
  content: readonly SeededHit[],
  settings: AutocompleteSettings,
  word: string,
) =>
  Effect.gen(function* relevance() {
    yield* record(
      check(PHASE, 'full search: Category title before description', 'BLOCKED', {
        expected: 'Catalog Category description source in the group projection (only CATEGORY_TITLE is projected)',
      }),
    );
    const step = 'full search: Content title before body';
    if (settings.contentText !== true) {
      yield* record(check(PHASE, step, 'BLOCKED', { expected: 'CONTENT_TEXT enabled on the storefront' }));
      return;
    }
    const result = yield* pollAnswer(
      read,
      'full',
      fullQuestion,
      `${CONTENT_TITLES[0]} ${word}`,
      orderedContent(content),
      timeout,
    );
    yield* record(
      check(PHASE, step, result.passes ? 'PASS' : 'FAIL', {
        expected: 'the title match followed by the body-only match',
        ...httpStatusField(result.answer.status),
      }),
    );
  });

/** Asks the suggestions once a second, a 503 waited out, until `done` holds or the bound passes. */
const pollSuggestions = (
  read: GuestRead,
  query: string,
  done: (answer: Exchange) => boolean,
  timeout: Duration.Duration,
) => pollAnswer(read, 'suggestions', suggestionQuestion, query, done, timeout);

/** Ends the run's Categories and Content, newest first, each recorded; never fails, also on an interruption. */
/** One way to end what the run seeded, and the step it is recorded as. */
interface Cleanup {
  readonly run: OwnerCall<unknown>;
  readonly step: string;
}

const cleanUp = (cleanups: readonly Cleanup[]) =>
  // Suspended: the list fills while the run seeds, and the cleanup must see all of it.
  Effect.suspend(() =>
    Effect.forEach(cleanups.toReversed(), ({ run, step }) => ownerStep(CLEANUP_PHASE, step, run, () => ({})), {
      discard: true,
    }),
  );

interface SuggestionGroupsInput {
  readonly englishStorefront: boolean;
  readonly owner: SuggestionGroupsOwner;
  readonly read: GuestRead;
  readonly timeout: Duration.Duration;
  readonly token: string;
  /** An operator-given word that finds more published Demo Products than the Product limit. */
  readonly wideQuery: Option.Option<string>;
}

const observed = (available: boolean, passes: boolean): ProofVerdict => {
  if (!available) {
    return 'BLOCKED';
  }
  return passes ? 'PASS' : 'FAIL';
};

const ask = (input: SuggestionGroupsInput, route: (typeof GUEST_ROUTES)[number], query: string) =>
  readAnswered(
    input.read,
    route,
    route === 'suggestions' ? suggestionQuestion(query) : fullQuestion(query),
    input.timeout,
    newTally(),
  ).pipe(Effect.map((result) => result.answer));
const PRIVATE_LABEL = 'ungranted Catalog attribute';

/**
 * Asks one route a word until the freshness bound passes, stopping at the first answer `holds` rejects: what the
 * storefront serves late is caught too, not only what it serves at once.
 */
const holdAnswer = (
  input: SuggestionGroupsInput,
  route: GuestRoute,
  query: string,
  holds: (answer: Exchange) => boolean,
) =>
  pollAnswer(
    input.read,
    route,
    route === 'suggestions' ? suggestionQuestion : fullQuestion,
    query,
    (answer) => !holds(answer),
    input.timeout,
  );

/** One answer to a word that must stay hidden: an available, enabled route, completely empty, the word nowhere. */
const hiddenJudgement = (route: GuestRoute, label: string, query: string, answer: Exchange) => {
  const classified = classifyAnswer(route, answer);
  const full = Option.getOrUndefined(fullOf(answer));
  const unavailable = answer.status === null || answer.status === 503 || answer.status === 504;
  const disabled =
    full?.content.state === 'disabled' ||
    (route === 'suggestions' &&
      (suggestionsOf(answer).problem === DISABLED ||
        suggestionsOf(answer).page?.groups.some(
          (group) => group.group === (label === PRIVATE_LABEL ? 'PRODUCTS' : 'CONTENT'),
        ) === false));
  const clean = leakedIn(answer, [query]).length === 0;
  const empty = classified.outcome === Outcome.NoResults && (route !== 'full' || full?.products.total === 0);
  return {
    fields: { clean, outcome: classified.outcome },
    verdict: clean ? observed(!unavailable && !disabled, empty) : 'FAIL',
  };
};

/** Each (label, word) on every Guest route, all held to the freshness bound at once, recorded in order. */
const probeHidden = (input: SuggestionGroupsInput, words: readonly (readonly [label: string, query: string])[]) =>
  Effect.gen(function* hidden() {
    const asked = words.flatMap(([label, query]) => GUEST_ROUTES.map((route) => ({ label, query, route })));
    const held = yield* Effect.forEach(
      asked,
      (question) =>
        holdAnswer(
          input,
          question.route,
          question.query,
          (answer) => hiddenJudgement(question.route, question.label, question.query, answer).verdict === 'PASS',
        ).pipe(Effect.map((result) => ({ ...question, result }))),
      { concurrency: 'unbounded' },
    );
    for (const { label, query, result, route } of held) {
      const { fields, verdict } = hiddenJudgement(route, label, query, result.answer);
      yield* record(
        check(PHASE, `${label} stays hidden on ${route}`, verdict, {
          expected:
            'an available, enabled route with a complete empty answer and no marker in body or headers, for the whole freshness bound',
          fields: { ...fields, attempts: result.attempts, elapsedMs: Math.round(result.elapsedMs) },
          ...httpStatusField(result.answer.status),
        }),
      );
    }
  });
const contentHits = (route: 'full' | 'suggestions', answer: Exchange) => {
  if (route === 'full') {
    return Option.getOrUndefined(Option.flatMap(fullOf(answer), (page) => fullHits(page, 'CONTENT')));
  }
  const { page } = suggestionsOf(answer);
  return page?.groups.some((entry) => entry.group === 'CONTENT') === true ? suggestedHits(page, 'CONTENT') : undefined;
};

const probeDraft = (input: SuggestionGroupsInput, page: PublishedContent) =>
  Effect.gen(function* draft() {
    const labelled = [
      ['draft', `draft${input.token}`],
      ['koncept', `koncept${input.token}`],
    ] as const;
    const words = labelled.map(([, query]) => query);
    const saved = yield* Effect.option(page.saveDraft(words.join(' ')));
    if (Option.isNone(saved)) {
      yield* record(
        check(PHASE, 'unpublished Content revision', 'BLOCKED', {
          expected: 'Content accepts sequence 2 on published page 1',
        }),
      );
      return;
    }
    // Held to the freshness bound first: a draft the storefront indexes late, or a title it replaces late, fails too.
    yield* probeHidden(input, labelled);
    for (const route of ['full', 'suggestions'] as const) {
      const answer = yield* ask(input, route, page.name);
      const hits = contentHits(route, answer);
      const found = hits?.some((hit) => hit.id === page.id && hit.name === page.name);
      yield* record(
        check(
          PHASE,
          `published title survives draft on ${route}`,
          observed(found !== undefined, found === true && leakedIn(answer, words).length === 0),
          { expected: 'ready Content returns page 1 with its published name, not the draft' },
        ),
      );
    }
  });
const findsEnglish = (page: SeededHit) => (answer: Exchange) =>
  Option.exists(
    fullOf(answer),
    (full) =>
      full.content.state === 'ready' &&
      full.content.items.some(
        (item) => item.contentId === page.id && item.language === 'en' && item.name === page.name,
      ),
  );
const probeEnglish = (input: SuggestionGroupsInput, cleanups: Cleanup[], foreign: SeededHit[]) =>
  Effect.gen(function* english() {
    const word = groupsWord(input.token);
    const marker = `english${input.token}`;
    const control = 'English Full Search finds the English-only page';
    const expected = '--english-storefront and a publicly searchable selected English page';
    const exclusions = (['full', 'suggestions'] as const).flatMap((route) =>
      [word, marker].map((query) => ({
        query,
        route,
        step: `cs ${route} excludes English-only page by ${query === word ? 'shared word' : 'unique word'}`,
      })),
    );
    const blockExclusions = Effect.forEach(
      exclusions,
      ({ step }) => record(check(PHASE, step, 'BLOCKED', { expected })),
      { discard: true },
    );
    const cannotPublish = Effect.gen(function* missing() {
      yield* record(
        check(PHASE, 'English-only publication', input.englishStorefront ? 'FAIL' : 'BLOCKED', { expected }),
      );
      yield* record(check(PHASE, control, 'BLOCKED', { expected }));
      yield* blockExclusions;
    });
    if (!input.englishStorefront) {
      yield* cannotPublish;
      return;
    }
    const created = yield* Effect.option(input.owner.publishContent(`${marker} ${word}`, 3, 'en'));
    if (Option.isNone(created)) {
      yield* cannotPublish;
      return;
    }
    const page = created.value;
    cleanups.push({ run: page.withdraw, step: 'withdraw English-only page' });
    foreign.push(page);
    const selected = yield* Effect.option(page.select(contentUseKey(input.token, 3)));
    if (Option.isNone(selected)) {
      yield* cannotPublish;
      return;
    }
    cleanups.push({ run: selected.value.unset, step: 'unset English-only selection' });
    const found = yield* pollAnswer(
      input.read,
      'full',
      (query) => ({ ...fullQuestion(query), locale: 'en' }),
      marker,
      findsEnglish(page),
      input.timeout,
    );
    yield* record(
      check(PHASE, control, found.passes ? 'PASS' : 'FAIL', {
        expected,
        fields: { attempts: found.attempts },
        ...httpStatusField(found.answer.status),
      }),
    );
    if (!found.passes) {
      yield* blockExclusions;
      return;
    }
    const verdictOf = (route: 'full' | 'suggestions', answer: Exchange) => {
      const leaks = leakedIn(answer, [page.id, marker]).length > 0;
      return observed(leaks || contentHits(route, answer) !== undefined, !leaks);
    };
    // Held to the freshness bound: a page the storefront indexes late in the wrong language fails too.
    const held = yield* Effect.forEach(
      exclusions,
      ({ query, route, step }) =>
        holdAnswer(input, route, query, (answer) => verdictOf(route, answer) === 'PASS').pipe(
          Effect.map((result) => ({ result, route, step })),
        ),
      { concurrency: 'unbounded' },
    );
    for (const { result, route, step } of held) {
      yield* record(
        check(PHASE, step, verdictOf(route, result.answer), {
          expected: 'enabled Czech Content group without the untranslated id or title, for the whole freshness bound',
          fields: { attempts: result.attempts, elapsedMs: Math.round(result.elapsedMs) },
          ...httpStatusField(result.answer.status),
        }),
      );
    }
  });
interface StoredLink {
  readonly kind: 'category' | 'content';
  readonly name: string;
  readonly url: URL;
}
/** The run's Category and article links from Full Search that open their own page now, to be opened again later. */
const rememberLinks = (answer: Exchange, seeded: SeededHit[]) =>
  Effect.gen(function* remember() {
    const page = Option.getOrUndefined(fullOf(answer));
    const links: StoredLink[] = [];
    const originals = new Map(seeded.map((hit) => [hit.id, hit]));
    for (const kind of ['category', 'content'] as const) {
      const group = kind === 'category' ? page?.categories : page?.content;
      if (group?.state !== 'ready') {
        continue;
      }
      for (const item of group.items) {
        const id = 'categoryId' in item ? item.categoryId : item.contentId;
        const original = originals.get(id);
        if (!original) {
          continue;
        }
        const target = { id, kind, link: item.link ?? null, name: original.name, source: 'full search' };
        const { url } = judgeAddress(target);
        // Only a link that opens its record now can show that withdrawal closes it.
        if (url && judgePage(target, yield* openPage(url)).verdict === 'PASS') {
          links.push({ kind, name: original.name, url });
        }
      }
    }
    return links;
  });
const reopenLinks = (links: StoredLink[]) =>
  Effect.gen(function* reopen() {
    for (const kind of ['category', 'content'] as const) {
      if (!links.some((link) => link.kind === kind)) {
        yield* record(
          check(CLEANUP_PHASE, `former ${kind} link masks withdrawn record`, 'BLOCKED', {
            expected: `an available https ${kind} link that opened its record before withdrawal`,
          }),
        );
      }
    }
    for (const link of links) {
      const answer = yield* openPage(link.url);
      const masked =
        (answer.status === 404 || answer.status === 410) &&
        !leakedIn(answer, [link.name, escapeHtml(link.name)]).some((member) => member === 'hidden-value');
      yield* record(
        check(
          CLEANUP_PHASE,
          `former ${link.kind} link masks withdrawn record`,
          observed(answer.status !== null, masked),
          { expected: 'storefront returns 404 or 410 without the old name', ...httpStatusField(answer.status) },
        ),
      );
    }
  });

const custom: AutocompleteSettings = {
  enabled: true,
  groupOrder: ['CONTENT', 'PRODUCTS', 'CATEGORIES'],
  limits: { categories: 0, content: 1, products: 3 },
};
const MAX_PROFILE = 'maximum suggestion limits';
const ABOVE_MAX = 'above maximum Product limit';
const maximum = { ...custom, limits: SUGGESTION_LIMIT_MAXIMA };
/**
 * The maximum profile served at once: the wide word must first have at least each group's maximum of distinct Full
 * Search hits (BLOCKED otherwise, with the counts), then one suggestion answer must name all three groups in the
 * configured order, each exactly its first Full Search hits up to the maximum, nothing cut short.
 */
const maximumAnswer = (input: SuggestionGroupsInput) =>
  Effect.gen(function* maxima() {
    const step = 'all three groups served together at their maxima in configured order';
    const expected = `--wide-query with at least ${String(SUGGESTION_LIMIT_MAXIMA.products)} distinct Full Search Products, Categories and articles each, all suggested together in order`;
    const result = (verdict: ProofVerdict, fields: ProofFields = {}): Judgement => ({
      expected,
      fields,
      step,
      verdict,
    });
    if (Option.isNone(input.wideQuery)) {
      return result('BLOCKED');
    }
    const query = input.wideQuery.value;
    const full = Option.getOrUndefined(fullOf(yield* ask(input, 'full', query)));
    if (!full) {
      return result('FAIL', { fullSearch: 'no results answer' });
    }
    const groups = {
      CATEGORIES: ids(Option.getOrElse(fullHits(full, 'CATEGORIES'), () => [])),
      CONTENT: ids(Option.getOrElse(fullHits(full, 'CONTENT'), () => [])),
      PRODUCTS: full.products.items.map((row) => row.productId),
    };
    const counts = {
      categories: groups.CATEGORIES.length,
      content: groups.CONTENT.length,
      products: groups.PRODUCTS.length,
    };
    if (maximum.groupOrder.some((group) => groups[group].length < limitOf(maximum, group))) {
      return result('BLOCKED', counts);
    }
    const { page } = suggestionsOf(yield* ask(input, 'suggestions', query));
    if (
      !page ||
      !sameList(
        page.groups.map((g) => g.group),
        maximum.groupOrder,
      )
    ) {
      return result('FAIL', counts);
    }
    const exact = maximum.groupOrder.every((group) => {
      const rows = groups[group];
      return distinct(rows) && sameList(rows.slice(0, limitOf(maximum, group)), ids(suggestedHits(page, group)));
    });
    return result(exact ? 'PASS' : 'FAIL', counts);
  });
const AUTOCOMPLETE_OFF = 'autocomplete off';
const offAnswers = (input: SuggestionGroupsInput, products: readonly string[]) =>
  Effect.gen(function* off() {
    const suggestions = yield* ask(input, 'suggestions', groupsWord(input.token));
    const full = Option.isSome(input.wideQuery)
      ? Option.getOrUndefined(fullOf(yield* ask(input, 'full', input.wideQuery.value)))
      : undefined;
    const current = full?.products.items.map((row) => row.productId) ?? [];
    return [
      {
        expected: 'explicit disabled answer, not ready-empty',
        fields: {},
        step: 'suggestions report disabled',
        verdict: suggestionsOf(suggestions).problem === DISABLED ? 'PASS' : 'FAIL',
      },
      {
        expected: '--wide-query with the same nonempty Full Search Product page as before',
        fields: { count: current.length },
        step: 'Full Search Products stay on',
        verdict: observed(products.length > 0, sameList(products, current)),
      },
    ] satisfies Judgement[];
  });
const profileAnswers = (
  input: SuggestionGroupsInput,
  settings: AutocompleteSettings,
  disabled: boolean,
  categories: SeededHit[],
  content: SeededHit[],
) =>
  Effect.gen(function* observations() {
    const word = groupsWord(input.token);
    const full = yield* ask(input, 'full', word);
    const suggestions = yield* ask(input, 'suggestions', word);
    const checks = judgeGroups({ categories, content, full, settings, suggestions });
    if (disabled) {
      const page = Option.getOrUndefined(fullOf(full));
      const retained = suggestionsOf(suggestions).page;
      const hits = retained ? suggestedHits(retained, 'CONTENT') : [];
      return [
        {
          expected: 'explicit disabled Content state',
          fields: { state: page?.content.state ?? 'absent' },
          step: 'Full Search Content is disabled, not ready-empty',
          verdict: page?.content.state === 'disabled' ? 'PASS' : 'FAIL',
        },
        {
          expected: 'one published Content suggestion',
          fields: { count: hits.length },
          step: 'Content suggestions stay on independently',
          verdict: hits.length === 1 && content.some((hit) => hit.id === hits[0]?.id) ? 'PASS' : 'FAIL',
        },
      ] satisfies Judgement[];
    }
    const cap = Option.isSome(input.wideQuery)
      ? judgeProductCap({
          full: yield* ask(input, 'full', input.wideQuery.value),
          settings,
          suggestions: yield* ask(input, 'suggestions', input.wideQuery.value),
        })
      : ({
          expected: '--wide-query with more Products than the configured cap',
          fields: {},
          step: PRODUCT_CAP_STEP,
          verdict: 'BLOCKED',
        } as const);
    return [...checks, cap];
  });
const summarizeProfile = (judgments: readonly Judgement[]) => {
  const failures = judgments.filter((j) => j.verdict === 'FAIL').length;
  return { fields: { failures }, matches: failures === 0 && judgments.some((j) => j.verdict === 'PASS') };
};
const probeProfiles = (
  input: SuggestionGroupsInput,
  original: AutocompleteSettings,
  categories: SeededHit[],
  content: SeededHit[],
) =>
  Effect.gen(function* profiles() {
    const variants: [string, AutocompleteSettings, boolean][] = [];
    if (!matchesDefaults(original)) {
      variants.push([DEFAULTS_STEP, DEFAULT_AUTOCOMPLETE, false]);
    }
    variants.push(
      ['Content first 3/0/1', custom, false],
      ['disable Content suggestions', { ...custom, limits: { categories: 2, content: 0, products: 3 } }, false],
      ['disable Full Search Content', custom, true],
      [AUTOCOMPLETE_OFF, { ...custom, enabled: false }, false],
      [MAX_PROFILE, maximum, false],
      [ABOVE_MAX, { ...maximum, limits: { ...maximum.limits, products: maximum.limits.products + 1 } }, false],
    );
    for (const [label, settings, disabled] of variants) {
      const products =
        !settings.enabled && Option.isSome(input.wideQuery)
          ? (Option.getOrUndefined(fullOf(yield* ask(input, 'full', input.wideQuery.value)))?.products.items.map(
              (row) => row.productId,
            ) ?? [])
          : [];
      let latest: readonly Judgement[] = [];
      const observe: SettingsChange['observe'] = (expected) =>
        Effect.gen(function* see() {
          const changed = expected === 'changed';
          const ordinary =
            changed && !settings.enabled
              ? yield* offAnswers(input, products)
              : yield* profileAnswers(input, changed ? settings : original, changed && disabled, categories, content);
          const judgments = changed && label === MAX_PROFILE ? [...ordinary, yield* maximumAnswer(input)] : ordinary;
          if (changed) {
            latest = judgments;
          }
          return summarizeProfile(judgments);
        });
      yield* input.owner.profile(label, settings, disabled, observe);
      if (latest.length === 0 && label !== ABOVE_MAX) {
        yield* record(
          check('configuration', label, 'BLOCKED', {
            expected: 'reproducible active storefront layer, no pending draft, authorized activation',
          }),
        );
      }
      if (label === DEFAULTS_STEP && latest.length > 0) {
        yield* record(
          check(
            'configuration',
            label,
            observed(
              latest.every((row) => row.verdict !== 'BLOCKED'),
              summarizeProfile(latest).matches,
            ),
            { expected: 'served default groups and a --wide-query with more than five Products' },
          ),
        );
      }
      for (const judgment of latest) {
        yield* record(check('configuration', `${label}: ${judgment.step}`, judgment.verdict, judgment));
      }
    }
  });

const probeAttribute = (input: SuggestionGroupsInput, cleanups: Cleanup[], full: Exchange, suggestions: Exchange) =>
  Effect.gen(function* attribute() {
    const marker = `skryty${input.token}`;
    const word = groupsWord(input.token);
    const listing = yield* ask(input, 'listing', word);
    const ready = yield* Effect.option(input.owner.privateProduct(marker, word, cleanups));
    if (!Option.getOrElse(ready, () => false)) {
      yield* record(
        check(PHASE, PRIVATE_LABEL, 'BLOCKED', {
          expected:
            "--private-product-type with its Product-level TEXT --private-attribute (no MATCH grant), Cart's impact basis of an empty open-selection population and a served probe Product",
        }),
      );
      return;
    }
    yield* probeHidden(input, [[PRIVATE_LABEL, marker]]);
    const before = { full, listing, suggestions };
    for (const route of GUEST_ROUTES) {
      const after = yield* ask(input, route, word);
      const initial = classifyAnswer(route, before[route]);
      const current = classifyAnswer(route, after);
      const complete =
        route === 'suggestions'
          ? initial.outcome === Outcome.Results
          : initial.fields['total'] === 0 && initial.fields['items'] === 0;
      const same =
        initial.outcome === current.outcome &&
        ['total', 'items', 'categories', 'content'].every((key) => initial.fields[key] === current.fields[key]);
      const clean = leakedIn(after, [marker]).length === 0;
      yield* record(
        check(PHASE, `private field leaves shared totals unchanged on ${route}`, observed(complete, same && clean), {
          expected: 'same shared-word totals as before, without private text in body or headers',
        }),
      );
    }
  });

/** Seeds the run's groups, judges them, then always retires and withdraws them and checks they are gone. */
export const runSuggestionGroups = (input: SuggestionGroupsInput) =>
  Effect.gen(function* suggestionGroups() {
    const { owner, read, timeout } = input;
    const settings = yield* Effect.matchEffect(owner.settings, {
      onFailure: () =>
        record(
          check(PHASE, GROUPS_STEP, 'BLOCKED', {
            expected: 'the effective autocomplete configuration of the storefront, read as demo-owner',
          }),
        ).pipe(Effect.as(Option.none<AutocompleteSettings>())),
      onSuccess: (value) => Effect.succeed(Option.some(value)),
    });
    if (Option.isNone(settings)) {
      return;
    }
    if (settings.value.enabled && matchesDefaults(settings.value)) {
      yield* record(
        check(PHASE, DEFAULTS_STEP, 'PASS', {
          expected: 'no storefront or tenant setting overriding the autocomplete defaults',
          fields: {
            categories: settings.value.limits.categories,
            content: settings.value.limits.content,
            order: settings.value.groupOrder.join(','),
            products: settings.value.limits.products,
          },
        }),
      );
    }
    if (!settings.value.enabled) {
      yield* record(
        check(PHASE, GROUPS_STEP, 'BLOCKED', {
          expected: 'autocomplete turned on for the storefront',
          fields: { autocompleteEnabled: false },
        }),
      );
      return;
    }
    const word = groupsWord(input.token);
    const cleanups: Cleanup[] = [];
    const categories: SeededCategory[] = [];
    const content: PublishedContent[] = [];
    const links: StoredLink[] = [];
    const foreign: SeededHit[] = [];
    const seedAndJudge = Effect.gen(function* seedAndJudgeGroups() {
      for (const [ordinal, title] of CATEGORY_TITLES.entries()) {
        const name = `${title} ${word}`;
        const created = yield* ownerStep(
          SEED_PHASE,
          `create suggestion category "${name}"`,
          owner.createCategory(name, ordinal),
          ({ id }) => ({ resourceId: id }),
        );
        if (Option.isSome(created)) {
          categories.push(created.value);
          cleanups.push({ run: created.value.retire, step: `retire suggestion category "${name}"` });
        }
      }
      const disclosed =
        categories.length === CATEGORY_TITLES.length
          ? yield* ownerStep(
              SEED_PHASE,
              'approve and grant guest display and matching of the suggestion categories',
              owner.discloseCategories(categories),
              () => ({ categories: categories.length }),
            )
          : Option.none();
      for (const [ordinal, title] of CONTENT_TITLES.entries()) {
        const name = `${title} ${word}`;
        const published = yield* ownerStep(
          SEED_PHASE,
          `publish suggestion content "${name}"`,
          owner.publishContent(name, ordinal, STOREFRONT_LOCALE),
          ({ id }) => ({ contentId: id }),
        );
        if (Option.isNone(published)) {
          continue;
        }
        cleanups.push({ run: published.value.withdraw, step: `withdraw suggestion content "${name}"` });
        const useKey = contentUseKey(input.token, ordinal);
        const selected = yield* ownerStep(
          SEED_PHASE,
          `select suggestion content "${name}" for use ${useKey}`,
          published.value.select(useKey),
          () => ({ useKey }),
        );
        if (Option.isSome(selected)) {
          content.push(published.value);
          cleanups.push({ run: selected.value.unset, step: `unset the selection of use ${useKey}` });
        }
      }
      if (Option.isNone(disclosed) || content.length !== CONTENT_TITLES.length) {
        yield* record(
          check(PHASE, GROUPS_STEP, 'BLOCKED', {
            expected: `${String(CATEGORY_TITLES.length)} disclosed run Categories and ${String(CONTENT_TITLES.length)} published run Content pages`,
            fields: { categories: Option.isSome(disclosed) ? categories.length : 0, content: content.length },
          }),
        );
        return;
      }
      const want = {
        categories: expectedCount(settings.value.limits.categories, categories.length),
        content: expectedCount(settings.value.limits.content, content.length),
      };
      const arrived = yield* pollSuggestions(
        read,
        word,
        (answer) => showsRunHits(answer, { categories, content }, want),
        timeout,
      );
      yield* record(
        check(
          PHASE,
          `suggestions name the run Categories and Content for "${word}"`,
          arrived.passes ? 'PASS' : 'FAIL',
          {
            expected: `${String(want.categories)} run Categories and ${String(want.content)} run Content pages within the freshness bound`,
            fields: {
              attempts: arrived.attempts,
              elapsedMs: Math.round(arrived.elapsedMs),
              unavailable: arrived.unavailable,
            },
            ...httpStatusField(arrived.answer.status),
          },
        ),
      );
      const { answer: full } = yield* readAnswered(read, 'full', fullQuestion(word), timeout, newTally());
      for (const judgement of judgeGroups({
        categories,
        content,
        full,
        settings: settings.value,
        suggestions: arrived.answer,
      })) {
        yield* recordJudgement(judgement);
      }
      links.push(...(yield* rememberLinks(full, [...categories, ...content])));
      yield* runGroupLinkChecks(full);
      yield* groupRelevance(read, timeout, content, settings.value, word);
      yield* probeEnglish(input, cleanups, foreign);
      yield* probeAttribute(input, cleanups, full, arrived.answer);
      yield* probeProfiles(input, settings.value, categories, content);
      if (content[0]) {
        yield* probeDraft(input, content[0]);
      }
    });
    yield* seedAndJudge.pipe(Effect.ensuring(cleanUp(cleanups)));
    yield* reopenLinks(links);
    const seeded = [...categories, ...content, ...foreign];
    if (seeded.length > 0) {
      const cleared = yield* pollSuggestions(read, word, (answer) => namesNoRunHit(answer, seeded), timeout);
      yield* record(
        check(
          CLEANUP_PHASE,
          `retired run Categories and withdrawn run Content leave the suggestions for "${word}"`,
          cleared.passes ? 'PASS' : 'FAIL',
          {
            expected: 'an HTTP 200 suggestions answer naming none of them within the freshness bound',
            fields: {
              attempts: cleared.attempts,
              elapsedMs: Math.round(cleared.elapsedMs),
              unavailable: cleared.unavailable,
            },
            ...httpStatusField(cleared.answer.status),
          },
        ),
      );
      const fullCleared = yield* pollAnswer(
        read,
        'full',
        fullQuestion,
        word,
        (answer) => fullCleanupVerdict(answer, seeded) !== 'FAIL',
        timeout,
      );
      yield* record(
        check(
          CLEANUP_PHASE,
          `retired run Categories and withdrawn run Content leave Full Search for "${word}"`,
          fullCleanupVerdict(fullCleared.answer, seeded),
          {
            expected:
              'an HTTP 200 Full Search answer naming none of them in its ready Category and Content groups; a disabled group is BLOCKED',
            fields: {
              attempts: fullCleared.attempts,
              elapsedMs: Math.round(fullCleared.elapsedMs),
              unavailable: fullCleared.unavailable,
            },
            ...httpStatusField(fullCleared.answer.status),
          },
        ),
      );
    }
    if (Option.isNone(input.wideQuery)) {
      yield* record(
        check(PHASE, PRODUCT_CAP_STEP, 'BLOCKED', {
          expected: 'a --wide-query word that finds more published Demo Products than the Product limit',
        }),
      );
      return;
    }
    const tally = newTally();
    const { answer: suggestions } = yield* readAnswered(
      read,
      'suggestions',
      suggestionQuestion(input.wideQuery.value),
      timeout,
      tally,
    );
    const { answer: full } = yield* readAnswered(read, 'full', fullQuestion(input.wideQuery.value), timeout, tally);
    yield* recordJudgement(judgeProductCap({ full, settings: settings.value, suggestions }));
  });

/** demo-owner's session and the run, which every live owner call is made with. */
interface LiveContext {
  readonly run: { readonly runId: string };
  readonly session: StaffSession;
}

const mismatch = (step: string) => stepFailed(SEED_PHASE, step, 'the run receipt', 'mismatched receipt');

/** A one-paragraph page: its title and the text of its body. */
const pageDocument = (title: string, body: string) => ({
  blocks: [{ blockId: 'body', spans: [{ text: body, type: 'text' }], type: 'paragraph' }],
  title,
});
/** The first title word only in the second page’s body, so Full Search can rank title before body (#1640). */
const pageBody = (ordinal: number) => (ordinal === 1 ? CONTENT_TITLES[0] : 'Stránka');

const ownerCall = (context: LiveContext, audience: string, step: string) => ({
  audience,
  idempotencyKey: idempotencyKey(context.run, step),
  phase: SEED_PHASE,
  session: context.session,
  step,
});

const cleanupCall = (context: LiveContext, audience: string, step: string) => ({
  ...ownerCall(context, audience, step),
  phase: OWNER_CLEANUP_PHASE,
});

const retireCategory = (
  context: LiveContext,
  categoryRef: (typeof RetireProductCategoryPayloadSchema.Type)['categoryRef'],
  revision: number,
  step: string,
) =>
  governedAction({
    ...cleanupCall(context, CATALOG, step),
    candidate: { categoryRef, expectedRevision: revision, reason: reason(context.run) },
    execute: executeRetireProductCategoryWithAuthorization,
    schema: RetireProductCategoryPayloadSchema,
  }).pipe(
    Effect.filterOrFail(
      (retired) => retired.category.lifecycle === 'RETIRED',
      () => stepFailed(OWNER_CLEANUP_PHASE, step, 'a RETIRED Category', 'still active'),
    ),
  );

const createCategory = (context: LiveContext, name: string, ordinal: number): OwnerCall<SeededCategory> => {
  const step = `suggestion category ${String(ordinal)}`;
  return governedAction({
    ...ownerCall(context, CATALOG, step),
    candidate: { name, reason: reason(context.run) },
    execute: executeCreateProductCategoryWithAuthorization,
    schema: CreateProductCategoryPayloadSchema,
  }).pipe(
    Effect.filterOrFail(
      ({ category, changed }) =>
        changed &&
        category.categoryRef.tenantId === context.session.tenantId &&
        category.name === name &&
        category.lifecycle === 'ACTIVE' &&
        category.revision === 1,
      () => mismatch(step),
    ),
    Effect.map(({ category }) => ({
      id: category.categoryRef.resourceId,
      name,
      retire: retireCategory(context, category.categoryRef, category.revision, `${step} retire`),
    })),
  );
};

/** The Category field a guest grant is for: its identity, or its label in the storefront language. */
type CategoryField =
  | { readonly field: 'CATEGORY_IDENTITY' }
  | { readonly field: 'CATEGORY_LABEL'; readonly language: string };

interface GrantInput {
  readonly effectiveFrom: string;
  readonly field: CategoryField;
  readonly resourceId: string;
  readonly runId: string;
  readonly tenantId: string;
  readonly use: 'DISPLAY' | 'MATCH';
}

const categoryGrant = ({ effectiveFrom, field, resourceId, runId, tenantId, use }: GrantInput) => ({
  decision: {
    effectiveFrom,
    revision: 1,
    state: 'GRANTED',
    target: { ...field, resourceId, resourceType: CATEGORY_RESOURCE_TYPE, scope: 'B2C_GUEST_DISCOVERY', tenantId },
    use,
  },
  evidenceRefs: [`${OWNER_ACTOR}:${runId}`],
  expectedRevision: 0,
  kind: DISCOVERY_FIELD_GRANT_CHANGE,
});

const categoryLabel = (tenantId: string, { id, name }: SeededHit) => ({
  decision: {
    label: name,
    locale: STOREFRONT_LOCALE,
    resourceId: id,
    resourceType: CATEGORY_RESOURCE_TYPE,
    revision: 1,
    state: 'APPROVED',
    tenantId,
  },
  expectedRevision: 0,
  kind: DISCOVERY_LOCALIZED_LABEL_CHANGE,
});

/** One Catalog governance change: each label approved, identity and label granted for guest display and matching. */
const discloseCategories = (context: LiveContext, categories: readonly SeededHit[]) =>
  Effect.gen(function* disclose() {
    const step = 'suggestion category disclosure';
    const { runId } = context.run;
    const { tenantId } = context.session;
    const effectiveFrom = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    const label: CategoryField = { field: 'CATEGORY_LABEL', language: STOREFRONT_LOCALE };
    const grants = (resourceId: string) => {
      const grant = { effectiveFrom, resourceId, runId, tenantId };
      return [
        categoryGrant({ ...grant, field: { field: 'CATEGORY_IDENTITY' }, use: 'DISPLAY' }),
        categoryGrant({ ...grant, field: label, use: 'DISPLAY' }),
        categoryGrant({ ...grant, field: label, use: 'MATCH' }),
      ];
    };
    const changes = categories.flatMap((category) => [categoryLabel(tenantId, category), ...grants(category.id)]);
    return yield* governedAction({
      ...ownerCall(context, CATALOG, step),
      candidate: { changes, reason: reason(context.run) },
      execute: executeGovernDiscoveryAuthorityWithAuthorization,
      schema: GovernDiscoveryAuthorityPayloadSchema,
    }).pipe(
      Effect.filterOrFail(
        (granted) =>
          granted.changes.length === changes.length && granted.changes.every(({ revision }) => revision === 1),
        () => mismatch(step),
      ),
    );
  });

const contentStepName = (ordinal: number, action: string) => `suggestion content ${String(ordinal)} ${action}`;
const selection = (useKey: string, language: string) => ({ language, target: TENANT_TARGET, use: { useKey } });

const unsetSelection = (context: LiveContext, ordinal: number, useKey: string, language: string) =>
  governedAction({
    ...cleanupCall(context, CONTENT, contentStepName(ordinal, 'unset')),
    candidate: { ...selection(useKey, language), choice: 'UNSET', expectedVersion: 1 },
    execute: executeChangeSelectionWithAuthorization,
    schema: ChangeSelectionPayloadSchema,
  }).pipe(
    Effect.filterOrFail(
      (result) => result.version === 2,
      () => mismatch(contentStepName(ordinal, 'unset')),
    ),
  );

const selectContent = (context: LiveContext, ordinal: number, variantId: string, useKey: string, language: string) =>
  governedAction({
    ...ownerCall(context, CONTENT, contentStepName(ordinal, 'select')),
    candidate: { ...selection(useKey, language), choice: 'VARIANT', expectedVersion: 0, variantId },
    execute: executeChangeSelectionWithAuthorization,
    schema: ChangeSelectionPayloadSchema,
  }).pipe(
    Effect.filterOrFail(
      (selected) => selected.version === 1,
      () => mismatch(contentStepName(ordinal, 'select')),
    ),
    Effect.as({ unset: unsetSelection(context, ordinal, useKey, language) }),
  );

const withdrawContent = (context: LiveContext, ordinal: number, contentId: string, variantId: string) =>
  governedAction({
    ...cleanupCall(context, CONTENT, contentStepName(ordinal, 'withdraw')),
    candidate: { contentId, expectedPublicationVersion: 1, variantId },
    execute: executeWithdrawPublicationWithAuthorization,
    schema: WithdrawPublicationPayloadSchema,
  }).pipe(
    Effect.filterOrFail(
      (withdrawn) => withdrawn.publicationVersion === 2,
      () =>
        stepFailed(
          OWNER_CLEANUP_PHASE,
          contentStepName(ordinal, 'withdraw'),
          'publication version 2',
          'mismatched receipt',
        ),
    ),
  );

/** A Content page in the storefront language: created, given a Tenant variant, saved and published. */
const publishContent = (
  context: LiveContext,
  name: string,
  ordinal: number,
  language: string,
): OwnerCall<PublishedContent> =>
  Effect.gen(function* publish() {
    const created = yield* governedAction({
      ...ownerCall(context, CONTENT, contentStepName(ordinal, 'create')),
      candidate: { internalName: name, kind: 'PAGE' },
      execute: executeCreateContentWithAuthorization,
      schema: CreateContentPayloadSchema,
    });
    if (created.version !== 1) {
      return yield* mismatch(contentStepName(ordinal, 'create'));
    }
    const { contentId } = created;
    const variant = yield* governedAction({
      ...ownerCall(context, CONTENT, contentStepName(ordinal, 'variant')),
      candidate: { contentId, language, scope: TENANT_TARGET },
      execute: executeCreateVariantWithAuthorization,
      schema: CreateVariantPayloadSchema,
    });
    if (variant.contentId !== contentId || variant.publicationVersion !== 0) {
      return yield* mismatch(contentStepName(ordinal, 'variant'));
    }
    const { variantId } = variant;
    const saved = yield* governedAction({
      ...ownerCall(context, CONTENT, contentStepName(ordinal, 'save')),
      candidate: { contentId, document: pageDocument(name, pageBody(ordinal)), variantId },
      execute: executeSaveRevisionWithAuthorization,
      schema: SaveRevisionPayloadSchema,
    });
    if (saved.contentId !== contentId || saved.variantId !== variantId || saved.sequence !== 1) {
      return yield* mismatch(contentStepName(ordinal, 'save'));
    }
    const published = yield* governedAction({
      ...ownerCall(context, CONTENT, contentStepName(ordinal, 'publish')),
      candidate: { contentId, expectedPublicationVersion: 0, revisionId: saved.revisionId, variantId },
      execute: executePublishRevisionWithAuthorization,
      schema: PublishRevisionPayloadSchema,
    });
    if (published.contentId !== contentId || published.variantId !== variantId || published.publicationVersion !== 1) {
      return yield* mismatch(contentStepName(ordinal, 'publish'));
    }
    return {
      id: contentId,
      name,
      saveDraft: (title: string) =>
        governedAction({
          ...ownerCall(context, CONTENT, contentStepName(ordinal, 'draft')),
          candidate: { contentId, document: pageDocument(title, title), variantId },
          execute: executeSaveRevisionWithAuthorization,
          schema: SaveRevisionPayloadSchema,
        }).pipe(
          Effect.filterOrFail(
            (revision) =>
              revision.contentId === contentId && revision.variantId === variantId && revision.sequence === 2,
            () => mismatch(contentStepName(ordinal, 'draft')),
          ),
        ),
      select: (useKey: string) => selectContent(context, ordinal, variantId, useKey, language),
      withdraw: withdrawContent(context, ordinal, contentId, variantId),
    };
  });

const changeProfile = (
  input: SettingsInput,
  label: string,
  settings: AutocompleteSettings,
  disabled: boolean,
  observe: SettingsChange['observe'],
) =>
  Effect.gen(function* change() {
    const baseline = yield* readSettingsBaseline(input, label);
    if (Option.isNone(baseline)) {
      return;
    }
    const { layer } = baseline.value;
    yield* runSettingsChange(input, label, baseline.value, {
      apply: saveLayer(input, {
        ...layer,
        autocompleteEnabled: settings.enabled,
        autocompleteLimits: settings.limits,
        fullSearch: { ...layer.fullSearch, content: !disabled },
        groupOrder: settings.groupOrder,
      }),
      describe: label,
      expectedProblem: label === ABOVE_MAX ? 'UNSUPPORTED_LIMIT' : undefined,
      observe,
      revert: saveLayer(input, layer),
    });
  });
/**
 * The operator's Demo Catalog fixture for the private field (`--private-product-type`, `--private-attribute`): a
 * Product Type and its Product-level TEXT attribute definition without a MATCH grant. The Cart impact basis the type
 * assignment needs comes from Cart's staff read, never from the operator.
 */
export interface PrivateFieldFixture {
  readonly attribute: Option.Option<string>;
  readonly productType: Option.Option<string>;
}

const PRIVATE_BASIS_STEP = 'private Cart impact basis';

/** Cart's current basis for typing the probe Product, or a recorded BLOCKED naming what DEV lacks. */
export const privateImpactBasis = (session: StaffSession, runId: string) =>
  Effect.gen(function* basis() {
    const answered = yield* Effect.result(readImpactBasis({ runId, session }, PRIVATE_BASIS_STEP));
    if (Result.isFailure(answered)) {
      yield* record(
        check(SEED_PHASE, PRIVATE_BASIS_STEP, 'BLOCKED', {
          expected: CART_BASIS_READ_NEED,
          fields: refusalFields(answered.failure),
        }),
      );
      return Option.none<string>();
    }
    if (!emptyPopulation(answered.success)) {
      yield* record(check(SEED_PHASE, PRIVATE_BASIS_STEP, 'BLOCKED', { expected: CART_SELECTIONS_NEED }));
      return Option.none<string>();
    }
    return Option.some(answered.success);
  });

/** A flag the operator gave with a non-blank value. */
const given = (value: Option.Option<string>) => value.pipe(Option.filter((text) => text.trim().length > 0));

const privateProduct = (
  context: LiveContext,
  client: StorefrontClient,
  read: GuestRead,
  timeout: Duration.Duration,
  fixture: PrivateFieldFixture,
  marker: string,
  word: string,
  cleanups: Cleanup[],
) =>
  Effect.gen(function* seedPrivate() {
    const flags = [
      ['--private-product-type', given(fixture.productType)],
      ['--private-attribute', given(fixture.attribute)],
    ] as const;
    const missing = flags.flatMap(([flag, value]) => (Option.isNone(value) ? [flag] : []));
    const [typeId, attributeId] = flags.flatMap(([, value]) => Option.toArray(value));
    if (typeId === undefined || attributeId === undefined) {
      yield* record(check(SEED_PHASE, 'private Catalog fixture inputs', 'BLOCKED', { expected: missing.join(', ') }));
      return false;
    }

    const { session } = context;
    const run = { ...context.run, session };
    const cartBasis = yield* privateImpactBasis(session, run.runId);
    if (Option.isNone(cartBasis)) {
      return false;
    }
    const impactBasis = cartBasis.value;
    const servedBy = `sklo${word.slice(4)}`;
    const revision = yield* Ref.make(0);
    const retire = (id: string) =>
      Effect.flatMap(Ref.get(revision), (current) => retireRunProduct(run, PRIVATE_LABEL, id, current));
    const product = yield* createRunProduct(run, PRIVATE_LABEL, `Sklenice ${servedBy}`, (created) =>
      Effect.gen(function* track() {
        yield* Ref.set(revision, created.revision);
        cleanups.push({
          run: retire(created.productId),
          step: 'retire private attribute Product',
        });
      }),
    );
    const ref = { moduleId: 'commerce.catalog', tenantId: session.tenantId };
    const productRef = { ...ref, resourceId: product.productId, resourceType: 'commerce.catalog.product' };
    const assigned = yield* governedAction({
      ...ownerCall(context, CATALOG, 'assign private type'),
      candidate: {
        expectedProductRevision: product.revision,
        impactBasis,
        nextProductTypeRef: { ...ref, resourceId: typeId, resourceType: 'commerce.catalog.product-type' },
        productRef,
        reason: reason(run),
      },
      execute: executeSetProductTypeWithAuthorization,
      schema: SetProductTypePayloadSchema,
    });
    yield* Ref.set(revision, assigned.revision);
    const evidenceRefs = [`${OWNER_ACTOR}:${run.runId}`];
    const basis = {
      attributeDefinitionRef: {
        ...ref,
        resourceId: attributeId,
        resourceType: 'commerce.catalog.attribute-definition',
      },
      evidenceRefs,
      expectedRevision: null,
      productRef,
      reason: reason(run),
    };
    yield* governedAction({
      ...ownerCall(context, CATALOG, 'enable private attribute'),
      candidate: { ...basis, productLevel: true, variantLevel: false },
      execute: executeGovernProductAttributeApplicabilityWithAuthorization,
      schema: GovernProductAttributeApplicabilityPayloadSchema,
    });
    const value = { ...basis, classification: { evidenceRefs, kind: 'EVIDENCED_CORRECTION', reason: reason(run) } };
    const saved = yield* governedAction({
      ...ownerCall(context, CATALOG, 'set private attribute'),
      candidate: { ...value, values: [{ kind: 'TEXT', text: `${marker} ${word}` }] },
      execute: executeSetProductAttributeValuesWithAuthorization,
      schema: SetProductAttributeValuesPayloadSchema,
    });
    cleanups.push({
      run: governedAction({
        ...cleanupCall(context, CATALOG, 'remove private attribute'),
        candidate: { ...value, expectedRevision: saved.revision },
        execute: executeRemoveProductAttributeValuesWithAuthorization,
        schema: RemoveProductAttributeValuesPayloadSchema,
      }).pipe(
        Effect.filterOrFail(
          (result) =>
            result.state === 'REMOVED' &&
            result.attributeValueSetId === saved.attributeValueSetId &&
            result.revision === saved.revision + 1,
          () => mismatch(PRIVATE_LABEL),
        ),
      ),
      step: 'remove private attribute value',
    });
    if (saved.state !== 'SET' || saved.revision !== 1) {
      return false;
    }
    yield* activateProduct(run, { ...product, revision, step: PRIVATE_LABEL });
    const served = yield* serveTextProducts({ ...run, client, read, runId: `${run.runId}/private`, timeout }, [
      { ...product, key: 'private', revision, servedBy },
    ]);
    return served.has('private');
  });
/** The live owners: demo-owner's session through the owners' governed Actions with run-stable idempotency keys. */
const liveSuggestionGroupsOwner = (
  session: StaffSession,
  runId: string,
  client: StorefrontClient,
  read: GuestRead,
  timeout: Duration.Duration,
  fixture: PrivateFieldFixture,
): SuggestionGroupsOwner => {
  const context: LiveContext = { run: { runId }, session };
  return {
    createCategory: (name, ordinal) => createCategory(context, name, ordinal),
    discloseCategories: (categories) => discloseCategories(context, categories),
    privateProduct: (marker, word, cleanups) =>
      privateProduct(context, client, read, timeout, fixture, marker, word, cleanups),
    profile: (label, settings, disabled, observe) =>
      changeProfile(
        {
          owner: liveSettingsOwner(session, runId, client),
          queries: [],
          read,
          storefrontAppId: client.storefrontAppId,
          tenantId: session.tenantId,
          timeout,
          token: runId,
        },
        label,
        settings,
        disabled,
        observe,
      ),
    publishContent: (name, ordinal, language) => publishContent(context, name, ordinal, language),
    settings: liveConfigurationOwner(session, runId, client.storefrontAppId).current.pipe(
      Effect.map(({ options }) => ({
        contentText: options.fields.some(({ enabled, key }) => enabled && key.kind === 'CONTENT_TEXT'),
        enabled: options.autocompleteEnabled,
        groupOrder: options.groupOrder,
        limits: options.autocompleteLimits,
      })),
    ),
  };
};

interface SuggestionGroupsProofInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: PinnedConfig;
  readonly englishStorefront: boolean;
  readonly privateField: PrivateFieldFixture;
  readonly runId: string;
  readonly timeout: Duration.Duration;
  readonly token: string;
  readonly wideQuery: Option.Option<string>;
}

/** The suggestion groups on the run's Storefront Client's storefront, seeded as demo-owner, asked as a Guest. */
export const runSuggestionGroupsProof = (input: SuggestionGroupsProofInput) =>
  Effect.gen(function* suggestionGroupsProof() {
    const blocked = record(
      check(PHASE, GROUPS_STEP, 'BLOCKED', {
        expected: 'demo-owner signed in and the Demo Storefront Client with a token',
      }),
    );
    if (Option.isNone(input.actor) || Option.isNone(input.config.storefrontClient)) {
      yield* blocked;
      return;
    }
    const client = input.config.storefrontClient.value;
    const guest = yield* openGuestReader(input.config, client);
    if (Option.isNone(guest)) {
      yield* blocked;
      return;
    }
    yield* runSuggestionGroups({
      englishStorefront: input.englishStorefront,
      owner: liveSuggestionGroupsOwner(
        input.actor.value,
        input.runId,
        client,
        guest.value,
        input.timeout,
        input.privateField,
      ),
      read: guest.value,
      timeout: input.timeout,
      token: input.token,
      wideQuery: input.wideQuery,
    });
  });
