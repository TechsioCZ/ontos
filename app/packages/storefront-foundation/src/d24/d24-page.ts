import './server-only.ts';
import { Context, Effect, Layer, Option, Ref } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { OwnerUnavailableError } from '../resolution/owner-unavailable-error.ts';

/** The owner code of the one failure that is the page's own: it had no calls of the Storefront API left. */
export const PAGE_CALL_BUDGET_SPENT = 'PAGE_CALL_BUDGET_SPENT';

export interface D24PageValue {
  /** The id every call of this page states, so the API's logs and this page's can be read together. */
  readonly pageCorrelation: string;
  readonly remaining: Ref.Ref<number>;
}

/**
 * The page a read is made for. The API's limit is one budget shared by every visitor of the storefront, so each page is
 * given a number of calls (retries included) and no page fans out past it. A read outside any page is refused.
 */
export const D24PageScope = Context.Reference<Option.Option<D24PageValue>>(
  '@app/storefront-foundation/d24/d24-page/D24PageScope',
  { defaultValue: () => Option.none() },
);

// Zero is a fully spent budget. Only a further attempt invalidates the response.
export const spendFrom = ({ remaining }: D24PageValue): Effect.Effect<void, OwnerUnavailableError> =>
  remaining.pipe(
    Ref.modify((left): [boolean, number] => (left > 0 ? [true, left - 1] : [false, -1])),
    Effect.flatMap((spent) =>
      spent
        ? Effect.void
        : Effect.fail(
            new OwnerUnavailableError({
              ownerCode: PAGE_CALL_BUDGET_SPENT,
              reason: 'The page has no calls left for the Storefront API',
            }),
          ),
    ),
  );

export const pageBudgetExceeded = Effect.gen(function* exceeded() {
  const page = yield* Effect.service(D24PageScope);
  return Option.isSome(page) && (yield* Ref.get(page.value.remaining)) < 0;
});

const newPage = (calls: number, pageCorrelation: string): Effect.Effect<D24PageValue> =>
  Effect.map(Ref.make(calls), (remaining) => ({ pageCorrelation, remaining }));

/** Runs the reads of one page with its own budget and correlation id; the long-lived reader serves every page. */
export const withD24Page =
  (calls: number, pageCorrelation: string) =>
  <A, E, R>(page: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(newPage(calls, pageCorrelation), (value) =>
      Effect.updateService(page, D24PageScope, () => Option.some(value)),
    );

/** The same page as a layer, for a program that is run once. */
export const d24PageLayer = (calls: number, pageCorrelation: string): Layer.Layer<never> =>
  newPage(calls, pageCorrelation).pipe(Effect.map(Option.some), Layer.effect(D24PageScope));

const freshPage = Effect.fn('D24Page.withNewD24Page')(function* fresh<A, E, R>(
  calls: number,
  page: Effect.Effect<A, E, R>,
) {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(12);
  return yield* withD24Page(calls, Buffer.from(bytes).toString('hex'))(page);
});

/** A page with a fresh correlation id of its own: 12 random bytes, which no visitor chooses or sees. */
export const withNewD24Page =
  (calls: number) =>
  <A, E, R>(page: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | SecureRandom.SecureRandom> =>
    freshPage(calls, page);
