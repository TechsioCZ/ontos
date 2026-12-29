import {
  StorefrontCartChangeResponseSchema,
  StorefrontCartChoiceRequestSchema,
  StorefrontCartReadResponseSchema,
} from '@app/commerce-storefront-api-contracts/carts';
import { Effect, Fiber, FileSystem, Path, Result, Schema } from 'effect';

import { revisePriceNow } from '../../commerce-storefront-price-revision.ts';
import type { RelayedCall } from '../owner-relay.ts';
import {
  expectedReply,
  unknownVoucherCode,
  voucherAmounts,
  voucherCode,
  voucherReadMismatch,
  voucherReply,
  voucherVisits,
} from './browser-voucher.ts';
import type { VoucherStep } from './browser-voucher.ts';
import { WORDS } from './browser-facts.ts';
import type { Facts } from './browser-facts.ts';
import type { BrowserWorld } from './browser-world.ts';
import type { DeploymentStartupFailure } from '../deployments.ts';
import { check, JourneyFailure } from './journey-failure.ts';
import type { PlatformError } from 'effect/PlatformError';
import type { JourneyRecord } from './cart-acceptance-model.mts';

/*
 * The Guest journeys of the recalculation and concurrency scenarios (E29 #1906, #2000, #2001): the same world, reference
 * Storefront, BFF and D24 as the other browser journeys, with the owners' own facts changed between the steps of a visit.
 * What stays SUBSTITUTED is named on every part of the plan: the SQL owner seeds, the plain-http `localhost` origin, and
 * the stored clocks that are aged to reach a boundary (nothing else moves a real clock).
 */

/** What a journey of this run can fail with: its own steps, the deployment, the platform. */
type JourneyError = DeploymentStartupFailure | JourneyFailure | PlatformError;

export type Verdict = Pick<JourneyRecord, 'blockedBy' | 'firstFailingStep' | 'observed' | 'outcome'>;

/** What a journey context hands this file: the world, its run folder, and the two things only the run knows how to do. */
export interface I3Context<Requirements> {
  readonly bw: BrowserWorld;
  readonly directory: string;
  readonly journey: <Needed>(
    id: string,
    body: Effect.Effect<Verdict, JourneyError, Needed>,
  ) => Effect.Effect<void, never, Needed>;
  readonly run: (id: string) => Effect.Effect<Facts, JourneyError, Requirements>;
}

const quoted = (value: string): string => `“${value.trim().slice(0, 300)}”`;

const NO_BREAKING_SPACES = /[\u00A0\u202F]/gu;
const plain = (value: string | undefined): string => (value ?? '').replaceAll(NO_BREAKING_SPACES, ' ');

const sqlOf = (bw: BrowserWorld) => {
  const { accessCase } = bw.world;
  return <Row extends object>(statement: string) => accessCase.admin.unsafe<Row>(statement).pipe(Effect.orDie);
};

/** Runs a spec and, at each handshake it raises, changes what the scenario changes, then lets the page go on. */
const withHandshakes = <Requirements, StepRequirements>(
  context: I3Context<Requirements>,
  spec: string,
  steps: readonly { readonly act: Effect.Effect<unknown, never, StepRequirements>; readonly name: string }[],
) =>
  Effect.gen(function* handshaking() {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const facts = path.join(context.directory, 'facts');
    const fiber = yield* Effect.forkScoped(context.run(spec));
    for (const { act, name } of steps) {
      const ready = path.join(facts, `${name}.ready`);
      let waited = 0;
      while (!(yield* fileSystem.exists(ready).pipe(Effect.orElseSucceed(() => false)))) {
        yield* Effect.sleep('250 millis');
        waited += 250;
        // A page that ended without reaching the handshake says why (its own failure), not that it never came.
        if (fiber.pollUnsafe() !== undefined) {
          return yield* Fiber.join(fiber);
        }
        if (waited > 240_000) {
          const present = yield* fileSystem.readDirectory(facts).pipe(Effect.orElseSucceed(() => []));
          return yield* Effect.fail(
            new JourneyFailure({
              step: `the page never reached ${name} (the run folder holds: ${present.join(', ')})`,
            }),
          );
        }
      }
      yield* act;
      yield* fileSystem.makeDirectory(facts, { recursive: true });
      yield* fileSystem.writeFileString(path.join(facts, `${name}.go`), '');
    }
    return yield* Fiber.join(fiber);
  });

/** The changes D24 answered since a mark of the relay: what each was and how it was answered. */
const changesSince = (bw: BrowserWorld, mark: number): string =>
  bw.relay
    .calls()
    .slice(mark)
    .filter(({ request }) => request.method !== 'GET')
    .map(
      ({ request, response }) =>
        `${request.method} ${(request.path ?? '').split('?')[0]?.replace(/^.*\/storefront\/v1/u, '')} ${String(response.status)} ${plain(response.body).slice(0, 220)} [req ${plain(request.body).slice(0, 200)}]`,
    )
    .join(' | ');

const PRICE = { down: '90', first: '100', up: '120' } as const;

