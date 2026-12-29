import { Duration, Effect, Option, Schema } from 'effect';
import { HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import type { JsonBody } from './http.mts';
import {
  FULL_DICTIONARY_FORM,
  TYPO_WORD,
  WORD_FORM,
  runFullDictionaryCheck,
  runLanguageChecks,
  wordFormProductName,
} from './language.mts';
import type { LanguageSwitches } from './language.mts';
import type { GuestRead } from './outcomes.mts';
import { answerOf, productHit } from './product-answers.fixture.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * The typo and word form checks against scripted Guest answers: the run Product must be a hit with the mechanism Search
 * disclosed for it on every route; a hit found by another mechanism fails, and a switch the storefront turned off
 * blocks the check without a single question.
 */

const productId = '6f1d2c0e-4b7a-4e43-9a51-0b8b4b1c2d3e';
const marker = 'alfazkabcdefghijua';
const name = wordFormProductName(marker);
const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));
const isText = Schema.is(Schema.String);
const on: LanguageSwitches = { mediumTypoBudget: 1, morphologyEnabled: true, titleTypo: true, typoEnabled: true };

/** Search as the scripted storefront answers it: each question names the Product with the given mechanism. */
const scriptedRead =
  (mechanismOf: (query: string) => string, asked: string[]): GuestRead =>
  (route, body: JsonBody) =>
    Effect.suspend(() => {
      const text = isText(body['query']) ? body['query'] : '';
      asked.push(`${route} ${text}`);
      return answerOf(route, [productHit(productId, name, ['DIRECT', mechanismOf(text)])]);
    });

const run = (read: GuestRead, switches: Option.Option<LanguageSwitches>) =>
  Effect.gen(function* language() {
    yield* runLanguageChecks({ marker, productId, read, switches, timeout: Duration.seconds(1) }).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    return checks.map(({ step, verdict }) => [step, verdict]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

/** A storefront whose every answer holds no Product. */
const noHits: GuestRead = (route) => answerOf(route, []);

const typoStep = `a one-letter typo "${TYPO_WORD}" finds the run Product`;
const formStep = `the Czech word form "${WORD_FORM}" finds the run Product`;
const truthful = (query: string) => (query.startsWith(TYPO_WORD) ? 'TYPO' : 'MORPHOLOGY');

it.live('passes when every route names the run Product by the typo and by the word form', () =>
  Effect.gen(function* passes() {
    const asked: string[] = [];
    const steps = yield* run(scriptedRead(truthful, asked), Option.some(on));
    expect(steps).toEqual([
      [`listing: ${typoStep}`, 'PASS'],
      [`full: ${typoStep}`, 'PASS'],
      [`suggestions: ${typoStep}`, 'PASS'],
      [`listing: ${formStep}`, 'PASS'],
      [`full: ${formStep}`, 'PASS'],
      [`suggestions: ${formStep}`, 'PASS'],
    ]);
    expect(asked).toEqual([
      `listing ${TYPO_WORD} ${marker}`,
      `full ${TYPO_WORD} ${marker}`,
      `suggestions ${TYPO_WORD} ${marker}`,
      `listing ${WORD_FORM} ${marker}`,
      `full ${WORD_FORM} ${marker}`,
      `suggestions ${WORD_FORM} ${marker}`,
    ]);
  }),
);

it.live('fails a hit Search found by another mechanism than the one asked for', () =>
  Effect.gen(function* fails() {
    const steps = yield* run(
      scriptedRead(() => 'PREFIX', []),
      Option.some(on),
    );
    expect(steps.map(([, verdict]) => verdict)).toEqual(['FAIL', 'FAIL', 'FAIL', 'FAIL', 'FAIL', 'FAIL']);
  }),
);

it.live('fails when the run Product is not among the hits at all', () =>
  Effect.gen(function* missing() {
    const steps = yield* run(noHits, Option.none());
    expect(steps.every(([, verdict]) => verdict === 'FAIL')).toBe(true);
    expect(steps).toHaveLength(6);
  }),
);

it.live('blocks each check whose switch the storefront turned off, without asking', () =>
  Effect.gen(function* blocked() {
    const asked: string[] = [];
    for (const switches of [
      { ...on, morphologyEnabled: false, typoEnabled: false },
      { ...on, mediumTypoBudget: 0, morphologyEnabled: false },
      { ...on, morphologyEnabled: false, titleTypo: false },
    ]) {
      const steps = yield* run(scriptedRead(truthful, asked), Option.some(switches));
      expect(steps).toEqual([
        [typoStep, 'BLOCKED'],
        [formStep, 'BLOCKED'],
      ]);
    }
    expect(asked).toEqual([]);
  }),
);

const fullStep = `the full Czech dictionary's word form "${FULL_DICTIONARY_FORM}" finds the run Product`;

const runFull = (read: GuestRead, switches: Option.Option<LanguageSwitches>) =>
  Effect.gen(function* fullDictionary() {
    yield* runFullDictionaryCheck({ marker, productId, read, switches, timeout: Duration.seconds(1) }).pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    return checks.map(({ step, verdict }) => [step, verdict]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

it.live('passes the full dictionary form when every route names the run Product by morphology', () =>
  Effect.gen(function* fullPasses() {
    const asked: string[] = [];
    const steps = yield* runFull(scriptedRead(truthful, asked), Option.some(on));
    expect(steps).toEqual([
      [`listing: ${fullStep}`, 'PASS'],
      [`full: ${fullStep}`, 'PASS'],
      [`suggestions: ${fullStep}`, 'PASS'],
    ]);
    expect(asked).toEqual([
      `listing ${FULL_DICTIONARY_FORM} ${marker}`,
      `full ${FULL_DICTIONARY_FORM} ${marker}`,
      `suggestions ${FULL_DICTIONARY_FORM} ${marker}`,
    ]);
  }),
);

it.live('fails the full dictionary form when Search finds the run Product only by a typo, or not at all', () =>
  Effect.gen(function* fullFails() {
    const typoOnly = yield* runFull(
      scriptedRead(() => 'TYPO', []),
      Option.some(on),
    );
    expect(typoOnly.map(([, verdict]) => verdict)).toEqual(['FAIL', 'FAIL', 'FAIL']);
    const missing = yield* runFull(noHits, Option.none());
    expect(missing.map(([, verdict]) => verdict)).toEqual(['FAIL', 'FAIL', 'FAIL']);
  }),
);

it.live('blocks the full dictionary form when morphology is switched off, without asking', () =>
  Effect.gen(function* fullBlocked() {
    const asked: string[] = [];
    const steps = yield* runFull(scriptedRead(truthful, asked), Option.some({ ...on, morphologyEnabled: false }));
    expect(steps).toEqual([[fullStep, 'BLOCKED']]);
    expect(asked).toEqual([]);
  }),
);
