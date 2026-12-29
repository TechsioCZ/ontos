import { StorefrontCartReadResponseSchema } from '@app/commerce-storefront-api-contracts/carts';
import type { StorefrontCartReadResponse } from '@app/commerce-storefront-api-contracts/carts';
import { Context, Effect, Layer, Match, Option, Ref, Result, Schema } from 'effect';
import { Headers, HttpClient, HttpClientRequest } from 'effect/http';
import type { HttpClientResponse } from 'effect/http';

import { CartAccessDenied } from './cart-access-denied-error.ts';
import { cartBffPath } from './cart-bff-paths.ts';
import type { LineLabelStore } from './cart-line-labels.ts';
import { CartPort } from './cart-model.ts';
import type {
  CartAcknowledged,
  CartAddition,
  CartAnswer,
  CartFailure,
  CartSubject,
  ChoiceChange,
  CheckoutEntryAnswer,
  LineRemoval,
  PriceConfirmation,
  QuantityChange,
  TransferAnswer,
  TransferDecision,
  RepeatedLine,
  RepeatOrderAnswer,
  RepeatOrderRequest,
} from './cart-model.ts';
import { CartOwnerUnavailable } from './cart-owner-unavailable-error.ts';
import { CartRejected } from './cart-rejected-error.ts';
import type { RejectionReason } from './cart-vocabulary.ts';
import { CartRevisionConflict } from './cart-revision-conflict-error.ts';
import { CartSelectionRequired } from './cart-selection-required-error.ts';
import type { Blocker, CartLine, CartTotals, CartView, Money } from './cart-view.ts';
import { CartWriteUncertain } from './cart-write-uncertain-error.ts';
import {
  ChangeWireSchema,
  CheckoutEntryWireSchema,
  MeWireSchema,
  ProblemWireSchema,
  RepeatOrderWireSchema,
  TokenWireSchema,
  TransferWireSchema,
} from './cart-wire.ts';
import type { RepeatOrderWire, WireBlocker } from './cart-wire.ts';
import { sumDecimals } from './sum-decimals.ts';
import { withOptional } from './with-optional.ts';

/*
 * The Cart port over the application's own backend (E29 #1906, #1975). Every method is one request of the browser and the
 * backend relays it as one request of the Storefront API (ADR-0041); the port stitches nothing the backend does not.
 * What a change answers is the owner's acknowledgement and a revision, never the Cart: a method that shows the Cart after a
 * change reads it as its own, separate request, and when that read fails the Cart on screen is stale, not current.
 * Nothing here holds a token, a session or a Guest reference: the cookies that carry them are the backend's own.
 */

/** What the port needs of the page it runs in, held by the page and read by the port when it is asked. */
export class CartPortEnvironment extends Context.Service<
  CartPortEnvironment,
  {
    readonly labels: LineLabelStore;
    /** The origin of the page, which the requests are made against: its own backend and no other. */
    readonly origin: string;
    /** The subject the person chose among several; none until they did. */
    readonly subject: Ref.Ref<Option.Option<string>>;
    /** The anti-forgery token the backend gave the page's script; none until the first change asks for it. */
    readonly token: Ref.Ref<Option.Option<string>>;
  }
>()('@app/storefront-reference/cart/cart-bff-port/CartPortEnvironment') {}

const unavailable = (capability: 'ASSORTMENT' | 'CART' = 'CART') => new CartOwnerUnavailable({ capability });

/** A request whose answer never came, or came unusable: for a change its outcome is unknown, for a read it is an outage. */
const lostOn = (write: boolean) => () => (write ? new CartWriteUncertain() : unavailable());

/** The revision of a Cart as the screen holds it, as the `If-Match` of a change. */
const quotedRevision = (revision: string): string => `"${revision}"`;

const moneyOf = (currencyCode: string, amount: string): Money => ({ amount, currencyCode });

/** What an owner blocker is to a customer: the reason the Cart cannot go on. The owner's free text is never shown. */
export const blockerOf = ({ code, outcome }: WireBlocker): Option.Option<Blocker> =>
  Match.value(code).pipe(
    Match.when('EMPTY_CART', () => Option.none<Blocker>()),
    Match.when('PRICE_RECONFIRMATION', () => Option.some<Blocker>('PRICE_RECONFIRMATION')),
    // TAX deciding it has no fact to tax the goods by is no outage: the Tax is not established, and a retry changes nothing.
    Match.when('TAX', () =>
      Option.some<Blocker>(outcome === 'REJECTED' ? 'MERCHANDISE_TAX_NOT_ESTABLISHED' : 'MERCHANDISE_TAX_UNKNOWN'),
    ),
    Match.orElse((rest) =>
      outcome === 'UNVERIFIABLE'
        ? Option.some<Blocker>('UNVERIFIABLE')
        : Match.value(rest).pipe(
            Match.when('AVAILABILITY', () => Option.some<Blocker>('SOLD_OUT')),
            Match.when('QUANTITY', () => Option.some<Blocker>('INSUFFICIENT_QUANTITY')),
            Match.whenOr('PURCHASE_ELIGIBILITY', 'SELECTION', () => Option.some<Blocker>('SELECTION_NOT_ALLOWED')),
            Match.when('PRICING', () => Option.some<Blocker>('NO_PRICE')),
            Match.when('MANDATORY_CHOICE', () => Option.some<Blocker>('MANDATORY_CHOICE')),
            Match.when('CART_CLOSED', () => Option.some<Blocker>('CART_CLOSED')),
            Match.orElse(() => Option.some<Blocker>('NOT_AUTHORIZED')),
          ),
    ),
  );

type LineIssue = NonNullable<CartLine['issue']>;

/** What stops one line, when an owner blocker names it: an unverifiable one is never a sold-out one. */
const issueOf = ({ code, outcome }: WireBlocker): Option.Option<LineIssue> => {
  if (outcome === 'UNVERIFIABLE') {
    return Option.some<LineIssue>('UNVERIFIABLE');
  }
  return Match.value(code).pipe(
    Match.when('AVAILABILITY', () => Option.some<LineIssue>('SOLD_OUT')),
    Match.when('QUANTITY', () => Option.some<LineIssue>('INSUFFICIENT_QUANTITY')),
    Match.whenOr('PURCHASE_ELIGIBILITY', 'SELECTION', () => Option.some<LineIssue>('SELECTION_NOT_ALLOWED')),
    Match.orElse(() => Option.none<LineIssue>()),
  );
};

/**
 * What the customer saw of each line before this read: its amount and the quantity it was for. A new price is told in its
 * direction only against an amount for the same quantity, since an amount for another quantity says nothing of the price.
 */
interface ShownLine {
  readonly money: Money;
  readonly quantity: string;
}
export type ShownAmounts = Map<string, ShownLine>;

const directionOf = (previous: ShownLine | undefined, proposed: Money, quantity: string): 'CHANGED' | 'DOWN' | 'UP' => {
  if (
    previous === undefined ||
    previous.quantity !== quantity ||
    previous.money.currencyCode !== proposed.currencyCode
  ) {
    return 'CHANGED';
  }
  const [before, after] = [Number(previous.money.amount), Number(proposed.amount)];
  if (after < before) {
    return 'DOWN';
  }
  return after > before ? 'UP' : 'CHANGED';
};

const priceChangeOf = (previous: ShownLine | undefined, proposed: Money, quantity: string) => {
  const direction = directionOf(previous, proposed, quantity);
  return withOptional({ direction, proposed }, 'previous', direction === 'CHANGED' ? undefined : previous?.money);
};

/**
 * The sums of a read whose Tax TAX verified, in the way TAX states the merchandise: the price with the Tax (`GROSS`) is
 * summed exactly, never rounded, and a Tax in another currency than the goods is added to nothing. A read that states no
 * Tax, because TAX did not verify it, has no sums here: no Tax and no gross price are made up.
 */