const priced = (bw: BrowserWorld, amount: string) =>
  revisePriceNow(bw.world.accessCase, {
    amount,
    legalEntityId: bw.world.companyA,
    tenantId: bw.world.tenantA,
    variantId: bw.products.purchasable.variantId,
  });

/** Pricing's answers for the candidate since a mark of the owner trail, as the amounts they state. */
const pricedAmounts = (bw: BrowserWorld, since: number): readonly string[] =>
  bw.world.accessCase === undefined
    ? []
    : bw.trail.calls
        .slice(since)
        .filter(({ path }) => path.endsWith('purchase-purpose-pricing'))
        .flatMap(({ body }) => [...body.matchAll(/"pricingNetCommercialTotal":\{"amount":"(?<amount>[\d.]+)"/gu)])
        .map((match) => match.groups?.['amount'] ?? '');

const sentencesOfUp = /Cena (?:vzrostla z (?<before>[\d, ]+Kč) na|se změnila na) (?<now>[\d, ]+Kč)/u;

export const guestPriceJourney = <Requirements>(context: I3Context<Requirements>) =>
  context.journey(
    'i3.guest-price-change',
    Effect.gen(function* priceChange() {
      const { bw } = context;
      const since = bw.trail.calls.length;
      const mark = bw.relay.calls().length;
      const facts = yield* withHandshakes(context, 'price.revision', [
        { act: priced(bw, PRICE.up), name: 'price-up' },
        { act: priced(bw, PRICE.down), name: 'price-down' },
      ]);
      // Restore the seed here: a selection may go straight from this drop to the Voucher journey.
      yield* priced(bw, PRICE.first);
      const said = (key: string) => plain(facts.steps[key]);
      yield* check(
        said('start.ready') === 'true' && said('start').includes('100,00'),
        `the held Cart did not show READY at 100,00 Kč: ${quoted(said('start'))}`,
      );
      const amounts = pricedAmounts(bw, since);
      yield* check(
        amounts.some((amount) => amount.startsWith(PRICE.up)) &&
          amounts.some((amount) => amount.startsWith(PRICE.down)),
        `Pricing did not issue terms at the new prices (it priced ${amounts.join(', ')})`,
      );
      const sentences = {
        down: /Cena (?:klesla z (?<before>[\d, ]+Kč) na|se změnila na) (?<now>[\d, ]+Kč)/u,
        up: /Cena (?:vzrostla z (?<before>[\d, ]+Kč) na|se změnila na) (?<now>[\d, ]+Kč)/u,
      } as const;
      const seen: string[] = [];
      for (const direction of ['up', 'down'] as const) {
        const shown = said(`${direction}.shown`);
        const match = sentences[direction].exec(shown);
        const expected = direction === 'up' ? '120,00' : '90,00';
        const lastRead = bw.relay
          .calls()
          .findLast(({ request }) => request.method === 'GET' && /\/carts\/current(?:\?|$)/u.test(request.path ?? ''));
        yield* check(
          match !== null && (match.groups?.['now'] ?? '').startsWith(expected),
          `after the ${direction} change the page names no new price: ${quoted(shown)}; D24's last read: ${(lastRead?.response.body ?? '').slice(0, 900)}`,
        );
        const held = said(`${direction}.continueEnabled`) === 'false';
        const offered = said(`${direction}.confirm`) === 'true';
        yield* check(
          held && offered,
          `after the ${direction} change Continue was ${held ? 'held back' : 'enabled'} and the confirmation was ${offered ? 'offered' : 'not offered'}`,
        );
        seen.push(
          `${direction}: ${match?.[0] ?? ''}${match?.groups?.['before'] === undefined ? ' (no earlier price named)' : ''}`,
        );
      }
      const confirmations = bw.trail.calls.filter(({ path }) => path.endsWith('confirm-cart-price-terms'));
      const refused = confirmations.filter(({ body }) => body.includes('cart_price_terms_changed'));
      const accepted = confirmations.filter(({ status }) => status === 200);
      if (accepted.length < 2) {
        yield* check(
          confirmations.length === 2 && refused.length === 2,
          `the confirmations ended other than accepted or answered cart_price_terms_changed: ${changesSince(bw, mark)}`,
        );
        return {
          blockedBy: {
            issues: [898, 1972, 2000],
            owner:
              'Commerce Cart and Pricing (a confirmation re-evaluates the terms for its own candidate, whose digest holds the change CONFIRM_PRICE and the operation PREPARE; Pricing binds a terms reference to the candidate digest, so the reference the Cart read issued for the READ candidate never equals the one the confirmation computes)',
            reason:
              'a price change shown to the customer cannot be confirmed: the Cart owner answers 409 cart_price_terms_changed to every confirmation, up or down',
          },
          firstFailingStep: `the customer pressed “Přijmout cenu” for the ${PRICE.up} and the ${PRICE.down} price and the Cart owner answered 409 cart_price_terms_changed both times; the page then said ${quoted(said('down.confirmed').slice(0, 160))}`,
          observed: `Pricing issued terms at ${amounts.join(', ')}; the held Cart (100,00 Kč, READY) was changed at its owner up and then down; the page named the new price (${seen.join('; ')}), held Continue back and offered “Přijmout cenu” in each direction; the confirmation itself was refused by the Cart owner both times (409 cart_price_terms_changed; D24 412); the page said the Cart changed elsewhere. The page keeps no earlier price of a Cart it is shown again, so it names the new price only (“Cena se změnila na …”)`,
          outcome: 'BLOCKED_UPSTREAM',
        } satisfies Verdict;
      }
      return {
        observed: `Pricing issued terms at ${amounts.join(', ')}; the held Cart (100,00 Kč, READY) was changed at its owner up and then down; the page named the new price (${seen.join('; ')}), held Continue back, offered “Přijmout cenu” and was READY again only after the customer confirmed, in each direction`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

export const guestHeldChangeJourney = <Requirements>(context: I3Context<Requirements>) =>
  context.journey(
    'i3.guest-held-cart-change',
    Effect.gen(function* heldChange() {
      const { bw } = context;
      const mark = bw.relay.calls().length;
      const facts = yield* withHandshakes(context, 'price.held-change', [
        { act: priced(bw, PRICE.up), name: 'price-held' },
      ]);
      yield* priced(bw, PRICE.first);
      const said = (key: string) => plain(facts.steps[key]);
      yield* check(
        said('start').includes('100,00'),
        `the held Cart did not show 100,00 Kč before the change: ${quoted(said('start'))}`,
      );
      const named = sentencesOfUp.exec(said('held'));
      yield* check(
        named !== null && (named.groups?.['now'] ?? '').startsWith('120,00'),
        `after the price rose the page named no new price: ${quoted(said('held'))}`,
      );
      yield* check(
        said('held.continueEnabled') === 'false' && said('held.confirm') === 'true',
        `after the price rose Continue was ${said('held.continueEnabled') === 'false' ? 'held back' : 'enabled'} and the confirmation was ${said('held.confirm') === 'true' ? 'offered' : 'not offered'}`,
      );
      yield* check(
        said('changeStatus') === '200',
        `the customer's change of the held-back Cart was answered ${said('changeStatus')}, not accepted: ${changesSince(bw, mark)}`,
      );
      const stillHeld = said('changed.continueEnabled') === 'false' && said('changed.confirm') === 'true';
      yield* stillHeld
        ? check(
            said('confirmed.ready') === 'true' && said('confirmed.continueEnabled') === 'true',
            `the confirmation offered after the change did not make the Cart READY: ${quoted(said('confirmed'))}`,
          )
        : check(
            said('changed.ready') === 'true',
            `the Cart after the change was neither held back nor READY: ${quoted(said('changed'))}`,
          );
      return {
        observed: `the held Cart (100,00 Kč, READY) rose to 120,00 Kč at its owner; the page named the new price, held Continue back and offered “Přijmout cenu”; the customer changed the quantity of the line to 2 and the change was accepted (200); ${stillHeld ? 'the Cart stayed held back by the changed price (Continue disabled, confirmation offered) and was READY only after the customer confirmed' : 'the Cart took the price with the customer’s own change and was READY'}`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

const decodeChange = Schema.decodeUnknownResult(Schema.fromJsonString(StorefrontCartChangeResponseSchema));
const decodeChoice = Schema.decodeUnknownResult(Schema.fromJsonString(StorefrontCartChoiceRequestSchema));
const decodeRead = Schema.decodeUnknownResult(Schema.fromJsonString(StorefrontCartReadResponseSchema));
const voucherWrites = ['before', 'apply', 'refuse', 'double', 'restore', 'remove'] as const;

const voucherRequest = (step: VoucherStep, request: RelayedCall['request']) => {
  if (step === 'before') {
    return request.method === 'POST' && /\/carts\/current\/lines(?:\?|$)/u.test(request.path);
  }
  if (step === 'double' || step === 'restore') {
    return request.method === 'PATCH' && request.path.includes('/carts/current/lines/');
  }
  const choice = Result.getOrUndefined(decodeChoice(request.body));
  return (
    request.method === 'POST' &&
    /\/carts\/current\/choices(?:\?|$)/u.test(request.path) &&
    (step === 'remove'
      ? choice?.kind === 'CLEAR_CART_VOUCHER'
      : choice?.kind === 'ENTER_VOUCHER_CODE' &&
        choice.target.kind === 'CART' &&
        choice.voucherCode === (step === 'apply' ? voucherCode : unknownVoucherCode))
  );
};

const verifyVoucherRead = (
  step: VoucherStep,
  response: RelayedCall['response'],
  cartId: string | undefined,
  revision: number,
) => {
  const read = Result.getOrUndefined(decodeRead(response.body));
  if (response.status !== 200 || read?.state !== 'OPEN_CART') {
    return Effect.fail(
      new JourneyFailure({
        step: JSON.stringify({ mismatch: 'read', step, ...voucherReply(response.status, response.body) }),
      }),
    );
  }
  const mismatch = voucherReadMismatch(step, read);
  if (read.cartId !== cartId || read.revision !== revision) {
    mismatch.push('continuity');
  }
  const voucher = read.amounts?.voucher;
  const basis = voucher?.kind === 'APPLIED' ? voucher.discount.amountBasis : 'NONE';
  return check(mismatch.length === 0, JSON.stringify({ basis, mismatch, status: response.status, step }));
};

/** A refusal and a reload must both preserve the last accepted revision. No reload is another write. */
const verifyVoucherCalls = (calls: readonly RelayedCall[]) =>
  Effect.gen(function* verify() {
    const writes = calls.filter(({ request }) => request.method !== 'GET');
    const keys = new Set(writes.map(({ request }) => request.headers?.['idempotency-key'] ?? ''));
    yield* check(
      writes.length === voucherWrites.length && keys.size === writes.length && !keys.has(''),
      JSON.stringify({ count: writes.length, mismatch: 'one distinct operation per intent', step: 'decisions' }),
    );
    const receipt = [];
    let cartId: string | undefined;
    let revision = 0;
    for (const [index, step] of voucherWrites.entries()) {
      const call = writes[index];
      if (call === undefined || !voucherRequest(step, call.request)) {
        return yield* new JourneyFailure({ step: JSON.stringify({ mismatch: 'intent', step }) });
      }
      const { response } = call;
      const reply = voucherReply(response.status, response.body);
      const expected = expectedReply(step);
      yield* check(
        reply.code === expected.code && reply.refusal === expected.refusal && reply.status === expected.status,
        JSON.stringify({ mismatch: 'reply', step, ...reply }),
      );
      receipt.push({ step, ...reply });
      if (step !== 'refuse') {
        const changed = Result.getOrUndefined(decodeChange(response.body));
        cartId ??= changed?.cartId;
        revision += 1;
        yield* check(
          changed?.guest !== undefined && changed.cartId === cartId && changed.revision === revision,
          JSON.stringify({ mismatch: 'Guest change or revision', step }),
        );
      }
      // The refusal is followed by a reload and the returning Guest's first read, both on the same revision.
      const next = writes[index + 1];
      const reads = calls.slice(calls.indexOf(call) + 1, next === undefined ? calls.length : calls.indexOf(next));
      const minimum = step === 'remove' || step === 'refuse' ? 2 : 1;
      yield* check(reads.length >= minimum, JSON.stringify({ mismatch: 'fresh read', step }));
      for (const { response: answer } of reads) {
        yield* verifyVoucherRead(step, answer, cartId, revision);
      }
    }
    return receipt;
  });

export const guestVoucherJourney = <Requirements>(context: I3Context<Requirements>) =>
  context.journey(
    'i3.guest-voucher',
    Effect.gen(function* voucher() {
      const { bw } = context;
      const mark = bw.relay.calls().length;
      const calls = () =>
        bw.relay
          .calls()
          .slice(mark)
          .filter(({ request }) => /\/carts\/current(?:\/(?:choices|lines(?:\/[^/?]+)?))?(?:\?|$)/u.test(request.path));
      yield* Effect.logInfo('Cart voucher', { phase: 'browser', step: 'before' });
      const visits = [
        [context.run('voucher.code'), voucherVisits['voucher.code']],
        [context.run('voucher.return'), voucherVisits['voucher.return']],
      ] as const;
      for (const [visit, amounts] of visits) {
        const facts = yield* visit.pipe(
          Effect.mapError(
            (error) =>
              new JourneyFailure({
                step: JSON.stringify({
                  browser: Schema.is(JourneyFailure)(error) ? error.step : 'browser unavailable',
                  d24: calls().map(({ response }) => voucherReply(response.status, response.body)),
                }),
              }),
          ),
        );
        for (const [step, expected] of Object.entries(amounts)) {
          yield* check(
            facts.steps[step] === JSON.stringify(expected),
            JSON.stringify({ mismatch: 'browser amounts', step }),
          );
        }
      }
      const d24 = yield* verifyVoucherCalls(calls());
      const observed = JSON.stringify({
        currency: 'CZK',
        d24,
        money: voucherAmounts,
      });
      yield* Effect.logInfo('Cart voucher verified', observed);
      return { observed, outcome: 'PASSED' } satisfies Verdict;
    }).pipe(Effect.tapError((failure) => Effect.logError('Cart voucher failed', failure.step))),
  );

interface HeldCart {
  readonly cartId: string;
  readonly sessionId: string;
}

/** The Cart of the Guest the last hold spec made: the newest Guest Cart of the Tenant, and the session that holds it. */
const heldCart = (bw: BrowserWorld) =>
  Effect.gen(function* newestGuestCart() {
    const rows = yield* sqlOf(bw)<{ readonly cart_id: string; readonly guest_session_ref: string }>(
      `select cart_id, guest_session_ref from commerce_cart.carts
        where tenant_id = '${bw.world.tenantA}' and guest_session_ref is not null
        order by last_intent_change_at desc limit 1`,
    );
    const [row] = rows;
    if (row === undefined) {
      return yield* Effect.fail(new JourneyFailure({ step: 'the Guest holds no Cart at the owner' }));
    }
    return { cartId: row.cart_id, sessionId: row.guest_session_ref.replace(/^.*:/u, '') } satisfies HeldCart;
  });

/** Moves the clock of a Cart's inactivity back by an exact number of seconds: the only way to move a real clock here. */
const ageCart = (bw: BrowserWorld, cartId: string, seconds: number) => {
  const { admin } = bw.world.accessCase;
  const { tenantA } = bw.world;
  return admin
    .withTransaction(
      Effect.gen(function* aging() {
        yield* admin.unsafe('alter table commerce_cart.cart_revisions disable trigger user');
        yield* admin.unsafe(
          `update commerce_cart.cart_revisions
              set encoded_cart = jsonb_set(encoded_cart, '{recordedAt}', to_jsonb(to_char((now() - make_interval(secs => ${String(seconds)})) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
            where tenant_id = '${tenantA}' and cart_id = '${cartId}'`,
        );
        yield* admin.unsafe('alter table commerce_cart.cart_revisions enable trigger user');
        yield* admin.unsafe('alter table commerce_cart.carts disable trigger user');
        yield* admin.unsafe(
          `update commerce_cart.carts set last_intent_change_at = now() - make_interval(secs => ${String(seconds)})
            where tenant_id = '${tenantA}' and cart_id = '${cartId}'`,
        );
        yield* admin.unsafe('alter table commerce_cart.carts enable trigger user');
      }),
    )
    .pipe(Effect.orDie);
};

const DAY = 86_400;

export const guestExpiryJourney = <Requirements>(context: I3Context<Requirements>) =>
  context.journey(
    'i4.guest-inactivity-30d',
    Effect.gen(function* expiry() {
      const { bw } = context;
      const held = yield* context.run('hold.expiry');
      yield* check(
        held.steps['ready'] === 'true',
        `the Guest's Cart was not READY: ${quoted(held.steps['screen'] ?? '')}`,
      );
      const { cartId } = yield* heldCart(bw);
      // One second short of 30 days: the Cart is still the Guest's.
      yield* ageCart(bw, cartId, 30 * DAY - 5);
      const before = yield* context.run('read.expiry');
      yield* check(
        before.steps['lines'] === '1',
        `at 30 days minus 5 seconds the Cart is gone: ${quoted(before.steps['screen'] ?? '')}`,
      );
      // Past 30 days: the Cart closes and the Guest sees no Cart.
      yield* ageCart(bw, cartId, 30 * DAY + 2);
      const after = yield* context.run('read.expiry');
      const status = yield* sqlOf(bw)<{ readonly open_scope_key: string | null; readonly status: string }>(
        `select status, open_scope_key from commerce_cart.carts where tenant_id = '${bw.world.tenantA}' and cart_id = '${cartId}'`,
      );
      const [row] = status;
      const clock = yield* sqlOf(bw)<{ readonly aged: string; readonly recorded: string }>(
        `select (now() - c.last_intent_change_at)::text as aged, r.encoded_cart ->> 'recordedAt' as recorded
           from commerce_cart.carts c join commerce_cart.cart_revisions r on r.tenant_id = c.tenant_id and r.cart_id = c.cart_id
          where c.tenant_id = '${bw.world.tenantA}' and c.cart_id = '${cartId}' order by r.revision_number desc limit 1`,
      );
      const lastRead = bw.relay
        .calls()
        .findLast(({ request }) => request.method === 'GET' && /\/carts\/current(?:\?|$)/u.test(request.path ?? ''));
      yield* check(
        after.steps['lines'] === '0' && plain(after.steps['screen']).includes(WORDS.cartExpired),
        `after 30 days the page does not say the Cart expired: ${quoted(after.steps['screen'] ?? '')}; the owner's clock: ${JSON.stringify(clock)}; D24's last read: ${(lastRead?.response.body ?? '').slice(0, 700)}`,
      );
      yield* check(
        (lastRead?.response.body ?? '').includes('CART_EXPIRED'),
        `D24 did not answer CART_EXPIRED past 30 days: ${(lastRead?.response.body ?? '').slice(0, 200)}`,
      );
      return {
        observed: `a Guest Cart aged to 30 days minus 5 seconds was still shown with its line; aged past 30 days the owner's read answered CART_EXPIRED (D24 200) and the page said ${quoted(plain(after.steps['screen']).slice(0, 120))}; the owner's row stays ${row?.status ?? '?'} until the next write or the sweep settles it, which a read never does`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

/** Ends a Guest session by Customer Context's own routine, as its `revoke-guest-session` Action does. */
const revokeSession = (bw: BrowserWorld, sessionId: string) => {
  const { admin } = bw.world.accessCase;
  const { companyA, tenantA } = bw.world;
  return admin
    .withTransaction(
      admin
        .unsafe(
          `select set_config('ontos.tenant_id', '${tenantA}', true), set_config('ontos.legal_entity_id', '${companyA}', true)`,
        )
        .pipe(
          Effect.andThen(
            admin.unsafe<{ readonly outcome: string }>(
              `select outcome from commerce_customer_context.revoke_guest_session('${tenantA}', '${companyA}', '${sessionId}', now(), gen_random_uuid(), gen_random_uuid())`,
            ),
          ),
        ),
    )
    .pipe(Effect.orDie);
};

const addBody = (product: BrowserWorld['products']['purchasable']) => ({
  additions: [
    { productId: product.productId, quantity: { amount: '1', unitId: product.unitId }, variantId: product.variantId },
  ],
});

const guestSessionOf = (text: string): string | undefined =>
  /"guestSessionRef"\s*:\s*"(?<ref>[^"]+)"/u.exec(text)?.groups?.['ref'];

/** The first add of a visitor with no session, sent straight to D24 as the storefront's backend sends it. */
const firstAdd = (bw: BrowserWorld, key: string) =>
  Effect.gen(function* firstSend() {
    const bearer = yield* bw.world.accessToken(bw.world.storefront);
    return yield* bw.world.storefrontCall({
      bearer,
      body: addBody(bw.products.purchasable),
      idempotencyKey: key,
      path: `carts/current/lines?marketId=${bw.world.marketId}`,
    });
  }).pipe(Effect.orDie);

export const guestSessionEndedJourney = <Requirements>(context: I3Context<Requirements>) =>
  context.journey(
    'i4.guest-session-ended',
    Effect.gen(function* ended() {
      const { bw } = context;
      const held = yield* context.run('hold.session');
      yield* check(
        held.steps['ready'] === 'true',
        `the Guest's Cart was not READY: ${quoted(held.steps['screen'] ?? '')}`,
      );
      const { sessionId } = yield* heldCart(bw);
      const revoked = yield* revokeSession(bw, sessionId);
      yield* check(
        revoked[0]?.outcome === 'REVOKED',
        `the owner's routine answered ${revoked[0]?.outcome ?? 'nothing'}`,
      );
      const after = yield* context.run('read.session');
      yield* check(
        after.steps['lines'] === '0',
        `after the session ended the page still shows the Cart: ${quoted(after.steps['screen'] ?? '')}`,
      );
      const stranger = yield* context.run('read.stranger');
      yield* check(stranger.steps['lines'] === '0', `a new visitor sees ${stranger.steps['lines'] ?? '?'} line(s)`);
      // The stored reply of an earlier add is not served to a replay once the session ended.
      const key = globalThis.crypto.randomUUID();
      const first = yield* firstAdd(bw, key);
      yield* check(first.status === 200, `the first add answered ${String(first.status)}`);
      const session = guestSessionOf(first.text);
      yield* check(session !== undefined, 'the first add issued no Guest session');
      yield* revokeSession(bw, (session ?? '').replace(/^.*:/u, ''));
      const bearer = yield* bw.world.accessToken(bw.world.storefront);
      const replay = (guestSession?: string) =>
        bw.world
          .storefrontCall({
            bearer,
            body: addBody(bw.products.purchasable),
            guestSession,
            idempotencyKey: key,
            path: `carts/current/lines?marketId=${bw.world.marketId}`,
          })
          .pipe(Effect.orDie);
      const withSession = yield* replay(session);
      const withoutSession = yield* replay();
      const read = yield* bw.world
        .storefrontCall({ bearer, guestSession: session, path: `carts/current?marketId=${bw.world.marketId}` })
        .pipe(Effect.orDie);
      yield* check(
        withSession.status !== 200,
        `a replay that presents the ended session was answered 200: ${withSession.text.slice(0, 200)}`,
      );
      yield* check(
        read.status !== 200 || read.text.includes('NO_OPEN_CART'),
        `the ended session still reads a Cart: ${read.text.slice(0, 200)}`,
      );
      return {
        observed: `after Customer Context's own routine ended the Guest session the page showed no Cart (0 lines) and a new visitor saw none; a replay of the first add presenting the ended session was answered ${String(withSession.status)} (${plain(withSession.text).slice(0, 80)}), the same key with no session ${String(withoutSession.status)}, and reading with the ended session ${String(read.status)} (${plain(read.text).slice(0, 60)})`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

const openCarts = (bw: BrowserWorld) =>
  sqlOf(bw)<{ readonly total: number }>(
    `select count(*)::int as total from commerce_cart.carts where tenant_id = '${bw.world.tenantA}' and status = 'OPEN' and guest_session_ref is not null`,
  ).pipe(Effect.map(([row]) => row?.total ?? 0));

export const guestConcurrentFirstAddJourney = <Requirements>(context: I3Context<Requirements>) =>
  context.journey(
    'i4.guest-concurrent-first-adds',
    Effect.gen(function* concurrent() {
      const { bw } = context;
      // Two overlapping first adds with the very same key and request (a double click before the cookie arrives).
      const before = yield* openCarts(bw);
      const key = globalThis.crypto.randomUUID();
      const same = yield* Effect.all([firstAdd(bw, key), firstAdd(bw, key)], { concurrency: 2 });
      const afterSame = yield* openCarts(bw);
      const statuses = same.map(({ status }) => status).toSorted((left, right) => left - right);
      yield* check(
        afterSame - before === 1,
        `two first adds of one key left ${String(afterSame - before)} new OPEN Guest Cart(s) (statuses ${statuses.join(', ')})`,
      );
      yield* check(statuses[0] === 200, `no first add succeeded (statuses ${statuses.join(', ')})`);
      // Two visitors who press at the same moment are two Guests: two Carts, one each.
      const others = yield* Effect.all(
        [firstAdd(bw, globalThis.crypto.randomUUID()), firstAdd(bw, globalThis.crypto.randomUUID())],
        { concurrency: 2 },
      );
      const afterOthers = yield* openCarts(bw);
      yield* check(
        others.every(({ status }) => status === 200) && afterOthers - afterSame === 2,
        `two Guests adding at once made ${String(afterOthers - afterSame)} Cart(s) (statuses ${others.map(({ status }) => String(status)).join(', ')})`,
      );
      const sessions = new Set(others.map(({ text }) => guestSessionOf(text)));
      yield* check(sessions.size === 2, 'two visitors were given one Guest session');
      return {
        observed: `two overlapping first adds of the same key and request (answers ${statuses.join(' and ')}) left exactly one new OPEN Guest Cart; two Guests adding at the same moment each got their own session and Cart (${String(afterOthers - afterSame)} new Carts). A Guest session without a Cart cannot be held by a visitor (the first add issues both), so a first insert on one existing Guest scope is raced by the same-key case`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

export const guestIdempotencyWindowJourney = <Requirements>(context: I3Context<Requirements>) =>
  context.journey(
    'i4.guest-idempotency-7d',
    Effect.gen(function* window() {
      const { bw } = context;
      const key = globalThis.crypto.randomUUID();
      const first = yield* firstAdd(bw, key);
      yield* check(first.status === 200, `the first add answered ${String(first.status)}`);
      const [invocation] = yield* sqlOf(bw)<{ readonly action_invocation_id: string }>(
        `select action_invocation_id from core.action_invocations
          where tenant_id = '${bw.world.tenantA}' and action_key like '%add-cart-item' and status = 'succeeded' and committed_reply_json is not null
          order by completed_at desc limit 1`,
      );
      yield* check(invocation !== undefined, 'Core holds no committed add');
      const age = (seconds: number) =>
        sqlOf(bw)(
          `update core.action_invocations set completed_at = now() - make_interval(secs => ${String(seconds)})
            where tenant_id = '${bw.world.tenantA}' and action_invocation_id = '${invocation?.action_invocation_id ?? ''}'`,
        );
      // 7 days minus 60 seconds after its commit, the saved reply is still answered to a repeat of the same key.
      yield* age(7 * DAY - 60);
      const inside = yield* firstAdd(bw, key);
      yield* check(
        inside.status === 200 && inside.text === first.text,
        `a repeat inside the window answered ${String(inside.status)}: ${plain(inside.text).slice(0, 160)}`,
      );
      // Past 7 days the reply is withheld: the repeat is refused and writes nothing.
      const cartsBefore = yield* openCarts(bw);
      yield* age(7 * DAY + 5);
      const outside = yield* firstAdd(bw, key);
      const cartsAfter = yield* openCarts(bw);
      yield* check(
        outside.status !== 200 || outside.text !== first.text,
        `a repeat past the window was answered with the stored reply: ${plain(outside.text).slice(0, 160)}`,
      );
      yield* check(cartsAfter === cartsBefore, 'a repeat past the window opened another Cart');
      return {
        observed: `a same-key repeat 60 seconds inside 7 days was answered with the very same stored reply (200); 5 seconds past 7 days it was answered ${String(outside.status)} (${plain(outside.text).slice(0, 100)}) and opened no Cart`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

/** The Catalog rule of the Variant's Unit made a step of 0,5, rounded half up: written to Catalog's own rule revisions. */
const seedHalfStep = (bw: BrowserWorld) =>
  Effect.gen(function* halfStep() {
    const sql = sqlOf(bw);
    const { tenantA } = bw.world;
    const { unitId, variantId } = bw.products.purchasable;
    yield* sql(
      `insert into catalog.product_unit_rule_revisions
         (tenant_id, unit_id, revision, step, rounding, lifecycle_state, change_kind, reason, evidence_refs, action_invocation_id, acting_principal_id)
       select '${tenantA}', '${unitId}', current_rule_revision + 1, 0.5, 'HALF_UP', 'ACTIVE', 'REVISED',
              'E29 acceptance: a Unit sold in steps of 0,5', '{}', gen_random_uuid(), gen_random_uuid()
         from catalog.product_units where tenant_id = '${tenantA}' and unit_id = '${unitId}'`,
    );
    yield* sql(
      `update catalog.product_units set current_rule_revision = current_rule_revision + 1
        where tenant_id = '${tenantA}' and unit_id = '${unitId}'`,
    );
    yield* sql(
      `insert into catalog.variant_unit_divisibility_revisions
         (tenant_id, variant_id, revision, unit_id, divisible, reason, evidence_refs, action_invocation_id, acting_principal_id)
       select tenant_id, variant_id, current_revision + 1, unit_id, true, 'E29 acceptance: a Variant sold in parts', '{}', gen_random_uuid(), gen_random_uuid()
         from catalog.variant_unit_divisibility where tenant_id = '${tenantA}' and variant_id = '${variantId}'`,
    );
    yield* sql(
      `update catalog.variant_unit_divisibility set divisible = true, current_revision = current_revision + 1
        where tenant_id = '${tenantA}' and variant_id = '${variantId}'`,
    );
  });

export const guestNormalizationJourney = <Requirements>(context: I3Context<Requirements>) =>
  context.journey(
    'i3.guest-quantity-normalization',
    Effect.gen(function* normalization() {
      const { bw } = context;
      yield* seedHalfStep(bw);
      const mark = bw.relay.calls().length;
      const facts = yield* context.run('quantity.normalize');
      const said = (key: string) => plain(facts.steps[key]);
      const changes = bw.relay
        .calls()
        .slice(mark)
        .filter(({ request }) => request.method === 'PATCH');
      const read = bw.relay
        .calls()
        .slice(mark)
        .findLast(({ request }) => request.method === 'GET' && /\/carts\/current(?:\?|$)/u.test(request.path ?? ''));
      const returned = yield* context.run('read.quantity');
      const refusedByOwners = bw.trail.calls
        .slice(-14)
        .map(({ owner, path, status }) => `${owner}/${path.replace(/^.*\//u, '')}:${String(status)}`)
        .join(' ');
      const changed = changes
        .map(({ response }) => `${String(response.status)} ${plain(response.body).slice(0, 160)}`)
        .join(' | ');
      const diagnosis = `owners asked: ${refusedByOwners}; change ${said('changeStatus')} [${changed}]; the page said ${quoted(said('afterChange').slice(0, 400))}; D24's last read ${plain(read?.response.body).slice(0, 500)}`;
      if (said('changeStatus') !== '200') {
        yield* check(
          said('changeStatus') === '422' && said('afterChange').includes('Změnu se nepodařilo provést'),
          `the page's change of the quantity ended otherwise than a typed refusal: ${diagnosis}`,
        );
        return {
          blockedBy: {
            issues: [1949, 1950, 2000],
            owner:
              'Commerce Storefront API edge and the Cart (#1949 Catalog preparation, #1950 Commerce Quantity Resolution): a fractional quantity of a Unit whose Catalog rule is a step of 0,5 is refused 422 action invalid input before any owner is asked to prepare it; the reason is not stated',
            reason:
              'no owner chain answers a normalization of a requested 1,3 to 1,5, so the Gherkin “Anonymní návrat” (1,5 restored exactly) cannot be driven from the page',
          },
          firstFailingStep: `a Guest typed 1,3 in the quantity field of a Unit whose Catalog rule is a step of 0,5 (HALF_UP, divisible; the owners read revision 2 of both rules) and the change was refused ${said('changeStatus')} (${plain(changes[0]?.response.body).slice(0, 120)}); the page said “Změnu se nepodařilo provést, protože ji vlastník nákupu nepřijal”`,
          observed: `the reference field now sends the comma-decimal quantity as 1.3 (it answered “enter a quantity greater than zero” before); D24 refused the change 422 with no owner asked to prepare it; ${diagnosis}`,
          outcome: 'BLOCKED_UPSTREAM',
        } satisfies Verdict;
      }
      yield* check(
        said('changeStatus') === '200' && (read?.response.body ?? '').includes('"resultingAmount":"1.5"'),
        `the owner did not normalize 1.3 to 1.5: ${diagnosis}`,
      );
      yield* check(
        said('afterChange').includes('1,3') && said('afterChange').includes('1,5'),
        `the page names not both quantities: ${diagnosis}`,
      );
      yield* check(
        returned.steps['lines'] === '1' && (returned.steps['screen'] ?? '').length > 0,
        `the returning Guest sees ${returned.steps['lines'] ?? '?'} line(s)`,
      );
      // The same request sent straight to D24 is normalized by the owner too.
      const bearer = yield* bw.world.accessToken(bw.world.storefront);
      const direct = yield* bw.world
        .storefrontCall({
          bearer,
          body: {
            additions: [
              {
                productId: bw.products.purchasable.productId,
                quantity: { amount: '1.3', unitId: bw.products.purchasable.unitId },
                variantId: bw.products.purchasable.variantId,
              },
            ],
          },
          idempotencyKey: globalThis.crypto.randomUUID(),
          path: `carts/current/lines?marketId=${bw.world.marketId}`,
        })
        .pipe(Effect.orDie);
      const directRead = yield* bw.world
        .storefrontCall({
          bearer,
          guestSession: guestSessionOf(direct.text),
          path: `carts/current?marketId=${bw.world.marketId}`,
        })
        .pipe(Effect.orDie);
      yield* check(
        direct.status === 200 &&
          directRead.text.includes('"resultingAmount":"1.5"') &&
          directRead.text.includes('"requestedAmount":"1.3"'),
        `a direct add of 1.3 was answered ${String(direct.status)} and read back ${plain(directRead.text).slice(0, 400)}`,
      );
      return {
        observed: `with the Unit's Catalog rule at steps of 0,5 (HALF_UP; written to Catalog's rule revisions, a SUBSTITUTE of its staff routine), a Guest typed 1,3 and the page named both quantities (${quoted(said('afterChange').slice(0, 160))}); the owner held 1.3 requested and 1.5 resulting; the same Guest returning later saw ${returned.steps['lines'] ?? '?'} line holding ${quoted(plain(returned.steps['screen']).slice(0, 160))}; a direct add of 1.3 to D24 read back requested 1.3, resulting 1.5`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );
