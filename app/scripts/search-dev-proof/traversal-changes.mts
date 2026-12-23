import { Effect, Option, Ref, Scope } from 'effect';

import { check, record } from './report.mts';
import { publishRunRule } from './catalog-run.mts';
import { judgeWindowAnswer } from './drill.mts';
import type { DrillProduct } from './drill.mts';
import { fullRead, pollWords, restoreWord } from './outage-drills.mts';
import type { WordChange } from './outage-drills.mts';
import { readSearch } from './portal.mts';
import { awaitSettled, isSettled, knownRuns } from './projection.mts';
import type { ProjectionOperator, ProjectionTuple } from './projection.mts';
import { publishOnStorefront, withOwnerApiKey } from './storefront.mts';
import { createTextProducts, serveTextProducts, retireTextProducts } from './text-products.mts';
import type { TextProductsInput } from './text-products.mts';

const INSERT = 'G4 published during traversal is found';
const NEW = 'G4 rename survives traversal';
const OLD = 'G4 previous word is absent after traversal';
const DENY = 'G4 denied Product and count absent after traversal';
const NEVER = 'G4 no disclosure after DENY commits';
const RESTORE = 'G4 original Product word restored';
const expected =
  'A projection key, served run and third Products and the same open REBUILD observed around the owner change';
const verdict = (step: string, observed: boolean, passes: boolean) => {
  if (!observed) {
    return record(check('storefront', step, 'BLOCKED', { expected }));
  }
  return record(check('storefront', step, passes ? 'PASS' : 'FAIL'));
};
export const blockedTraversal = () =>
  Effect.forEach([INSERT, NEW, OLD, DENY, NEVER, RESTORE], (step) => verdict(step, false, false), { discard: true });
interface Traversal<R> extends WordChange {
  readonly deny: Effect.Effect<boolean, never, R>;
  readonly insert: Effect.Effect<Option.Option<DrillProduct>, never, R>;
  readonly operator: ProjectionOperator;
  readonly third: DrillProduct;
  readonly tuple: ProjectionTuple;
}
const running = <R,>(input: Traversal<R>, before: ReadonlySet<string>) =>
  Effect.gen(function* currentRuns() {
    const status = yield* Effect.option(input.operator.status);
    if (Option.isNone(status)) {
      return [];
    }
    const { tuple } = input;
    const ids: string[] = [];
    for (const slice of status.value.slices) {
      if (
        slice.state === 'RETIRED' ||
        slice.languageTag !== tuple.languageTag ||
        slice.marketId !== tuple.marketId ||
        slice.storefrontAppId !== tuple.storefrontAppId
      ) {
        continue;
      }
      for (const run of slice.runs) {
        if (run.status === 'RUNNING' && !before.has(run.runId)) {
          ids.push(run.runId);
        }
      }
    }
    return ids;
  });
const hidden = <R,>(input: Traversal<R>, final: boolean) =>
  Effect.gen(function* visibility() {
    const answer = yield* fullRead(input.read, input.third.query);
    const reading = judgeWindowAnswer('full', answer, input.third.productId);
    if (!final && (reading === 'declared-unavailable' || reading === 'catching-up')) {
      return true;
    }
    return Option.exists(
      readSearch('full', answer),
      (p) => p.total === 0 && Option.isNone(p.nextCursor) && p.productIds.length === 0,
    );
  });
const waitForActivation = <R,>(input: Traversal<R>, before: ReadonlySet<string>, denied: boolean) =>
  Effect.gen(function* monitor() {
    const done = yield* Ref.make(false);
    const observe = Effect.gen(function* poll() {
      let safe = true;
      if (!denied) {
        return true;
      }
      while (!(yield* Ref.get(done))) {
        if (!(yield* hidden(input, false))) {
          safe = false;
        }
        yield* Effect.sleep('1 second');
      }
      return safe;
    });
    const [safe, outcome] = yield* Effect.all(
      [
        observe,
        awaitSettled(input.operator, { kind: 'tuple', tuple: input.tuple }, before, input.timeout).pipe(
          Effect.ensuring(Ref.set(done, true)),
        ),
      ],
      { concurrency: 2 },
    );
    return { safe, settled: outcome.settled };
  });