const totalsOf = (
  amounts: NonNullable<Extract<StorefrontCartReadResponse, { state: 'OPEN_CART' }>['amounts']>,
): CartTotals | undefined => {
  const { currencyCode, displayMode, tax, total, voucher } = amounts;
  const goods = moneyOf(currencyCode, total);
  // The read contract verifies the held voucher and its currency. Goods and tax already include the saving.
  const priced = withOptional({ goodsBeforeTax: goods, total: goods }, 'displayMode', displayMode);
  const base = withOptional(priced, 'voucher', voucher);
  if (tax?.kind === 'SELLER_NOT_VAT_PAYER') {
    return displayMode === undefined || displayMode === 'NO_TAX_ADDED' ? base : undefined;
  }
  if (tax === undefined || tax.currencyCode !== currencyCode || displayMode === 'NO_TAX_ADDED') {
    return undefined;
  }
  const gross = sumDecimals(total, tax.amount);
  return gross === undefined
    ? undefined
    : {
        ...base,
        tax: moneyOf(currencyCode, tax.amount),
        total: displayMode === 'NET' ? goods : moneyOf(currencyCode, gross),
      };
};

/**
 * The Cart as the screen shows it, from what the owners verified. A name, a unit label and a variant label are what the
 * storefront remembered of what it sent (the Cart read states none), so a line it cannot name says so and is never given
 * a name. A price the owners ask the customer to confirm is a line's own amount; the direction is told only where the
 * amount on screen before is known.
 */
export const viewOfRead = (
  read: Extract<StorefrontCartReadResponse, { state: 'OPEN_CART' }>,
  labels: LineLabelStore,
  shown: ShownAmounts,
): CartView => {
  const currency = read.amounts?.currencyCode;
  const amountOf = (lineId: string): Money | undefined => {
    const stated = read.amounts?.lines.find((entry) => entry.lineId === lineId);
    return stated === undefined || currency === undefined ? undefined : moneyOf(currency, stated.amount);
  };
  const wholeCart = read.readiness.blockers.filter((blocker) => blocker.lineId === undefined);
  const lines = read.lines.map((entry): CartLine => {
    const name = labels.get(entry.variantId);
    const own = read.readiness.blockers.filter((blocker) => blocker.lineId === entry.lineId);
    const amount = amountOf(entry.lineId);
    // The owner states the reconfirmation of the priced terms for the whole Cart (no line named): every priced line shows it.
    const reconfirm = [...own, ...wholeCart].some((blocker) => blocker.code === 'PRICE_RECONFIRMATION');
    const rounded = entry.preparation?.changed === true ? entry.preparation : undefined;
    const base: CartLine = {
      id: entry.lineId,
      requestedQuantity: rounded?.requestedAmount ?? entry.quantity.amount,
      title: name?.title ?? '',
      unitLabel: name?.unitLabel ?? '',
    };
    const priced = withOptional(base, 'lineTotal', reconfirm ? undefined : amount);
    const named = withOptional(priced, 'variantLabel', name?.variantLabel);
    const normalized = withOptional(named, 'normalizedQuantity', rounded?.resultingAmount);
    const issued = withOptional(normalized, 'issue', own.flatMap((blocker) => Option.toArray(issueOf(blocker)))[0]);
    return withOptional(
      issued,
      'priceChange',
      reconfirm && amount !== undefined
        ? priceChangeOf(shown.get(entry.lineId), amount, entry.quantity.amount)
        : undefined,
    );
  });
  const blockers = [...new Set(read.readiness.blockers.flatMap((blocker) => Option.toArray(blockerOf(blocker))))];
  shown.clear();
  for (const entry of read.lines) {
    const total = amountOf(entry.lineId);
    if (total !== undefined) {
      shown.set(entry.lineId, { money: total, quantity: entry.quantity.amount });
    }
  }
  const view: CartView = { blockers, lines, revision: String(read.revision) };
  const { amounts, readiness } = read;
  if (readiness.state !== 'READY' && blockers.length === 0) {
    return { ...view, blockers: ['UNVERIFIABLE'] };
  }
  // Proposed prices stay on the lines for confirmation; they are not established totals or savings.
  if (
    amounts === undefined ||
    readiness.state === 'UNVERIFIABLE' ||
    readiness.blockers.some(
      ({ code }) => code === 'PRICE_RECONFIRMATION' || code === 'PRICING' || code === 'CURRENCY' || code === 'TAX',
    )
  ) {
    return view;
  }
  if (amounts.tax === undefined && amounts.displayMode === undefined && amounts.voucher === undefined) {
    return { ...view, verifiedTotal: moneyOf(amounts.currencyCode, amounts.total) };
  }
  const totals = totalsOf(amounts);
  return totals === undefined ? { ...view, blockers: [...blockers, 'UNVERIFIABLE'] } : { ...view, totals };
};

/** The class of a refusal the owner decided, as the reason the screen has words for; a class it does not know is `NOT_ACCEPTED`. */
const refusalReason = (refusal: string | undefined): RejectionReason =>
  Match.value(refusal).pipe(
    Match.when('PRODUCT_NOT_PURCHASABLE', (): RejectionReason => 'NOT_IN_ASSORTMENT'),
    Match.when('QUANTITY_NORMALIZATION_REQUIRED', (): RejectionReason => 'QUANTITY_NORMALIZATION_REQUIRED'),
    Match.when('QUANTITY_NOT_PERMITTED', (): RejectionReason => 'QUANTITY_NOT_PERMITTED'),
    Match.when('VOUCHER_BASIS_MISSING', (): RejectionReason => 'VOUCHER_BASIS_MISSING'),
    Match.orElse((): RejectionReason => 'NOT_ACCEPTED'),
  );

/** The codes by which the owner (or the backend) says the customer's session is over, as opposed to there being none. */
const SESSION_ENDED_CODES: ReadonlySet<string> = new Set(['CUSTOMER_SESSION_EXPIRED', 'CUSTOMER_SESSION_INVALID']);

/** What a failed request is to the customer, by what the backend relayed of the owner's own answer. */
export const failureOfProblem = (status: number, code: string, write: boolean, refusal?: string): CartFailure => {
  if (status === 401 || status === 403) {
    // The backend's own refusal of an origin or token is the cart not being changeable now, never a refusal of the person.
    if (code === 'ORIGIN_NOT_ALLOWED') {
      return unavailable();
    }
    return SESSION_ENDED_CODES.has(code) ? new CartAccessDenied({ expired: true }) : new CartAccessDenied();
  }
  const conflict = new CartRevisionConflict(refusal === 'PRICE_TERMS_CHANGED' ? { priceTerms: true } : {});
  if (status === 409) {
    return Match.value(code).pipe(
      Match.when('SELECTION_REQUIRED', (): CartFailure => new CartSelectionRequired()),
      Match.when('MARKET_SELECTION_REQUIRED', (): CartFailure => unavailable()),
      Match.orElse((): CartFailure => conflict),
    );
  }
  if (status === 412 || status === 428 || status === 404) {
    return conflict;
  }
  if (status === 422) {
    return code === 'ACTION_IDEMPOTENCY_CONFLICT'
      ? new CartRevisionConflict({})
      : new CartRejected({ reason: refusalReason(refusal) });
  }
  if (code === 'ACTION_COMMIT_UNCONFIRMED' || (write && (status === 504 || status === 500))) {
    return new CartWriteUncertain();
  }
  return unavailable(code === 'ASSORTMENT_VERIFICATION_UNAVAILABLE' ? 'ASSORTMENT' : 'CART');
};

type CartVersion = Pick<typeof ChangeWireSchema.Type, 'cartId' | 'revision'>;

/** What a change answers: that the owner accepted it, and the revision it produced. A removal's `204` states no more. */
interface Changed {
  readonly outcome: CartAcknowledged['outcome'];
  readonly revision: number;
}
const decodeProblem = Schema.decodeUnknownOption(ProblemWireSchema);

/** An answer read as the contract writes it; one that is not is a lost answer. */
const decoded =
  <A>(schema: Schema.Codec<A, unknown>, write: boolean) =>
  (response: HttpClientResponse.HttpClientResponse) =>
    response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(schema)),
      // The owner answered and the answer is not the contract's: a change may still have happened.
      Effect.mapError(lostOn(write)),
    );

const REQUEST_TIMEOUT = '20 seconds';

interface Sent {
  readonly body?: unknown;
  readonly ifRevision?: string | undefined;
  readonly operationKey?: string | undefined;
  /** A request that is the backend's own and carries no subject. */
  readonly plain?: boolean;
  /** Only the change itself can refuse the code or Order; never the read of the resulting Cart. */
  readonly refusalContext?: 'ENTER_VOUCHER_CODE' | 'REPEAT_ORDER' | undefined;
}

const repeatedLineOf = (line: RepeatOrderWire['lines'][number]): RepeatedLine =>
  Match.value(line).pipe(
    Match.discriminator('outcome')('ADDED', ({ sourceLineId }): RepeatedLine => ({ outcome: 'ADDED', sourceLineId })),
    Match.discriminator('outcome')(
      'CHANGED',
      ({ requestedQuantity, resultingQuantity, sourceLineId }): RepeatedLine => ({
        outcome: 'CHANGED',
        requested: requestedQuantity.amount,
        resulting: resultingQuantity.amount,
        sourceLineId,
      }),
    ),
    Match.discriminator('outcome')('SKIPPED', ({ reason, sourceLineId }): RepeatedLine => ({
      outcome: 'SKIPPED',
      reason,
      sourceLineId,
    })),
    Match.exhaustive,
  );

/** What a repeat came to for the customer: a Cart with a result for each line, or nothing repeated and the reason class. */
export const repeatAnswerOf = (wire: RepeatOrderWire, replayed: boolean): RepeatOrderAnswer => {
  const lines = wire.lines.map(repeatedLineOf);
  return wire.outcome === 'NOTHING_REPEATED'
    ? { kind: 'NOTHING_REPEATED', lines, unreadable: wire.reason === 'CURRENT_RULE_UNAVAILABLE' }
    : { kind: 'CART', lines, replayed: replayed || wire.outcome === 'ALREADY_CREATED' };
};

