import { Clock, Duration, Effect, Option } from 'effect';
import type { HttpClient } from 'effect/http';
import { SetProductLocalizedFactsPayloadSchema } from '../../verticals/catalog/shared/actions/localized-facts.ts';
import { executeSetProductLocalizedFactsWithAuthorization } from '../../verticals/catalog/src/api/set-product-localized-facts-action-client.ts';
import { governedAction } from '../search-local/owner-call.mts';
import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import { judgeWindowAnswer } from './drill.mts';
import type { DrillProduct } from './drill.mts';
import type { GuestRead } from './outcomes.mts';
import type { OperatorWindow } from './owner-drill.mts';
import { readSearch } from './portal.mts';
import { check, record } from './report.mts';
import { OWNER_ACTOR, STOREFRONT_LOCALE, productFacts, idempotencyKey, reason } from './seed.mts';
import { tenantRef } from './storefront.mts';

const FULL = 'full';
const DOWN = 'Worker down';
const RESTORED = 'Worker restored';
const DURING = 'G3 worker down: no invented complete result';
const FOUND = 'G3 worker restored: fresh word finds Product';
const OLD = 'G3 worker restored: old word no longer finds Product';
const RESTORE = 'G3 restore original Product word and retire fresh word';
/**
 * While the worker is down Search may declare the outage, answer that its lane is catching up (Catalog moved past the
 * indexed basis), lose the answer, or serve the renamed Product once the change arrived. A complete answer without the
 * renamed Product, a refusal, an undeclared 5xx, a malformed answer or results inside a problem invent or hide a result.
 */
const INVENTED: ReadonlySet<string> = new Set(['disclosed', 'dropped', 'malformed', 'refused', 'undeclared']);
const expected =
  'Supply --drill-window with Worker ready, Worker down and Worker restored; a served run Product and rename must precede projection.';
const result = (step: string, outcome: Option.Option<boolean> = Option.none()) => {
  if (Option.isNone(outcome)) {
    return record(check('storefront', step, 'BLOCKED', { expected }));
  }
  return record(check('storefront', step, outcome.value ? 'PASS' : 'FAIL'));
};
export const blockedWorker = (restore = true) =>
  Effect.forEach(restore ? [DURING, FOUND, OLD, RESTORE] : [DURING, FOUND, OLD], (step) => result(step), {
    discard: true,
  });
export type Rename = (word: string, step: string) => Effect.Effect<boolean, never, HttpClient.HttpClient>;
/** The run's Catalog Product is seed ordinal 2. Carry only the revision returned by each committed rename. */
export const runRenamer = (session: StaffSession, runId: string, token: string, product: DrillProduct): Rename => {
  const ordinal = 2;
  let revision = product.query === recordMarker(token, ordinal, true) ? 2 : 1;
  return (word, step) =>
    Effect.gen(function* rename() {
      const action = governedAction({
        audience: 'catalog',
        candidate: {
          evidenceRefs: [`${OWNER_ACTOR}:${runId}`],
          expectedRevision: revision,
          facts: productFacts(word, ordinal),
          locale: STOREFRONT_LOCALE,
          productRef: tenantRef(session, 'commerce.catalog', 'commerce.catalog.product', product.productId),
          reason: reason({ runId }),
        },
        execute: executeSetProductLocalizedFactsWithAuthorization,
        idempotencyKey: idempotencyKey({ runId }, step),
        phase: 'storefront',
        schema: SetProductLocalizedFactsPayloadSchema,
        session,
        step,
      });
      const changed = yield* Effect.option(action);
      if (Option.isNone(changed)) {
        return false;
      }
      ({ revision } = changed.value);
      return changed.value.changed;
    });
};
export interface WordChange {
  readonly fresh: string;
  readonly product: DrillProduct;
  readonly read: GuestRead;
  readonly rename: Rename;
  readonly timeout: Duration.Duration;
}
export const fullRead = (read: GuestRead, query: string) => read(FULL, { limit: 24, locale: STOREFRONT_LOCALE, query });
const words = ({ fresh, product, read }: WordChange, original: boolean) =>
  Effect.gen(function* checkWords() {
    const present = yield* fullRead(read, original ? product.query : fresh);
    const absent = yield* fullRead(read, original ? fresh : product.query);
    return {
      found: judgeWindowAnswer(FULL, present, product.productId) === 'served',
      gone: Option.exists(
        readSearch(FULL, absent),
        (page) =>
          Option.isNone(page.nextCursor) &&
          page.total === page.productIds.length &&
          !page.productIds.includes(product.productId),
      ),
    };
  });
export const pollWords = (input: WordChange, original: boolean) =>
  Effect.gen(function* poll() {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(input.timeout);
    let state = yield* words(input, original);
    while (!(state.found && state.gone) && (yield* Clock.currentTimeMillis) < deadline) {
      yield* Effect.sleep('1 second');
      state = yield* words(input, original);
    }
    return state;
  });
export const restoreWord = (input: WordChange, label: string) =>
  Effect.gen(function* cleanup() {
    const restored = yield* input.rename(input.product.query, label);
    const state = yield* pollWords(input, true);
    yield* result(label, Option.some(restored && state.found && state.gone));
  });
const observe = <R,>(input: WordChange, window: OperatorWindow<R>) =>
  Effect.gen(function* during() {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(input.timeout);
    let seen = false;
    let honest = true;
    while ((yield* Clock.currentTimeMillis) < deadline && (yield* window.confirmed(DOWN))) {
      const answer = yield* fullRead(input.read, input.fresh);
      const reading = judgeWindowAnswer(FULL, answer, input.product.productId);
      if (!(yield* window.confirmed(DOWN)) || (!seen && reading === 'served')) {
        break;
      }
      seen = true;
      if (INVENTED.has(reading)) {
        honest = false;
      }
      yield* Effect.sleep('1 second');
    }
    yield* result(DURING, seen ? Option.some(honest) : Option.none());
    const back = yield* window.wait(RESTORED);
    const state = seen && back ? yield* pollWords(input, false) : undefined;
    yield* result(FOUND, Option.fromUndefinedOr(state?.found));
    yield* result(OLD, Option.fromUndefinedOr(state?.gone));
  });
export const runWorker = <R,>(input: WordChange, window: OperatorWindow<R>) =>
  Effect.gen(function* downtime() {
    if (!(yield* window.wait('Worker ready'))) {
      yield* blockedWorker();
      return;
    }
    const before = yield* words(input, true);
    if (!before.found || !before.gone || !(yield* window.wait(DOWN))) {
      yield* blockedWorker();
      return;
    }
    yield* Effect.acquireUseRelease(
      input.rename(input.fresh, 'G3 worker rename'),
      (changed) => (changed ? observe(input, window) : blockedWorker(false)),
      (changed) => (changed ? restoreWord(input, RESTORE) : result(RESTORE)),
    );
  });