const changes = <R,>(input: Traversal<R>, before: ReadonlySet<string>, run: string) =>
  Effect.gen(function* mutate() {
    const open = running(input, before).pipe(Effect.map((ids) => ids.some((id) => id === run)));
    const inserted = yield* input.insert;
    const insertOpen = yield* open;
    yield* Effect.acquireUseRelease(
      insertOpen ? input.rename(input.fresh, 'G4 rename') : Effect.succeed(false),
      (renamed) =>
        Effect.gen(function* afterRename() {
          const renameOpen = insertOpen && (yield* open);
          const denied = renameOpen && (yield* input.deny);
          const denyOpen = denied && (yield* open);

          const { safe, settled } = yield* waitForActivation(input, before, denied);
          const found =
            Option.isSome(inserted) &&
            judgeWindowAnswer('full', yield* fullRead(input.read, inserted.value.query), inserted.value.productId) ===
              'served';
          yield* verdict(INSERT, insertOpen && Option.isSome(inserted), settled && found);
          const words = renamed ? yield* pollWords(input, false) : { found: false, gone: false };
          yield* verdict(NEW, renamed && renameOpen, settled && words.found);
          yield* verdict(OLD, renamed && renameOpen, settled && words.gone);
          const absent = yield* hidden(input, true);
          yield* verdict(DENY, denyOpen, settled && absent);
          yield* verdict(NEVER, denyOpen, safe && absent);
        }),
      (renamed) => (renamed ? restoreWord(input, RESTORE) : verdict(RESTORE, false, false)),
    );
  });
export const traverse = <R,>(input: Traversal<R>) =>
  Effect.gen(function* rebuild() {
    const { operator, timeout, tuple } = input;
    const baseline = yield* Effect.option(operator.status);
    if (
      Option.isNone(baseline) ||
      judgeWindowAnswer('full', yield* fullRead(input.read, input.third.query), input.third.productId) !== 'served'
    ) {
      yield* blockedTraversal();
      return;
    }
    const before = knownRuns(baseline.value);
    if (Option.isNone(yield* Effect.option(operator.request('REBUILD', 'G4 inventory changes')))) {
      yield* blockedTraversal();
      return;
    }
    const begun = yield* awaitSettled(
      operator,
      { kind: 'tuple', tuple },
      before,
      timeout,
      (r) => r.running || isSettled(r),
    );
    const [run] = yield* running(input, before);
    if (!begun.sawRunning || run === undefined) {
      yield* blockedTraversal();
      return;
    }
    yield* changes(input, before, run);
  });
interface LiveTraversal extends TextProductsInput, WordChange {
  readonly deniedWord: string;
  readonly insertedWord: string;
  readonly operator: ProjectionOperator;
  readonly tuple: ProjectionTuple;
}
const makeProduct = (input: LiveTraversal, key: string, word: string, retired?: Set<string>) =>
  Effect.acquireRelease(createTextProducts(input, [{ key, name: word, servedBy: word }]), (made) =>
    retireTextProducts(input, made.owned, retired),
  );
const live = (input: LiveTraversal, publications: Scope.Scope) =>
  Effect.gen(function* liveTraversal() {
    const { client, runId, session } = input;
    const retired = new Set<string>();
    const made = yield* makeProduct(input, 'third', input.deniedWord, retired);
    const third = (yield* serveTextProducts(input, made.usable).pipe(Scope.provide(publications))).get('third');
    if (!third) {
      yield* blockedTraversal();
      return;
    }

    const insert = Effect.gen(function* publish() {
      const added = yield* makeProduct(input, 'insert', input.insertedWord);
      const [product] = added.usable;
      if (!product) {
        return Option.none<DrillProduct>();
      }
      const published = yield* Effect.option(
        withOwnerApiKey(`insert-${runId}`, session, (key) =>
          publishOnStorefront(`${runId}/insert`, session, key, client, product.productId),
        ).pipe(Scope.provide(publications)),
      );
      return published.pipe(Option.map(() => ({ productId: product.productId, query: input.insertedWord })));
    });
    const deny = withOwnerApiKey(`deny-${runId}`, session, (key) =>
      publishRunRule(input, 'G4 deny', key, client, third.productId, { effect: 'DENY', retired }),
    ).pipe(Scope.provide(publications), Effect.option, Effect.map(Option.isSome));
    yield* traverse({ ...input, deny, insert, third: { productId: third.productId, query: input.deniedWord } });
  });
// The Products retire when the traversal ends; their Assortment rules only when the proof scope closes, so ending the
// DENY never shows the denied Product again.
export const runTraversal = (input: LiveTraversal) =>
  Effect.gen(function* withPublications() {
    const publications = yield* Effect.scope;
    yield* Effect.scoped(live(input, publications));
  });
