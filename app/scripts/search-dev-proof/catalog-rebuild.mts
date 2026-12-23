import { Clock, Duration, Effect, Option } from 'effect';
import { askProbe, judgeWindowAnswer, probeAnswerOf } from './drill.mts';
import type { DrillProduct } from './drill.mts';
import type { GuestRead } from './outcomes.mts';
import type { OperatorWindow } from './owner-drill.mts';
import { awaitSettled, knownRuns } from './projection.mts';
import type { ProjectionOperator, ProjectionTuple } from './projection.mts';
import { check, record } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';

export const catalogChecks = {
  complete: 'G1 Catalog: the rebuild completes by itself',
  pending: 'G1 Catalog: the rebuild reports not finished',
  products: 'G1 Catalog: every published run Product is found after recovery',
  reason: 'G1 Catalog: the rebuild reports Catalog as the reason',
  serving: 'G1 Catalog: the previous index keeps serving during the owner outage',
};
const phase = 'storefront';
const down = 'Catalog down';
const restored = 'Catalog restored';
const request = 'G1 Catalog: Search queues REBUILD during the outage';
const blocked = (step: string, expected: string) => record(check(phase, step, 'BLOCKED', { expected }));
const result = (step: string, ok: boolean) => record(check(phase, step, ok ? 'PASS' : 'FAIL'));
export const blockedCatalog = (expected: string, steps = Object.values(catalogChecks)) =>
  Effect.forEach(steps, (step) => blocked(step, expected), { discard: true });
interface Input<R> {
  readonly operator: ProjectionOperator;
  readonly product: DrillProduct;
  readonly read: GuestRead;
  readonly timeout: Duration.Duration;
  readonly tuple: ProjectionTuple;
  readonly window: OperatorWindow<R> | undefined;
}
// A complete but emptier response during the outage fails immediately. After restoration allow convergence.
const productsPresent = <R,>({ product, read, timeout }: Input<R>, ids: readonly string[], recovering: boolean) =>
  Effect.gen(function* poll() {
    const end = (yield* Clock.currentTimeMillis) + Duration.toMillis(timeout);
    for (;;) {
      const answer = yield* read('full', { limit: 24, locale: STOREFRONT_LOCALE, query: product.query });
      const reading = judgeWindowAnswer('full', answer, product.productId);
      const page = probeAnswerOf(answer);
      if (Option.isSome(page)) {
        const found = new Set(page.value.productIds);
        if (ids.every((id) => found.has(id))) {
          return 'PASS' as const;
        }
        if (!recovering && page.value.complete) {
          return 'FAIL' as const;
        }
      } else if (reading !== 'declared-unavailable' && reading !== 'catching-up') {
        return 'FAIL' as const;
      }
      if ((yield* Clock.currentTimeMillis) + 1000 >= end) {
        return !recovering && reading === 'declared-unavailable' ? ('BLOCKED' as const) : ('FAIL' as const);
      }
      yield* Effect.sleep(Duration.seconds(1));
    }
  });
const during = <R,>(input: Input<R>, before: ReadonlySet<string>, ids: readonly string[]) =>
  Effect.gen(function* observe() {
    const { operator, timeout, tuple } = input;
    const progress = yield* awaitSettled(
      operator,
      { kind: 'tuple', tuple },
      before,
      timeout,
      (reading) => reading.runningOwners.length > 0 || reading.served > 0,
    );
    const serving = yield* productsPresent(input, ids, false);
    if (!input.window || !(yield* input.window.confirmed(down))) {
      yield* blockedCatalog('Keep Catalog down until the restored prompt', [
        catalogChecks.serving,
        catalogChecks.pending,
        catalogChecks.reason,
      ]);
      return;
    }
    const pending = progress.refused === 0 && Option.exists(progress.last, (r) => r.running && r.served === 0);
    yield* result(catalogChecks.pending, pending);
    yield* result(
      catalogChecks.reason,
      pending && Option.exists(progress.last, ({ runningOwners }) => runningOwners.includes('catalog')),
    );
    yield* record(
      check(phase, catalogChecks.serving, serving, {
        expected:
          serving === 'BLOCKED'
            ? 'A safe readable previous index; typed unavailable is not evidence of serving'
            : 'The run Product and all baseline Products',
      }),
    );
  });
const confirmRestoration = <R,>(window: OperatorWindow<R>) =>
  Effect.gen(function* confirm() {
    const recovered = yield* window.wait(restored);
    yield* record(
      check(phase, 'G1 Catalog: operator confirms restoration', recovered ? 'PASS' : 'BLOCKED', { expected: restored }),
    );
    return recovered;
  });
export const runCatalogRebuild = <R,>(input: Input<R>) =>
  Effect.gen(function* drill() {
    const { operator, product, read, timeout, tuple, window } = input;
    if (!window) {
      yield* blockedCatalog('Supply --drill-window for the isolated Catalog inventory outage');
      return;
    }
    if (!(yield* window.wait('Catalog ready'))) {
      yield* blockedCatalog(
        'Catalog ready: isolated Catalog inventory window; DEV hosts all owners in one app service',
      );
      return;
    }
    const baseline = yield* askProbe(read, product.query, timeout);
    const status = yield* Effect.option(operator.status);
    if (Option.isNone(status)) {
      yield* result('G1 Catalog: read projection status', false);
      yield* blockedCatalog('Readable projection status before REBUILD');
      return;
    }
    if (Option.isNone(baseline) || !baseline.value.productIds.includes(product.productId)) {
      yield* result('G1 Catalog: find the published Product before REBUILD', false);
      yield* blockedCatalog('Healthy run Product baseline');
      return;
    }
    const before = knownRuns(status.value);
    if (!(yield* window.wait(down))) {
      yield* blockedCatalog('Catalog down with only inventory unavailable and Storefront still answering');
      return;
    }
    const queued = yield* Effect.option(operator.request('REBUILD', request));
    yield* result(request, Option.isSome(queued));
    if (Option.isNone(queued)) {
      yield* blockedCatalog('An admitted REBUILD');
      yield* confirmRestoration(window);
      return;
    }
    yield* during(input, before, baseline.value.productIds);
    const recovered = yield* confirmRestoration(window);
    if (!recovered) {
      yield* blockedCatalog(restored, [catalogChecks.complete, catalogChecks.products]);
      return;
    }
    const done = yield* awaitSettled(operator, { kind: 'tuple', tuple }, before, timeout);
    yield* result(catalogChecks.complete, done.settled && done.refused === 0);
    const found = yield* productsPresent(input, baseline.value.productIds, true);
    yield* record(check(phase, catalogChecks.products, found));
  });
