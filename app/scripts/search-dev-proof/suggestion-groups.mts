import { Clock, DateTime, Duration, Effect, Option, Schema } from 'effect';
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

import { liveConfigurationOwner } from './configuration.mts';
import { leakedIn } from './disclosure.mts';
import { httpStatusField, problemOf } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { newTally, readAnswered } from './outcomes.mts';
import type { AvailabilityTally, GuestRead } from './outcomes.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofPhase, ProofVerdict } from './report.mts';
import { OWNER_ACTOR, STOREFRONT_LOCALE, idempotencyKey, ownerStep, reason } from './seed.mts';
import { runGroupLinkChecks } from './links.mts';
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
  /** Selects the published variant for the run's own use, which makes it public. */
  readonly select: (useKey: string) => OwnerCall<{ readonly unset: OwnerCall<unknown> }>;
  readonly withdraw: OwnerCall<unknown>;
}

/** The owners as this proof uses them: Commerce Search settings, Catalog Categories and Content pages. */
export interface SuggestionGroupsOwner {
  readonly createCategory: (name: string, ordinal: number) => OwnerCall<SeededCategory>;
  /** Approves the Categories' labels and grants guest display and matching of their identity and label. */
  readonly discloseCategories: (categories: readonly SeededCategory[]) => OwnerCall<unknown>;
  readonly publishContent: (name: string, ordinal: number) => OwnerCall<PublishedContent>;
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
const judgeDefaults = (settings: AutocompleteSettings): Judgement => {
  const isDefault =
    sameList(settings.groupOrder, DEFAULT_AUTOCOMPLETE.groupOrder) &&
    settings.limits.products === DEFAULT_AUTOCOMPLETE.limits.products &&
    settings.limits.categories === DEFAULT_AUTOCOMPLETE.limits.categories &&
    settings.limits.content === DEFAULT_AUTOCOMPLETE.limits.content;
  return {
    expected: 'no storefront or tenant setting overriding the autocomplete defaults (a configured value is allowed)',
    fields: {
      categories: settings.limits.categories,
      content: settings.limits.content,
      order: settings.groupOrder.join(','),
      products: settings.limits.products,
    },
    step: DEFAULTS_STEP,
    verdict: isDefault ? 'PASS' : 'BLOCKED',
  };
};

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
    const verdict: ProofVerdict = problem === 'suggestions disabled' ? 'BLOCKED' : 'FAIL';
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
      verdict: problem === 'suggestions disabled' ? 'BLOCKED' : 'FAIL',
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
  if (limit === 0 || fullIds.length <= limit) {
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
  route: 'full' | 'suggestions',
  question: (query: string) => JsonBody,
  query: string,
  done: (answer: Exchange) => boolean,
  timeout: Duration.Duration,
) =>
  Effect.gen(function* poll() {
    const started = yield* Clock.currentTimeMillis;
    const tally = newTally();
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const { answer } = yield* readAnswered(read, route, question(query), timeout, tally);
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      const passes = done(answer);
      if (passes || elapsedMs + Duration.toMillis(POLL_INTERVAL) >= Duration.toMillis(timeout)) {
        return { answer, attempts, elapsedMs, passes, unavailable: unavailableCount(tally) };
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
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
  readonly owner: SuggestionGroupsOwner;
  readonly read: GuestRead;
  readonly timeout: Duration.Duration;
  readonly token: string;
  /** An operator-given word that finds more published Demo Products than the Product limit. */
  readonly wideQuery: Option.Option<string>;
}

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
    yield* recordJudgement(judgeDefaults(settings.value));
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
    const content: SeededHit[] = [];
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
          owner.publishContent(name, ordinal),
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
          content.push({ id: published.value.id, name: published.value.name });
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
      yield* runGroupLinkChecks(full);
    });
    yield* seedAndJudge.pipe(Effect.ensuring(cleanUp(cleanups)));
    const seeded = [...categories, ...content];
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

/** A one-paragraph page whose title and text are the name the suggestions must show. */
const pageDocument = (title: string) => ({
  blocks: [{ blockId: 'body', spans: [{ text: title, type: 'text' }], type: 'paragraph' }],
  title,
});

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
const selection = (useKey: string) => ({ language: STOREFRONT_LOCALE, target: TENANT_TARGET, use: { useKey } });

const unsetSelection = (context: LiveContext, ordinal: number, useKey: string) =>
  governedAction({
    ...cleanupCall(context, CONTENT, contentStepName(ordinal, 'unset')),
    candidate: { ...selection(useKey), choice: 'UNSET', expectedVersion: 1 },
    execute: executeChangeSelectionWithAuthorization,
    schema: ChangeSelectionPayloadSchema,
  });

const selectContent = (context: LiveContext, ordinal: number, variantId: string, useKey: string) =>
  governedAction({
    ...ownerCall(context, CONTENT, contentStepName(ordinal, 'select')),
    candidate: { ...selection(useKey), choice: 'VARIANT', expectedVersion: 0, variantId },
    execute: executeChangeSelectionWithAuthorization,
    schema: ChangeSelectionPayloadSchema,
  }).pipe(
    Effect.filterOrFail(
      (selected) => selected.version === 1,
      () => mismatch(contentStepName(ordinal, 'select')),
    ),
    Effect.as({ unset: unsetSelection(context, ordinal, useKey) }),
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
const publishContent = (context: LiveContext, name: string, ordinal: number): OwnerCall<PublishedContent> =>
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
      candidate: { contentId, language: STOREFRONT_LOCALE, scope: TENANT_TARGET },
      execute: executeCreateVariantWithAuthorization,
      schema: CreateVariantPayloadSchema,
    });
    if (variant.contentId !== contentId || variant.publicationVersion !== 0) {
      return yield* mismatch(contentStepName(ordinal, 'variant'));
    }
    const { variantId } = variant;
    const saved = yield* governedAction({
      ...ownerCall(context, CONTENT, contentStepName(ordinal, 'save')),
      candidate: { contentId, document: pageDocument(name), variantId },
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
      select: (useKey: string) => selectContent(context, ordinal, variantId, useKey),
      withdraw: withdrawContent(context, ordinal, contentId, variantId),
    };
  });

/** The live owners: demo-owner's session through the owners' governed Actions with run-stable idempotency keys. */
const liveSuggestionGroupsOwner = (
  session: StaffSession,
  runId: string,
  storefrontAppId: string,
): SuggestionGroupsOwner => {
  const context: LiveContext = { run: { runId }, session };
  return {
    createCategory: (name, ordinal) => createCategory(context, name, ordinal),
    discloseCategories: (categories) => discloseCategories(context, categories),
    publishContent: (name, ordinal) => publishContent(context, name, ordinal),
    settings: liveConfigurationOwner(session, runId, storefrontAppId).current.pipe(
      Effect.map(({ options }) => ({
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
      owner: liveSuggestionGroupsOwner(input.actor.value, input.runId, client.storefrontAppId),
      read: guest.value,
      timeout: input.timeout,
      token: input.token,
      wideQuery: input.wideQuery,
    });
  });
