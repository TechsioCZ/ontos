// The four market commands of apply-command. They run inside the company's write transaction (head row locked by the
// caller) directly against the market tables: they never touch catalog rows, so they load no working set. They answer
// whether they changed what a market offers or its prices (`changed`); the caller then advances the catalog head
// revision, which every cached catalog answer is keyed on. Decisions are pure (`planConfigureMarket`,
// `isMarketException`) for unit tests.
import { Effect, Match, Option, Schema } from 'effect';
import type { DateTime } from 'effect';
import {
  merchandiseMarketCommandSchemas,
  MerchandiseNotFound,
  MerchandiseRevisionConflict,
} from '../../shared/actions/apply-command.ts';
import {
  isMarketException,
  isOfferedInMarket,
  normalizeExchangeRate,
  offeredByDefault,
} from '@app/merchandise-storefront-contracts/market-offers';
import { EntityIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  deleteExceptionsEqualTo,
  deleteMarket,
  existingProductIds,
  loadMarket,
  marketExceptionsFor,
  writeMarketSettings,
  writeOffers,
} from './market-store.ts';
import type { StoredMarket } from './market-store.ts';
import type { MerchandiseDb, MerchandiseStoreFailure, StoreScope } from './merchandise-store.ts';

const MarketCommandSchema = Schema.Union(merchandiseMarketCommandSchemas);
export type MarketCommand = typeof MarketCommandSchema.Type;

export const isMarketCommand = Schema.is(MarketCommandSchema);

type ConfigureMarket = Extract<MarketCommand, { readonly _tag: 'ConfigureMarket' }>;
type RemoveMarket = Extract<MarketCommand, { readonly _tag: 'RemoveMarket' }>;
type SetMarketProductOffers = Extract<MarketCommand, { readonly _tag: 'SetMarketProductOffers' }>;
type SetProductMarketOffer = Extract<MarketCommand, { readonly _tag: 'SetProductMarketOffer' }>;

export type ConfigureMarketPlan =
  | { readonly kind: 'conflict' }
  | { readonly kind: 'unchanged'; readonly revision: number }
  | {
      /** Exceptions holding this value equal the new mode's default and are dropped (offer mode changed). */
      readonly dropExceptions: Option.Option<boolean>;
      readonly kind: 'write';
      readonly revision: number;
    };

/**
 * ConfigureMarket against the stored market: `expectedRevision` (0 = must not exist) must match when given; an
 * identical configuration writes nothing; a changed offer mode drops the exceptions that became its default.
 */
export const planConfigureMarket = (
  existing: Option.Option<StoredMarket>,
  command: ConfigureMarket,
): ConfigureMarketPlan => {
  const current = Option.match(existing, { onNone: () => 0, onSome: (market) => market.revision });
  if (command.expectedRevision !== undefined && command.expectedRevision !== current) {
    return { kind: 'conflict' };
  }
  return Option.match(existing, {
    onNone: (): ConfigureMarketPlan => ({ dropExceptions: Option.none(), kind: 'write', revision: 1 }),
    onSome: (market): ConfigureMarketPlan => {
      const same =
        market.marketCode === command.marketCode &&
        market.offerMode === command.offerMode &&
        market.currency === command.currency &&
        market.exchangeRate === normalizeExchangeRate(command.exchangeRate) &&
        market.roundingMinor === command.roundingMinor;
      if (same) {
        return { kind: 'unchanged', revision: market.revision };
      }
      return {
        dropExceptions:
          market.offerMode === command.offerMode ? Option.none() : Option.some(offeredByDefault(command.offerMode)),
        kind: 'write',
        revision: market.revision + 1,
      };
    },
  });
};

/**
 * SetProductMarketOffer against the offer the market has now: a caller naming the offer it read (`expectedOffered`)
 * is refused when someone changed it since. A command without `expectedOffered` is never refused here.
 */
export const isStaleProductOffer = (current: boolean, command: Pick<SetProductMarketOffer, 'expectedOffered'>) =>
  command.expectedOffered !== undefined && command.expectedOffered !== current;

const staleOffer = () =>
  new MerchandiseRevisionConflict({
    code: 'merchandise_revision_conflict',
    reason: 'The product offer in this market changed; refresh before another change',
  });

const marketNotFound = () =>
  new MerchandiseNotFound({ code: 'merchandise_not_found', reason: 'Market is not configured' });
const productNotFound = (count: number) =>
  new MerchandiseNotFound({
    code: 'merchandise_not_found',
    reason: count === 1 ? 'Product does not exist' : `${count} products do not exist`,
  });

