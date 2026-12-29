import { Duration, Effect, Option } from 'effect';
import { HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { answerOf, currentSku, productHit } from './product-answers.fixture.mts';
import { LADDER_STEP, ladderQuery, runRelevance } from './relevance.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

const query = 'kodzkabcdefghij';
const keys = ['code', 'title', 'direct', 'form', 'typo', 'tierCode', 'tierTitle'];
const id = (n: number) => `0b9a6c1e-6a0f-4f1c-8f66-2f0c3c1d1a0${n}`;
const code = productHit(id(0), 'Šroubovák', [], [currentSku]);
const title = productHit(id(1), query, ['EXACT_TITLE']);
const direct = productHit(id(2), `Alfa ${query}`, ['DIRECT']);
const form = productHit(id(3), 'Beta stůl', ['DIRECT', 'MORPHOLOGY']);
const typo = productHit(id(4), 'Delta stoxem', ['DIRECT', 'TYPO']);
const tierCode = productHit(id(5), 'Gama', [], [currentSku]);
const tierTitle = productHit(id(6), ladderQuery(query), ['EXACT_TITLE']);
const normal = [code, title, direct];
const ladder = (fault: string) => {
  if (fault === 'tiers') {
    return [tierCode, tierTitle, direct, typo, form];
  }
  if (fault === 'code last') {
    return [tierTitle, direct, form, typo, tierCode];
  }
  if (fault === 'pretended') {
    return [tierCode, tierTitle, direct, productHit(id(3), 'Beta stůl', ['MORPHOLOGY']), typo];
  }
  return [tierCode, tierTitle, direct, form, typo];
};
const exercise = (fault: string) =>
  Effect.gen(function* run() {
    const served = new Map(keys.map((key, i) => [key, { productId: id(i) }] as const));
    if (fault === 'missing') {
      served.delete('direct');
    }
    yield* runRelevance({
      query,
      read: (route, body) => {
        if (body['sort'] === 'TITLE_ASC') {
          return answerOf(route, fault === 'sort' ? normal : [direct, title, code]);
        }
        if (body['query'] === query) {
          return answerOf(route, fault === 'rank' ? [code, direct, title] : normal);
        }
        return answerOf(route, body['query'] === ladderQuery(query) ? ladder(fault) : []);
      },
      served,
      switches: Option.some({
        mediumTypoBudget: 1,
        morphologyEnabled: true,
        titleTypo: true,
        typoEnabled: fault !== 'off',
      }),
      timeout: Duration.millis(10),
    }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die('unexpected HTTP')),
      ),
    );
    return (yield* (yield* ProofRecorder).checks).map(({ step, verdict }) => [step, verdict]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));
const rank = 'listing: current SKU before exact title before direct matches';
const sort = 'listing: TITLE_ASC reorders the same three Products';
for (const [fault, a, b, c] of [
  ['healthy', 'PASS', 'PASS', 'PASS'],
  ['rank', 'FAIL', 'BLOCKED', 'PASS'],
  ['sort', 'PASS', 'FAIL', 'PASS'],
  ['tiers', 'PASS', 'PASS', 'FAIL'],
  ['code last', 'PASS', 'PASS', 'FAIL'],
  ['pretended', 'PASS', 'PASS', 'FAIL'],
  ['missing', 'BLOCKED', 'BLOCKED', 'BLOCKED'],
  ['off', 'PASS', 'PASS', 'BLOCKED'],
] as const) {
  it.live(`populated relevance listing: ${fault}`, () =>
    Effect.gen(function* test() {
      expect(yield* exercise(fault)).toEqual([
        [rank, a],
        [sort, b],
        [LADDER_STEP, c],
      ]);
    }),
  );
}