/** The port as a layer over the page's HTTP client and its environment. */
export const cartBffPortLayer = Layer.effect(
  CartPort,
  Effect.gen(function* makePort() {
    const client = yield* HttpClient.HttpClient;
    const environment = yield* CartPortEnvironment;
    const shown: ShownAmounts = new Map();
    const held = {
      terms: Option.none<string>(),
      units: new Map<string, string>(),
      version: Option.none<CartVersion>(),
    };

    /** A delayed read may not restore a voucher (or other terms) superseded by an acknowledged edit of this Cart. */
    const observe = ({ cartId, revision }: CartVersion) =>
      Effect.sync(() => {
        const previous = Option.getOrUndefined(held.version);
        if (previous?.cartId === cartId && previous.revision > revision) {
          return false;
        }
        held.version = Option.some({ cartId, revision });
        return true;
      });

    const answered = (
      response: HttpClientResponse.HttpClientResponse,
      write: boolean,
      context: Sent['refusalContext'],
    ) => {
      const failure = (code: string, refusal?: string): CartFailure => {
        if (context === 'REPEAT_ORDER' && response.status === 404) {
          return new CartRejected({ reason: 'NOT_ACCEPTED' });
        }
        if (
          context === 'ENTER_VOUCHER_CODE' &&
          ((response.status === 403 && code === 'ACTION_PERMISSION_DENIED') ||
            (response.status === 422 && code === 'ACTION_INVALID_INPUT' && refusal === undefined))
        ) {
          return new CartRejected({ reason: 'VOUCHER_NOT_ACCEPTED' });
        }
        return failureOfProblem(response.status, code, write, refusal);
      };
      return response.status >= 200 && response.status < 300
        ? Effect.succeed(response)
        : response.json.pipe(
            Effect.map(decodeProblem),
            Effect.orElseSucceed(() => Option.none<typeof ProblemWireSchema.Type>()),
            Effect.flatMap((problem) =>
              Option.match(problem, {
                onNone: () => Effect.fail(failure('')),
                onSome: ({ code, refusal }) =>
                  // A refused token is dropped, so the next change asks the backend for a new one.
                  (code === 'ORIGIN_NOT_ALLOWED' ? Ref.set(environment.token, Option.none()) : Effect.void).pipe(
                    Effect.andThen(Effect.fail(failure(code, refusal))),
                  ),
              }),
            ),
          );
    };

    const execute = (request: HttpClientRequest.HttpClientRequest, write: boolean, context?: Sent['refusalContext']) =>
      client.execute(request).pipe(
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError(lostOn(write)),
        Effect.flatMap((response) => answered(response, write, context)),
      );

    /** The anti-forgery token of this page: asked of the backend once, which asks the API nothing. */
    const tokenForChange = Effect.gen(function* tokenOfPage() {
      const kept = yield* Ref.get(environment.token);
      if (Option.isSome(kept)) {
        return kept.value;
      }
      const response = yield* execute(HttpClientRequest.get(`${environment.origin}${cartBffPath.token}`), false);
      const { token } = yield* decoded(TokenWireSchema, false)(response);
      yield* Ref.set(environment.token, Option.some(token));
      return token;
    });

    /** One request, one answer. A change carries the token of the page and the key of its decision. */
    const sendOnce = Effect.fn('CartBffPort.sendOnce')(function* sendRequest(
      method: 'DELETE' | 'GET' | 'PATCH' | 'POST',
      path: string,
      options: Sent = {},
    ) {
      const changes = method !== 'GET';
      const subject = yield* Ref.get(environment.subject);
      const query =
        options.plain === true || Option.isNone(subject)
          ? ''
          : `?${new URLSearchParams({ subject: subject.value }).toString()}`;
      const token = changes ? yield* tokenForChange : undefined;
      const prepared = HttpClientRequest.make(method)(`${environment.origin}${path}${query}`).pipe(
        HttpClientRequest.setHeader('accept', 'application/json, application/problem+json'),
        (request) => (token === undefined ? request : HttpClientRequest.setHeader(request, 'x-csrf-token', token)),
        (request) =>
          options.operationKey === undefined
            ? request
            : HttpClientRequest.setHeader(request, 'idempotency-key', options.operationKey),
        (request) =>
          options.ifRevision === undefined
            ? request
            : HttpClientRequest.setHeader(request, 'if-match', quotedRevision(options.ifRevision)),
      );
      const request =
        options.body === undefined
          ? prepared
          : yield* HttpClientRequest.bodyJson(prepared, options.body).pipe(Effect.mapError(lostOn(changes)));
      return yield* execute(request, changes, options.refusalContext);
    });

    /**
     * One request, answered. A change the backend refused for its anti-forgery token (another tab of the same visitor
     * replaced the cookie) was refused before anything was read or written, so it is repeated once with the current
     * token and the same key; a second refusal stays the Cart not being changeable now.
     */
    const send = Effect.fn('CartBffPort.send')(function* sendWithRepeat(
      method: 'DELETE' | 'GET' | 'PATCH' | 'POST',
      path: string,
      options: Sent = {},
    ) {
      const first = yield* Effect.result(sendOnce(method, path, options));
      if (Result.isSuccess(first)) {
        return first.success;
      }
      const token = yield* Ref.get(environment.token);
      return method !== 'GET' && Option.isNone(token) ? yield* sendOnce(method, path, options) : yield* first.failure;
    });

    const open = Effect.fn('CartBffPort.open')(function* openCart() {
      const response = yield* send('GET', cartBffPath.current);
      const read = yield* decoded(StorefrontCartReadResponseSchema, false)(response);
      if (read.state === 'NO_OPEN_CART' || read.state === 'CART_EXPIRED') {
        held.units.clear();
        held.terms = Option.none();
        held.version = Option.none();
        shown.clear();
        return read.state === 'CART_EXPIRED'
          ? ({ kind: 'EXPIRED' } as const satisfies CartAnswer)
          : ({ kind: 'NO_CART' } as const satisfies CartAnswer);
      }
      if (!(yield* observe(read))) {
        return yield* unavailable();
      }
      held.units = new Map(read.lines.map((entry) => [entry.lineId, entry.quantity.unitId]));
      held.terms = Option.fromUndefinedOr(read.amounts?.termsRef);
      return {
        freshness: 'VERIFIED',
        kind: 'CART',
        view: viewOfRead(read, environment.labels, shown),
      } as const satisfies CartAnswer;
    });

    /** A change that was accepted, then the Cart read as a request of its own: a read that fails leaves the change standing. */
    const thenOpen = <R>(change: Effect.Effect<R, CartFailure>) => Effect.andThen(change, open());

    const change = (
      method: 'DELETE' | 'PATCH' | 'POST',
      path: string,
      options: Sent,
    ): Effect.Effect<Changed, CartFailure> =>
      send(method, path, options).pipe(
        Effect.flatMap((response) =>
          // A removal answers 204 and has no body: nothing is waited for and nothing old is called current.
          method === 'DELETE' && response.status === 204
            ? Effect.succeed<Changed>({ outcome: 'REMOVED', revision: 0 })
            : decoded(ChangeWireSchema, true)(response).pipe(Effect.tap(observe)),
        ),
      );

    /** The Retail profile the repeat is for: the chosen one, or the only one; never one picked for a person who holds several. */
    const profileOfRepeat = Effect.fn('CartBffPort.repeatProfile')(function* repeatProfile() {
      const me = yield* decoded(MeWireSchema, false)(yield* send('GET', cartBffPath.me, { plain: true }));
      if (!('retailProfiles' in me)) {
        return yield* unavailable();
      }
      const ids = me.retailProfiles.map(({ profileId }) => profileId);
      const known = new Set(ids);
      const chosen = yield* Ref.get(environment.subject);
      const named = chosen.pipe(Option.filter((id) => known.has(id)));
      const only = ids.length === 1 ? Option.fromUndefinedOr(ids[0]) : Option.none<string>();
      return yield* named.pipe(
        Option.orElse(() => only),
        Option.match({
          onNone: () => Effect.fail<CartFailure>(new CartSelectionRequired()),
          onSome: Effect.succeed,
        }),
      );
    });

    /** The Cart the customer holds now, as a request of its own: the exact Cart and revision a replacement is confirmed for. */
    const heldForReplacement = Effect.fn('CartBffPort.repeatHeld')(function* heldCart() {
      const read = yield* decoded(StorefrontCartReadResponseSchema, false)(yield* send('GET', cartBffPath.current));
      return read.state === 'OPEN_CART'
        ? Option.some({ cartId: read.cartId, revision: read.revision })
        : Option.none<{ cartId: string; revision: number }>();
    });

    const port: (typeof CartPort)['Service'] = {
      add: Effect.fn('CartBffPort.add')(function* add(addition: CartAddition) {
        const done = yield* change('POST', cartBffPath.lines, {
          body: {
            additions: [
              {
                productId: addition.productId,
                quantity: { amount: addition.amount, unitId: addition.unitId },
                variantId: addition.variantId,
              },
            ],
          },
          operationKey: addition.operationKey,
        });
        if (addition.label !== undefined) {
          environment.labels.remember(addition.variantId, addition.label);
        }
        return { outcome: done.outcome, revision: String(done.revision) } satisfies CartAcknowledged;
      }),
      changeQuantity: (quantity: QuantityChange) =>
        Option.match(Option.fromUndefinedOr(held.units.get(quantity.lineId)), {
          onNone: () => Effect.fail(new CartRevisionConflict({})),
          onSome: (unitId) =>
            thenOpen(
              change('PATCH', cartBffPath.line(quantity.lineId), {
                body: { quantity: { amount: quantity.quantity, unitId } },
                ifRevision: quantity.ifRevision,
                operationKey: quantity.operationKey,
              }),
            ),
        }),
      checkoutEntry: Effect.fn('CartBffPort.checkoutEntry')(function* checkoutEntry() {
        const response = yield* send('GET', cartBffPath.checkoutEntry);
        const answer = yield* decoded(CheckoutEntryWireSchema, false)(response);
        return answer.entry === 'ALLOWED'
          ? ({ entry: 'ALLOWED' } as const satisfies CheckoutEntryAnswer)
          : ({
              blockers: answer.blockers.flatMap((blocker) => Option.toArray(blockerOf(blocker))),
              entry: 'NOT_ALLOWED',
            } as const satisfies CheckoutEntryAnswer);
      }),
      chooseSubject: (id: string) => Ref.set(environment.subject, Option.some(id)),
      confirmPrice: (confirmation: PriceConfirmation) =>
        Option.match(held.terms, {
          onNone: () => Effect.fail(new CartRevisionConflict({})),
          onSome: (termsRef) =>
            thenOpen(
              change('POST', cartBffPath.priceConfirmation, {
                body: { termsRef },
                ifRevision: confirmation.ifRevision,
                operationKey: confirmation.operationKey,
              }),
            ),
        }),
      open,
      removeLine: (removal: LineRemoval) =>
        thenOpen(
          change('DELETE', cartBffPath.line(removal.lineId), {
            ifRevision: removal.ifRevision,
            operationKey: removal.operationKey,
          }),
        ),
      repeatOrder: Effect.fn('CartBffPort.repeatOrder')(function* repeatOrder(request: RepeatOrderRequest) {
        const profileId = yield* profileOfRepeat();
        const current = request.replaceCurrent ? yield* heldForReplacement() : Option.none();
        const stated = { orderId: request.orderId, profileId };
        const response = yield* send('POST', cartBffPath.repeatOrder, {
          body: Option.match(current, {
            onNone: () => stated,
            onSome: (cart) => ({ ...stated, replaceOpenCart: cart }),
          }),
          operationKey: request.operationKey,
          refusalContext: 'REPEAT_ORDER',
        });
        const wire = yield* decoded(RepeatOrderWireSchema, true)(response);
        return repeatAnswerOf(wire, Headers.get(response.headers, 'idempotent-replayed').pipe(Option.contains('true')));
      }),
      reverify: () => open(),
      setChoice: (choice: ChoiceChange) =>
        thenOpen(
          change('POST', cartBffPath.choices, {
            body: choice.choice,
            ifRevision: choice.ifRevision,
            operationKey: choice.operationKey,
            refusalContext: choice.choice.kind === 'ENTER_VOUCHER_CODE' ? choice.choice.kind : undefined,
          }),
        ),
      subjects: Effect.fn('CartBffPort.subjects')(function* subjects() {
        const response = yield* send('GET', cartBffPath.me, { plain: true });
        const me = yield* decoded(MeWireSchema, false)(response);
        return 'retailProfiles' in me
          ? me.retailProfiles.map(({ profileId }): CartSubject => ({ id: profileId, kind: 'RETAIL_PROFILE' }))
          : me.counterparties.map(({ counterpartyId }): CartSubject => ({ id: counterpartyId, kind: 'COUNTERPARTY' }));
      }),
      transfer: Effect.fn('CartBffPort.transfer')(function* transfer(decision: TransferDecision) {
        // The first ask states no choice; the owner answers `CHOICE_REQUIRED` and moves nothing when both Carts hold content.
        const response = yield* send('POST', cartBffPath.transfer, {
          body: decision.choice === undefined ? {} : { choice: decision.choice },
          operationKey: decision.operationKey,
        });
        const answer = yield* decoded(TransferWireSchema, true)(response);
        return { outcome: answer.outcome } satisfies TransferAnswer;
      }),
    };
    return port;
  }),
);