export interface MarketCommandResult {
  /** The command changed the stored market or its exceptions; a repeated one changes nothing. */
  readonly changed: boolean;
  readonly entityIds: readonly (typeof EntityIdSchema.Type)[];
  readonly marketRevision?: number;
}

const requiredMarket = Effect.fn('MarketCommands.requiredMarket')(function* requiredMarket(
  db: MerchandiseDb,
  scope: StoreScope,
  marketId: string,
) {
  const market = yield* loadMarket(db, scope, marketId);
  return yield* Effect.fromOption(market).pipe(
    Effect.catchTag('NoSuchElementError', () => Effect.fail(marketNotFound())),
  );
});

const setOffers = Effect.fn('MarketCommands.setOffers')(function* setOffers(
  db: MerchandiseDb,
  scope: StoreScope,
  input: {
    readonly marketId: string;
    readonly now: DateTime.Utc;
    readonly offered: boolean;
    readonly productIds: readonly string[];
  },
) {
  const market = yield* requiredMarket(db, scope, input.marketId);
  const existing = yield* existingProductIds(db, scope, input.productIds);
  const missing = new Set(input.productIds.filter((id) => !existing.has(id)));
  if (missing.size > 0) {
    return yield* productNotFound(missing.size);
  }
  return yield* writeOffers(db, scope, {
    marketId: market.marketId,
    now: input.now,
    offered: input.offered,
    productIds: input.productIds,
    store: isMarketException(market.offerMode, input.offered),
  });
});

/** Runs one market command in the caller's locked company transaction. */
export const applyMarketCommand = Effect.fn('MarketCommands.apply')(function* applyMarketCommand(
  db: MerchandiseDb,
  scope: StoreScope,
  command: MarketCommand,
  now: DateTime.Utc,
): Effect.fn.Return<MarketCommandResult, MerchandiseNotFound | MerchandiseRevisionConflict | MerchandiseStoreFailure> {
  const entity = yield* Schema.decodeEffect(EntityIdSchema)(command.marketId).pipe(Effect.orDie);
  return yield* Match.value(command).pipe(
    Match.tagsExhaustive({
      ConfigureMarket: Effect.fn('MarketCommands.configure')(function* configure(value: ConfigureMarket) {
        const existing = yield* loadMarket(db, scope, value.marketId);
        const plan = planConfigureMarket(existing, value);
        if (plan.kind === 'conflict') {
          return yield* new MerchandiseRevisionConflict({
            code: 'merchandise_revision_conflict',
            reason: 'The market settings changed; refresh before another change',
          });
        }
        if (plan.kind === 'write') {
          yield* writeMarketSettings(db, scope, { ...value, revision: plan.revision }, now);
          if (Option.isSome(plan.dropExceptions)) {
            yield* deleteExceptionsEqualTo(db, scope, value.marketId, plan.dropExceptions.value);
          }
        }
        return {
          changed: plan.kind === 'write',
          entityIds: [entity],
          marketRevision: plan.revision,
        } satisfies MarketCommandResult;
      }),
      RemoveMarket: Effect.fn('MarketCommands.remove')(function* remove(value: RemoveMarket) {
        yield* requiredMarket(db, scope, value.marketId);
        yield* deleteMarket(db, scope, value.marketId);
        return { changed: true, entityIds: [entity] } satisfies MarketCommandResult;
      }),
      SetMarketProductOffers: Effect.fn('MarketCommands.setMany')(function* setMany(value: SetMarketProductOffers) {
        const changed = yield* setOffers(db, scope, { ...value, now });
        return { changed, entityIds: [entity] } satisfies MarketCommandResult;
      }),
      SetProductMarketOffer: Effect.fn('MarketCommands.setOne')(function* setOne(value: SetProductMarketOffer) {
        if (value.expectedOffered !== undefined) {
          // The caller holds the company's head row lock, so the offer read here is the one the write replaces.
          const market = yield* requiredMarket(db, scope, value.marketId);
          const exceptions = yield* marketExceptionsFor(db, scope, value.marketId, [value.productId]);
          const current = isOfferedInMarket(market.offerMode, Option.fromUndefinedOr(exceptions.get(value.productId)));
          if (isStaleProductOffer(current, value)) {
            return yield* staleOffer();
          }
        }
        const changed = yield* setOffers(db, scope, {
          marketId: value.marketId,
          now,
          offered: value.offered,
          productIds: [value.productId],
        });
        return { changed, entityIds: [entity] } satisfies MarketCommandResult;
      }),
    }),
  );
});
