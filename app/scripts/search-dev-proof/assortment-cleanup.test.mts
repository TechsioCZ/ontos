import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { trackRemoval } from './storefront.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

const exercise = (refuse: boolean) =>
  Effect.gen(function* run() {
    const attempted: string[] = [];
    const remove = (step: string) =>
      Effect.sync(() => {
        attempted.push(step);
        return true;
      });
    yield* Effect.scoped(
      Effect.gen(function* publish() {
        yield* trackRemoval(false, 'existing', remove('existing'));
        yield* trackRemoval(true, 'rule', remove('rule'));
        yield* trackRemoval(
          true,
          'binding',
          remove('binding').pipe(Effect.andThen(refuse ? Effect.fail('refused') : Effect.succeed(true))),
        );
        return yield* Effect.fail('later setup failed');
      }),
    ).pipe(Effect.exit);
    expect(attempted).toEqual(['binding', 'rule']);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ step, verdict }) => [step, verdict])).toEqual([
      ["run's Assortment rules removed: binding", refuse ? 'FAIL' : 'PASS'],
      ["run's Assortment rules removed: rule", 'PASS'],
    ]);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));
it.effect('ends only newly created bindings before retiring their rules after setup failure', () => exercise(false));
it.effect('records a refused end and still retires the rule', () => exercise(true));
