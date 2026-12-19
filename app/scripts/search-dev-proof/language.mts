import { Effect, Option } from 'effect';
import type { Duration } from 'effect';

import type { SearchOptions } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import { httpStatusField } from './http.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { GUEST_ROUTES } from './outcomes.mts';
import { pollPage, questionFor, textMechanisms } from './product-hits.mts';
import type { Judgement, ProductPage } from './product-hits.mts';
import { check, record } from './report.mts';
import type { ProofVerdict } from './report.mts';

/*
 * Czech text on the DEV storefront (#1639): one typo and one word form find the run's own Product, and Search says
 * which. The Product is titled `Dřevěný stůl <word>`: `stůl` is a lexeme of the installed Czech inflection lexicon, so
 * `stolem` is an attested form of it, and `drveny` is `dřevěný` with one letter dropped, inside the one-edit budget of a
 * medium word. Each question also carries the run's word, so only the run Product can answer it. A switch the
 * storefront turned off makes its check BLOCKED, never PASS or FAIL.
 */

const PHASE = 'storefront';

/** The run Product's title: the adjective and the noun the questions bend, and the run's own word. */
export const wordFormProductName = (marker: string) => `Dřevěný stůl ${marker}`;
/** `dřevěný` (folded `dreveny`, 7 letters) with its third letter dropped: one edit. */
export const TYPO_WORD = 'drveny';
/** The instrumental singular of `stůl`, a form the seed lexicon lists for that lexeme. */
export const WORD_FORM = 'stolem';
/** The instrumental singular of `šroubovák`, a lexeme the full Czech data lists and the seed lexicon does not. */
export const FULL_DICTIONARY_FORM = 'šroubovákem';
const MORPHOLOGY = 'MORPHOLOGY';

/** The effective switches of the storefront's active configuration that decide these questions. */
export interface LanguageSwitches {
  readonly mediumTypoBudget: number;
  readonly morphologyEnabled: boolean;
  readonly titleTypo: boolean;
  readonly typoEnabled: boolean;
}

export const languageSwitches = (options: SearchOptions): LanguageSwitches => ({
  mediumTypoBudget: options.typoBudgets.medium,
  morphologyEnabled: options.morphologyEnabled,
  titleTypo: options.fields.some(({ enabled, key, typo }) => key.kind === 'PRODUCT_TITLE' && enabled && typo),
  typoEnabled: options.typoEnabled,
});

export interface LanguageInput {
  readonly marker: string;
  readonly productId: string;
  readonly read: GuestRead;
  /** None when the active configuration could not be read: the questions are then asked and judged as they are. */
  readonly switches: Option.Option<LanguageSwitches>;
  readonly timeout: Duration.Duration;
}

/** The run Product is among the hits, and Search disclosed `mechanism` for it. */
export const judgeMechanism =
  (productId: string, mechanism: string) =>
  (page: ProductPage): Judgement => {
    const hit = page.hits.find((candidate) => candidate.productId === productId);
    const mechanisms = hit === undefined ? [] : textMechanisms(hit);
    return {
      fields: { found: hit !== undefined, hits: page.hits.length, mechanisms: mechanisms.join(',') || 'none' },
      passes: mechanisms.includes(mechanism),
    };
  };

interface LanguageCase {
  readonly blockedBy: Option.Option<string>;
  readonly mechanism: 'MORPHOLOGY' | 'TYPO';
  readonly query: string;
  readonly step: string;
}

/** Why the typo question cannot be judged on this storefront, if it cannot. */
const typoBlocker = (switches: LanguageSwitches): Option.Option<string> => {
  if (!switches.typoEnabled) {
    return Option.some('typo matching is switched off on this storefront');
  }
  if (switches.mediumTypoBudget < 1) {
    return Option.some('the typo budget of a medium word is 0 on this storefront');
  }
  return switches.titleTypo ? Option.none() : Option.some('the Product title takes no typos on this storefront');
};

/** Why the word form question cannot be judged on this storefront, if it cannot. */
const morphologyBlocker = (switches: LanguageSwitches): Option.Option<string> =>
  switches.morphologyEnabled ? Option.none() : Option.some('Czech morphology is switched off on this storefront');

export const languageCases = (input: Pick<LanguageInput, 'marker' | 'switches'>): readonly LanguageCase[] => [
  {
    blockedBy: input.switches.pipe(Option.flatMap(typoBlocker)),
    mechanism: 'TYPO',
    query: `${TYPO_WORD} ${input.marker}`,
    step: `a one-letter typo "${TYPO_WORD}" finds the run Product`,
  },
  {
    blockedBy: input.switches.pipe(Option.flatMap(morphologyBlocker)),
    mechanism: MORPHOLOGY,
    query: `${WORD_FORM} ${input.marker}`,
    step: `the Czech word form "${WORD_FORM}" finds the run Product`,
  },
];

const verdictOf = (passes: boolean): ProofVerdict => (passes ? 'PASS' : 'FAIL');

/** One case on one route: the listing is asked until it answers (the lane may still be catching up), others once. */
const askRoute = (input: LanguageInput, languageCase: LanguageCase, route: GuestRoute) =>
  Effect.gen(function* ask() {
    const outcome = yield* pollPage(
      input.read,
      route,
      questionFor(route, languageCase.query),
      judgeMechanism(input.productId, languageCase.mechanism),
      route === 'listing' ? input.timeout : 'once',
    );
    yield* record(
      check(PHASE, `${route}: ${languageCase.step}`, verdictOf(outcome.passes), {
        expected: `${input.productId} among the hits with a ${languageCase.mechanism} match`,
        fields: { ...outcome.fields, query: languageCase.query },
        ...httpStatusField(outcome.status),
      }),
    );
  });

/** A case whose switch is off is BLOCKED without a question; otherwise it is asked on every route. */
const runCase = (input: LanguageInput, languageCase: LanguageCase) =>
  Option.match(languageCase.blockedBy, {
    onNone: () => Effect.forEach(GUEST_ROUTES, (route) => askRoute(input, languageCase, route), { discard: true }),
    onSome: (reason) =>
      record(
        check(PHASE, languageCase.step, 'BLOCKED', {
          expected: `${languageCase.mechanism} matching switched on for the storefront`,
          fields: { reason },
        }),
      ),
  });

/** The typo, then the word form, each on the listing, the full search and the suggestions. */
export const runLanguageChecks = (input: LanguageInput) =>
  Effect.forEach(languageCases(input), (languageCase) => runCase(input, languageCase), { discard: true });

/**
 * The full Czech dictionary in the serving lane (#1599): the run Product titled `Šroubovák nerezový <word>` (the
 * `PRODUCT_NAME` of `seed.mts`) must be named with a `MORPHOLOGY` match for `šroubovákem <word>` on every route. Only
 * the full data has the lexeme, so a lane built with the seed lexicon cannot match the form. Morphology switched off
 * makes the check BLOCKED without a question.
 */
export const runFullDictionaryCheck = (input: LanguageInput) =>
  runCase(input, {
    blockedBy: input.switches.pipe(Option.flatMap(morphologyBlocker)),
    mechanism: MORPHOLOGY,
    query: `${FULL_DICTIONARY_FORM} ${input.marker}`,
    step: `the full Czech dictionary's word form "${FULL_DICTIONARY_FORM}" finds the run Product`,
  });
