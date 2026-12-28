import { stripVTControlCharacters } from 'node:util';

import { Clock, Effect, FileSystem, Path, Schema } from 'effect';
import type { PlatformError } from 'effect/PlatformError';
import type { ChildProcessSpawner } from 'effect/process';

import { runCommand } from '../deployments.ts';
import type { DeploymentStartupFailure } from '../deployments.ts';
import { appDirectory } from '../repository.ts';
import { FactsJson, INPUT_VARIABLE, OUTPUT_VARIABLE, PORT_VARIABLE, WORDS } from './browser-facts.ts';
import type { Facts } from './browser-facts.ts';
import { writeBrowserInput } from './browser-spec.ts';
import type { BrowserWorld } from './browser-world.ts';
import type { JourneyRecord } from './cart-acceptance-model.mts';
import { check, JourneyFailure } from './journey-failure.ts';

/*
 * The Retail journeys of a customer who signs in through the sign-in page (E29 #1906, #1998; lane w85). Chromium fills the
 * real form of the reference Storefront with the e-mail and the password of the customer's portal account; the
 * storefront's own backend keeps the session cookie the portal answers. This side places the owner changes between the
 * phases (a Cart right revoked or granted through Customer Context's own Actions over HTTP) and judges what the visitor
 * saw against what D24 and the Cart owner answered. A journey is FAILED only when the page or an owner does something no
 * scenario expects.
 */
const SHELL_DIRECTORY = 'apps/shell-super-app';
const CONFIG = 'playwright-cart-browser.config.mts';
const API = '/commerce-storefront-api-api/storefront/v1';
const FIXTURE = 'Fixture product';
const SESSION_HEADER = 'ontos-customer-session';
const EXERCISE = 'retail.exercise';
const KEEP = { ONTOS_CART_SIGNIN_KEEP: '1' } as const;
const PREPARE = 'retail.cart.prepare';
const READ = 'retail.cart.read';
/** The portal's sign-in budget and how many sign-ins each spec makes. */
const MAX_SIGN_INS = 5;
const SIGN_IN_QUIET_MILLIS = 60_000;
const SIGN_INS = new Map([
  ['signin.lifecycle', 2],
  ['signin.reads-only', 2],
  ['signin.second-device', 2],
]);

/** The portal resets an account's whole burst after a quiet minute, not one sign-in at a time. */
export const planSignInSpec = (burst: { readonly count: number; readonly lastAt: number }, id: string, now: number) => {
  const needed = SIGN_INS.get(id) ?? 1;
  const remaining = burst.lastAt + SIGN_IN_QUIET_MILLIS - now;
  if (remaining <= 0) {
    return { count: needed, waitMillis: 0 };
  }
  const count = burst.count + needed;
  return count > MAX_SIGN_INS ? { count: needed, waitMillis: remaining } : { count, waitMillis: 0 };
};

type Verdict = Pick<JourneyRecord, 'blockedBy' | 'firstFailingStep' | 'observed' | 'outcome'>;
type Failure = DeploymentStartupFailure | JourneyFailure | PlatformError;
/** What running a spec needs of the platform. */
type Spawns = ChildProcessSpawner.ChildProcessSpawner;

export interface OwnerCart {
  readonly id: string;
  readonly lastChange: string;
  readonly open: boolean;
  readonly revision: number;
  readonly status: string;
  /** The text of the current revision's cart, to count the lines and read the quantities. */
  readonly text: string;
}

interface Answer {
  readonly status: number;
  readonly text: string;
}

/** What the journeys place or read at the owners, over the world the test made. */
export interface SignInKit {
  /** The Carts of the customer's Principal, from the Cart owner's own tables, oldest change first. */
  readonly carts: Effect.Effect<readonly OwnerCart[]>;
  /** A Cart right granted or revoked through the owner's Action; the raw answer. */
  readonly change: (code: typeof PREPARE | typeof READ, change: 'grant' | 'revoke') => Effect.Effect<Answer>;
  /** The account of the customer. */
  readonly customer: { readonly email: string; readonly password: string };
  /** The Guest Carts of the Tenant, from the Cart owner's own tables. */
  readonly guestCarts: Effect.Effect<readonly OwnerCart[]>;
  /** The account that holds no role. */
  readonly other: { readonly email: string; readonly password: string };
  readonly revokeBinding: Effect.Effect<Answer>;
  /** The portal roles Core holds for the customer now, by key. */
  readonly roles: Effect.Effect<readonly string[]>;
}

type Run = (
  id: string,
  environment?: Readonly<Record<string, string>>,
  who?: 'customer' | 'other',
) => Effect.Effect<Facts, Failure, Spawns>;

interface Context {
  readonly bw: BrowserWorld;
  readonly kit: SignInKit;
  readonly run: Run;
}

const said = (facts: Facts, key: string): string => facts.steps[key] ?? '';
const refused = (status: number | string | undefined): boolean => String(status) === '403';
const ok = (status: string | undefined): boolean => /^2\d\d$/u.test(status ?? '');
const quoted = (text: string): string => `“${text.trim()}”`;
const openOf = (carts: readonly OwnerCart[]) => carts.find(({ open }) => open);
const linesOf = (cart: OwnerCart | undefined): number => (cart?.text.match(/"selection"/gu) ?? []).length;
const quantitiesOf = (cart: OwnerCart | undefined): string =>
  [...(cart?.text.matchAll(/"amount"\s*:\s*"(?<amount>[\d.]+)"/gu) ?? [])]
    .map(({ groups }) => groups?.['amount'] ?? '')
    .join(',');
const isAddition = ({ method, path }: { readonly method: string; readonly path: string }) =>
  method === 'POST' && /\/carts\/current\/lines(?:\?|$)/u.test(path);

/** The lines of a Playwright run's output that name why it failed. */
const failureLines = (text: string): string =>
  text
    .split('\n')
    .map((line) => stripVTControlCharacters(line).trim())
    .filter((line) => /error|waiting|locator|expect|timeout|received|expected/iu.test(line))
    .slice(0, 6)
    .join(' | ')
    .slice(0, 900);

const failureText = (error: Failure): string => (Schema.is(JourneyFailure)(error) ? error.step : error.message);

/** One phase of the rights matrix, read from the facts of `retail.exercise`. */
const phaseOf = (facts: Facts) => ({
  add: facts.add,
  change: said(facts, 'change'),
  read: said(facts, 'read'),
  readAfterAdd: said(facts, 'readAfterAdd'),
  removeStatus: said(facts, 'removeStatus'),
});

/** What D24 answered to the writes of a span of the run, by operation: the owner's answer, not the page's. */
const writesSince = (bw: BrowserWorld, mark: number) => {
  const answers = bw.relay
    .calls()
    .slice(mark)
    .filter(({ request }) => request.path.includes('/carts/current/lines'));
  const statusOf = (method: string) =>
    answers.find(({ request }) => request.method?.toUpperCase() === method)?.response.status.toString() ?? 'none';
  return { add: statusOf('POST'), change: statusOf('PATCH'), remove: statusOf('DELETE') };
};

/** The page of one phase and what D24 said to its writes. */
const exercise = Effect.fn('SignInJourneys.exercise')(function* exercise(ctx: Context) {
  const mark = ctx.bw.relay.calls().length;
  const facts = yield* ctx.run(EXERCISE, KEEP);
  const since = ctx.bw.relay.calls().slice(mark);
  const trail = since
    .map(({ request, response }) => `${request.method} ${request.path.slice(-70)} ${String(response.status)}`)
    .join(' ; ');
  return { facts, phase: phaseOf(facts), trail, writes: writesSince(ctx.bw, mark) };
});

const owned = (ctx: Context) => ctx.kit.carts.pipe(Effect.map(openOf));

const accepted = (what: string, answer: Answer) =>
  check(answer.status === 200, `${what} answered ${String(answer.status)} ${answer.text.slice(0, 700)}`);

const lifecycleJourney = Effect.fn('SignInJourneys.lifecycle')(function* lifecycleJourney(ctx: Context) {
  const { bw, kit } = ctx;
  const mark = bw.relay.calls().length;
  const facts = yield* ctx.run('signin.lifecycle');
  const { add, cart } = facts;
  yield* check(said(facts, 'signInCookieBefore') === 'none', 'the browser held a customer session before the sign-in');
  yield* check(
    said(facts, 'landed').startsWith(bw.products.purchasable.path),
    `the sign-in did not return to the page it was asked from: ${said(facts, 'landed')}`,
  );
  yield* check(
    said(facts, 'signInCookie').startsWith('HttpOnly Secure '),
    `the session cookie the storefront set is ${said(facts, 'signInCookie')}, not HttpOnly and Secure`,
  );
  yield* check(said(facts, 'scriptSeesSession') === 'false', 'the page script could read the session');
  yield* check(said(facts, 'pageHasPassword') === 'false', 'the page held the password after the sign-in');
  yield* check(add?.state === 'ADDED', `the signed-in add said ${quoted(add?.text ?? '')} (${String(add?.status)})`);
  const shown = said(facts, 'afterAdd');
  yield* check(
    cart?.state === 'LINES' && shown.includes(FIXTURE) && shown.includes('100,00'),
    `the Cart does not show the line and its price: ${shown.slice(0, 200)}`,
  );
  yield* check(
    said(facts, 'ready') === 'true' && said(facts, 'continueEnabled') === 'true',
    `the Cart is not ready to continue: ${shown.slice(0, 300)}`,
  );
  yield* check(
    said(facts, 'afterContinue').includes(WORDS.checkoutAllowed),
    `Continue said: ${said(facts, 'afterContinue').slice(0, 200)}`,
  );
  yield* check(
    said(facts, 'quantityChanged') === '3' && said(facts, 'quantityAfterReload') === '3',
    `the changed quantity did not survive the reload (${said(facts, 'quantityChanged')}, ${said(facts, 'quantityAfterReload')})`,
  );
  yield* check(ok(said(facts, 'changeStatus')), `the change answered ${said(facts, 'changeStatus')}`);
  yield* check(said(facts, 'cookieAfterSignOut') === 'none', 'the session cookie stayed after the sign-out');
  yield* check(
    said(facts, 'cartSignedOutShowsLine') === 'false',
    'the signed-out visitor was shown the customer’s line',
  );
  yield* check(
    said(facts, 'cartAfterSignInAgain') === 'LINES' && said(facts, 'quantityAfterSignInAgain') === '3',
    `after the second sign-in the Cart shows ${said(facts, 'cartAfterSignInAgain')} with quantity ${said(facts, 'quantityAfterSignInAgain')}, not the own Cart with 3`,
  );
  yield* check(
    ok(said(facts, 'removeStatus')) && said(facts, 'afterRemoval') === 'EMPTY',
    'the removal of the last line did not leave the empty Cart',
  );
  const sessions = bw.relay
    .calls()
    .slice(mark)
    .filter(({ request }) => request.path.includes('/carts/current'))
    .map(({ request }) => request.headers?.[SESSION_HEADER] ?? '');
  yield* check(
    sessions.some((header) => header.startsWith('commerce-portal.session_token=')),
    'no Cart request of the backend carried the portal session',
  );
  const carts = yield* kit.carts;
  yield* check(
    carts.length === 1 && carts[0]?.open === true && linesOf(carts[0]) === 0,
    `the owner holds ${String(carts.length)} Carts for the customer, the open one with ${String(linesOf(carts[0]))} lines`,
  );
  return {
    observed: `signed in through the page (cookie ${said(facts, 'signInCookie')}, back on ${said(facts, 'landed')}), add ADDED, the Cart shows the line, 100,00 Kč and READY, Continue said it may go on, quantity 3 kept over a reload, sign-out ended the session cookie and showed the visitor no line, the second sign-in restored the own Cart with quantity 3, the removal left the owner's empty open Cart (one Cart of the Principal)`,
    outcome: 'PASSED',
  } satisfies Verdict;
});

const secondDeviceJourney = Effect.fn('SignInJourneys.secondDevice')(function* secondDeviceJourney(ctx: Context) {
  const facts = yield* ctx.run('signin.second-device');
  yield* check(facts.add?.state === 'ADDED', `the first device’s add said ${quoted(facts.add?.text ?? '')}`);
  yield* check(
    said(facts, 'secondDevice') === 'LINES' && said(facts, 'secondShowsLine') === 'true',
    `a second device signed in as the same customer shows ${said(facts, 'secondDevice')} (line ${said(facts, 'secondShowsLine')}: ${said(facts, 'secondScreen').slice(0, 300)}), not the own Cart`,
  );
  yield* check(
    said(facts, 'secondChange') !== '' && said(facts, 'firstSeesChange') === said(facts, 'secondChange'),
    `the change of the second device (${said(facts, 'secondChange')}) shows ${said(facts, 'firstSeesChange')} on the first`,
  );
  yield* check(
    said(facts, 'secondAfterFirstSignedOut') === 'LINES' &&
      said(facts, 'secondQuantityAfter') === said(facts, 'secondChange'),
    'the sign-out of the first device ended the session of the second',
  );
  return {
    observed:
      'two devices signed in through the page with the same account hold two sessions of one Cart: the second restored the own Cart, its change showed on the first, and signing the first out left the second signed in with the Cart',
    outcome: 'PASSED',
  } satisfies Verdict;
});

const oldSessionJourney = Effect.fn('SignInJourneys.oldSession')(function* oldSessionJourney(ctx: Context) {
  const guestsBefore = yield* ctx.kit.guestCarts;
  const before = yield* owned(ctx);
  const facts = yield* ctx.run('signin.old-session');
  yield* check(
    said(facts, 'copyBefore') === 'LINES',
    `the same session on a second device showed ${said(facts, 'copyBefore')} before the sign-out`,
  );
  // The first request of the old session is a write: the owner ends it (no Cart is written, no Guest Cart takes over).
  yield* check(
    !said(facts, 'copyAdd').startsWith('ADDED'),
    `the old session added a line after the sign-out: ${said(facts, 'copyAdd')} (${said(facts, 'copyAddText').slice(0, 160)})`,
  );
  const guestsAfter = yield* ctx.kit.guestCarts;
  yield* check(guestsAfter.length === guestsBefore.length, 'the refused old session fell back to a Guest Cart');
  const after = yield* owned(ctx);
  // The first device's own add is the one change of the journey; the old session adds none.
  yield* check(
    after?.revision === (before?.revision ?? 0) + 1,
    `the old session wrote to the owner Cart (revision ${String(before?.revision)} -> ${String(after?.revision)}, the first device's add being the one expected change)`,
  );
  yield* check(
    said(facts, 'copyAfterShowsLine') === 'false',
    `after the sign-out the old session is shown the customer’s line: ${said(facts, 'copyScreen').slice(0, 200)}`,
  );
  return {
    observed: `a copy of the session worked until the first device signed out through the page; its next add answered ${said(facts, 'copyAdd')} (“${said(facts, 'copyAddText').slice(0, 100)}”), wrote nothing, took no Guest Cart and the Cart screen then showed ${said(facts, 'copyAfter')} (${said(facts, 'copyCalls')}): the session was ended at the owner`,
    outcome: 'PASSED',
  } satisfies Verdict;
});

const oldTabJourney = Effect.fn('SignInJourneys.oldTab')(function* oldTabJourney(ctx: Context) {
  const before = yield* owned(ctx);
  const facts = yield* ctx.run('signin.old-tab');
  yield* check(facts.add?.state === 'ADDED', `the add said ${quoted(facts.add?.text ?? '')}`);
  yield* check(
    ['401', '403', 'none'].includes(said(facts, 'oldTabChangeStatus')),
    `the old tab’s change answered ${said(facts, 'oldTabChangeStatus')}, not a refusal`,
  );
  const after = yield* owned(ctx);
  // The first device's add is the one change of the journey; the old tab's quantity 99 is written nowhere.
  yield* check(
    after?.revision === (before?.revision ?? 0) + 1 && !quantitiesOf(after).split(',').includes('99'),
    `the old tab wrote to the owner Cart (revision ${String(before?.revision)} -> ${String(after?.revision)}, quantities ${quantitiesOf(after)})`,
  );
  return {
    observed: `after another tab signed out, the old tab's change answered ${said(facts, 'oldTabChangeStatus')} and the page said “${said(facts, 'oldTabScreen').slice(0, 160)}”; the owner Cart quantities are ${quantitiesOf(after)} (before the old tab: ${quantitiesOf(before)})`,
    outcome: 'PASSED',
  } satisfies Verdict;
});

const inactivityJourney = Effect.fn('SignInJourneys.inactivity')(function* inactivityJourney(ctx: Context) {
  const start = yield* owned(ctx);
  yield* check(start !== undefined, 'the customer has no open Cart to watch');
  yield* ctx.run('signin.reads-only');
  const afterReads = yield* owned(ctx);
  yield* check(
    afterReads?.lastChange === start?.lastChange && afterReads?.revision === start?.revision,
    `reads, sign-out and sign-in moved the owner's clock (${start?.lastChange ?? ''} -> ${afterReads?.lastChange ?? ''}) or revision`,
  );
  yield* ctx.run(EXERCISE, KEEP);
  const afterChange = yield* owned(ctx);
  yield* check(
    afterChange !== undefined &&
      afterReads !== undefined &&
      new Date(afterChange.lastChange).getTime() > new Date(afterReads.lastChange).getTime(),
    'a successful change did not move the owner’s clock',
  );
  return {
    observed: `reads, a sign-out and a new sign-in left the owner's last intent change at ${afterReads?.lastChange ?? ''} (revision ${String(afterReads?.revision)}); a successful change through the page moved it to ${afterChange?.lastChange ?? ''}. The 90 days themselves are the owner's (Cart owner tests; no process clock is shifted here)`,
    outcome: 'PASSED',
  } satisfies Verdict;
});

/** Both rights, then only read (prepare revoked): the writes are refused and nothing is written. */
const readOnlyPhase = Effect.fn('SignInJourneys.readOnly')(function* readOnlyPhase(ctx: Context) {
  yield* accepted('revoking prepare', yield* ctx.kit.change(PREPARE, 'revoke'));
  const quantities = quantitiesOf(yield* owned(ctx));
  const { facts, phase, trail, writes } = yield* exercise(ctx);
  yield* check(
    phase.read === 'LINES' && writes.add === '403' && writes.change === '403',
    `with read only: the Cart screen shows ${phase.read}, D24 answered the add ${writes.add} and the change ${writes.change}; the read must be allowed and every write 403`,
  );
  yield* check(
    phase.add?.state === 'FORBIDDEN',
    `the page said ${quoted(phase.add?.text ?? '')} (${String(phase.add?.status)}) to the refused add [D24: ${trail}] [browser: ${said(facts, 'calls')}] [${said(facts, 'bodies').slice(0, 500)}]`,
  );
  yield* check(quantitiesOf(yield* owned(ctx)) === quantities, 'a refused write changed the owner Cart');
  return 'read only: read allowed, add/change 403 at D24, the page says the Cart is not available to the customer, nothing written';
});

/** Only prepare (read revoked): the Cart screen is refused and the reply of a write discloses nothing of the Cart. */
const prepareOnlyPhase = Effect.fn('SignInJourneys.prepareOnly')(function* prepareOnlyPhase(ctx: Context) {
  yield* accepted('granting prepare', yield* ctx.kit.change(PREPARE, 'grant'));
  yield* accepted('revoking read', yield* ctx.kit.change(READ, 'revoke'));
  const { facts, phase, writes } = yield* exercise(ctx);
  yield* check(
    phase.read === 'FORBIDDEN',
    `without the read right the Cart screen shows ${phase.read}, not the refusal`,
  );
  const leaked = said(facts, 'addBodies');
  yield* check(
    !leaked.includes(FIXTURE) && !/"amount"/u.test(leaked) && !/"lineId"/u.test(leaked),
    `the reply of the add without the read right disclosed the Cart: ${leaked.slice(0, 200)}`,
  );
  return `prepare only: read refused, the add answered ${writes.add} at D24 and the reply discloses nothing of the Cart`;
});

/** No right at all (prepare revoked as well): every operation is refused, the roles stay while the binding stands. */
const noRightPhase = Effect.fn('SignInJourneys.noRight')(function* noRightPhase(ctx: Context) {
  yield* accepted('revoking prepare again', yield* ctx.kit.change(PREPARE, 'revoke'));
  const quantities = quantitiesOf(yield* owned(ctx));
  const { phase, writes } = yield* exercise(ctx);
  yield* check(
    phase.read === 'FORBIDDEN' && writes.add === '403',
    `with no right: the Cart screen shows ${phase.read}, D24 answered the add ${writes.add}`,
  );
  yield* check(quantitiesOf(yield* owned(ctx)) === quantities, 'a write without any right changed the owner Cart');
  const roles = yield* ctx.kit.roles;
  yield* check(
    roles.includes('commerce.cart.customer'),
    `Core no longer holds commerce.cart.customer (${roles.join(', ')})`,
  );
  return 'none: read refused, add 403, the binding still holds its roles';
});

/** Both Cart rights granted again, whatever a journey left: the next journey starts from the standard grants. */
const grantBoth = (ctx: Context) =>
  Effect.all([ctx.kit.change(READ, 'grant'), ctx.kit.change(PREPARE, 'grant')], { concurrency: 1 }).pipe(Effect.asVoid);

const rightsJourney = Effect.fn('SignInJourneys.rights')(function* rightsJourney(ctx: Context) {
  const both = yield* exercise(ctx);
  yield* check(
    both.phase.add?.state === 'ADDED' && both.writes.add === '200' && both.writes.change === '200',
    `with both rights the add was ${both.phase.add?.state ?? ''} (D24 ${both.writes.add}), the change D24 ${both.writes.change} [${both.trail}]`,
  );
  const readOnly = yield* readOnlyPhase(ctx);
  const prepareOnly = yield* prepareOnlyPhase(ctx);
  const none = yield* noRightPhase(ctx);
  yield* accepted('granting read again', yield* ctx.kit.change(READ, 'grant'));
  yield* accepted('granting prepare again', yield* ctx.kit.change(PREPARE, 'grant'));
  const restored = yield* exercise(ctx);
  yield* check(
    restored.phase.add?.state === 'ADDED' && restored.writes.change === '200',
    `after both rights were granted again the add said ${restored.phase.add?.state ?? ''}, the change D24 ${restored.writes.change}`,
  );
  const lines = [
    'both: read, add and change allowed (D24 200)',
    readOnly,
    prepareOnly,
    none,
    'both granted again: read, add, change allowed',
  ];
  return { observed: lines.join('; '), outcome: 'PASSED' } satisfies Verdict;
});

/** D24 saw the applied addition and, with the very same key, the repeat that was refused. */
const sawAppliedThenRefused = (bw: BrowserWorld, mark: number) => {
  const posts = bw.relay
    .calls()
    .slice(mark)
    .filter(({ request }) => isAddition({ method: request.method ?? '', path: request.path ?? '' }));
  const statuses = posts.map(({ response }) => String(response.status)).join(', ');
  const keys = posts.map(({ request }) => request.headers?.['idempotency-key']);
  return check(
    posts.length === 2 && statuses === '200, 403' && keys[0] !== undefined && keys[0] === keys[1],
    `D24 saw the additions ${statuses} with the keys ${keys.join(', ')}, not the applied one and the refused repeat with the very same key`,
  );
};

/** The reply of the next addition is lost, and the right is removed just before its repeat reaches D24. */
const armLostReplyThenRevoke = ({ bw, kit }: Context) => {
  bw.relay.loseNextReply(isAddition);
  const seen = { additions: 0 };
  bw.relay.beforeNext((call) => {
    if (!isAddition(call)) {
      return false;
    }
    seen.additions += 1;
    return seen.additions === 2;
  }, kit.change(PREPARE, 'revoke').pipe(Effect.asVoid));
};

const revokedBetweenJourney = Effect.fn('SignInJourneys.revokedBetween')(function* revokedBetweenJourney(ctx: Context) {
  const { bw, kit } = ctx;
  const mark = bw.relay.calls().length;
  const before = yield* owned(ctx);
  armLostReplyThenRevoke(ctx);
  const facts = yield* ctx.run('retail.lost-reply-revoked');
  const { retry } = facts;
  yield* check(
    facts.add?.state === 'UNCERTAIN' &&
      retry !== undefined &&
      (refused(retry.status) || retry.state === 'FORBIDDEN') &&
      retry.state !== 'ADDED',
    `the first reply was lost; the repeat after the right was removed answered ${String(retry?.status)} and the page said ${quoted(retry?.text ?? '')}`,
  );
  yield* sawAppliedThenRefused(bw, mark);
  const after = yield* owned(ctx);
  yield* check(
    after?.revision === (before?.revision ?? 0) + 1,
    `the owner Cart went from revision ${String(before?.revision)} to ${String(after?.revision)}: exactly the one original effect was expected`,
  );
  yield* accepted('granting prepare back', yield* kit.change(PREPARE, 'grant'));
  return {
    observed: `the add was applied once (revision ${String(before?.revision)} -> ${String(after?.revision)}), its reply was lost, the right was removed through the owner's Action before the repeat, and the repeat with the very same key was refused ${String(retry?.status)} (the page said ${quoted(retry?.text ?? '')}); the owner holds no second effect`,
    outcome: 'PASSED',
  } satisfies Verdict;
});

/** A Guest adds in a browser and signs in with an account; the owner's Carts before and after, and what the page showed. */
const transferRun = Effect.fn('SignInJourneys.transferRun')(function* transferRun(
  ctx: Context,
  choice: 'empty' | 'guest' | 'retail',
) {
  const retailBefore = yield* owned(ctx);
  const facts = yield* ctx.run(
    'retail.guest-to-retail',
    choice === 'empty' ? {} : { ONTOS_CART_SIGNIN_CHOICE: choice },
  );
  const retailAfter = yield* owned(ctx);
  const guest = (yield* ctx.kit.guestCarts).at(-1);
  yield* check(facts.add?.state === 'ADDED', `the Guest add said ${quoted(facts.add?.text ?? '')}`);
  return { facts, guest, retailAfter, retailBefore };
});

const emptyTransferJourney = Effect.fn('SignInJourneys.transferEmpty')(function* emptyTransferJourney(ctx: Context) {
  const { facts, guest, retailAfter, retailBefore } = yield* transferRun(ctx, 'empty');
  yield* check(
    linesOf(retailBefore) === 0,
    `the own Cart was not empty before the sign-in: ${quantitiesOf(retailBefore)}`,
  );
  yield* check(
    said(facts, 'choiceOffered') === 'false' && said(facts, 'finalState') === 'LINES',
    `with an empty own Cart the page shows ${said(facts, 'finalState')} (choice offered: ${said(facts, 'choiceOffered')}): ${said(facts, 'afterSignIn').slice(0, 300)} [${said(facts, 'calls')}]`,
  );
  yield* check(
    linesOf(retailAfter) > 0 && guest?.status === 'CLOSED',
    `the Guest intent was not moved into the own Cart (own lines ${String(linesOf(retailAfter))}, Guest Cart ${guest?.status ?? 'none'}): ${retailAfter?.text.slice(0, 500) ?? ''}`,
  );
  return {
    observed: `Guest add ADDED, signed in through the page with an empty own Cart: no choice was asked, the own Cart now holds the Guest line (${quantitiesOf(retailAfter)}) and the Guest Cart is ${guest?.status ?? 'none'}`,
    outcome: 'PASSED',
  } satisfies Verdict;
});

const keepTransferJourney = Effect.fn('SignInJourneys.transferKeep')(function* keepTransferJourney(ctx: Context) {
  const { facts, guest, retailAfter, retailBefore } = yield* transferRun(ctx, 'retail');
  yield* check(
    said(facts, 'choiceOffered') === 'true',
    `with both Carts non-empty the page offered no explicit choice: ${said(facts, 'afterSignIn').slice(0, 200)} [own Cart before ${quantitiesOf(retailBefore)} (${String(linesOf(retailBefore))} lines), after ${quantitiesOf(retailAfter)}; Guest Cart ${guest?.status ?? 'none'} ${String(linesOf(guest))} lines; ${said(facts, 'calls')}]`,
  );
  yield* check(
    quantitiesOf(retailAfter) === quantitiesOf(retailBefore) && linesOf(retailAfter) === linesOf(retailBefore),
    `keeping the own Cart changed it (${quantitiesOf(retailBefore)} -> ${quantitiesOf(retailAfter)})`,
  );
  const left = guest === undefined ? 'none' : `${guest.status} with ${String(linesOf(guest))} lines`;
  yield* check(guest?.status === 'OPEN' && linesOf(guest) > 0, `the Guest Cart is not left unchanged: ${left}`);
  return {
    observed: `Guest add ADDED, signed in through the page with a non-empty own Cart: the page offered the choice (“${said(facts, 'afterSignIn').slice(0, 120)}”); “Ponechat košík na mém účtu” left the own Cart as it was (${quantitiesOf(retailAfter)}) and the Guest Cart OPEN with its line, nothing merged`,
    outcome: 'PASSED',
  } satisfies Verdict;
});

const guestTransferJourney = Effect.fn('SignInJourneys.transferUseGuest')(function* guestTransferJourney(ctx: Context) {
  const { facts, guest, retailAfter, retailBefore } = yield* transferRun(ctx, 'guest');
  yield* check(
    said(facts, 'choiceOffered') === 'true',
    `with both Carts non-empty the page offered no explicit choice: ${said(facts, 'afterSignIn').slice(0, 200)} [own Cart before ${quantitiesOf(retailBefore)}, after ${quantitiesOf(retailAfter)}; Guest Cart ${guest?.status ?? 'none'} ${String(linesOf(guest))} lines; ${said(facts, 'calls')}]`,
  );
  yield* check(
    said(facts, 'finalState') === 'LINES' && (retailAfter?.revision ?? 0) > (retailBefore?.revision ?? 0),
    `after the choice the own Cart is ${said(facts, 'finalState')} at revision ${String(retailAfter?.revision)}`,
  );
  yield* check(guest?.status === 'CLOSED', `the used Guest Cart is not CLOSED: ${guest?.status ?? 'none'}`);
  return {
    observed: `with two non-empty Carts the page offered the choice; “Použít košík z doby před přihlášením” moved the Guest content into the own Cart (revision ${String(retailBefore?.revision)} -> ${String(retailAfter?.revision)}, quantities ${quantitiesOf(retailAfter)}) and the Guest Cart is ${guest?.status ?? 'none'}`,
    outcome: 'PASSED',
  } satisfies Verdict;
});

const noRoleJourney = Effect.fn('SignInJourneys.noRole')(function* noRoleJourney(ctx: Context) {
  const before = yield* ctx.kit.carts;
  const guestsBefore = yield* ctx.kit.guestCarts;
  const facts = yield* ctx.run('retail.empty-account', {}, 'other');
  yield* check(said(facts, 'signedIn') === 'true', 'the account holding no role could not sign in');
  yield* check(
    facts.add?.state === 'FORBIDDEN' || refused(facts.add?.status),
    `the add of an account with no role said ${quoted(facts.add?.text ?? '')} (${String(facts.add?.status)})`,
  );
  yield* check(
    facts.cart?.state === 'FORBIDDEN',
    `the Cart screen of an account with no role shows ${facts.cart?.state ?? ''}, not the refusal`,
  );
  const after = yield* ctx.kit.carts;
  const guestsAfter = yield* ctx.kit.guestCarts;
  yield* check(
    after.length === before.length && guestsAfter.length === guestsBefore.length,
    'a Cart was written for the account with no role, or a Guest Cart took its place',
  );
  return {
    observed: `an account without the Cart role signed in through the page, its add answered ${String(facts.add?.status)} (${quoted(facts.add?.text ?? '')}) and its Cart screen says ${quoted(facts.cart?.text.slice(0, 120) ?? '')}; no Cart and no Guest Cart was written`,
    outcome: 'PASSED',
  } satisfies Verdict;
});

const bindingRevokedJourney = Effect.fn('SignInJourneys.bindingRevoked')(function* bindingRevokedJourney(ctx: Context) {
  const before = yield* owned(ctx);
  const guestsBefore = yield* ctx.kit.guestCarts;
  yield* accepted('revoking the binding', yield* ctx.kit.revokeBinding);
  const roles = yield* ctx.kit.roles;
  yield* check(roles.length === 0, `Core still holds roles for the revoked binding: ${roles.join(', ')}`);
  const facts = yield* ctx.run('retail.empty-account', {}, 'customer');
  yield* check(said(facts, 'signedIn') === 'true', 'the customer could not sign in after its binding was revoked');
  yield* check(
    (refused(facts.add?.status) || facts.add?.state === 'FORBIDDEN') && facts.cart?.state === 'FORBIDDEN',
    `after the binding was revoked the add answered ${String(facts.add?.status)} and the Cart screen shows ${facts.cart?.state ?? ''}`,
  );
  const guestsAfter = yield* ctx.kit.guestCarts;
  yield* check(guestsAfter.length === guestsBefore.length, 'the refused customer fell back to a Guest Cart');
  const after = yield* owned(ctx);
  yield* check(quantitiesOf(after) === quantitiesOf(before), 'the Cart of the revoked customer changed');
  return {
    observed: `the binding was revoked through the owner's Action: Core holds no role for the customer, the signed-in customer's add answered ${String(facts.add?.status)} and its Cart screen shows the refusal; no Guest Cart took over and the own Cart is unchanged`,
    outcome: 'PASSED',
  } satisfies Verdict;
});

const SignInLaneSchema = Schema.Literals(['sessions', 'permissions']);
export type SignInLane = typeof SignInLaneSchema.Type;

/** Each lane runs in order with its own freshly enrolled customer. */
export const runSignInJourneys = Effect.fn('CartBrowser.signInJourneys')(function* runSignInJourneys(
  bw: BrowserWorld,
  kit: SignInKit,
  lane: SignInLane,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped();
  yield* writeBrowserInput(bw, directory);
  const records: JourneyRecord[] = [];
  const only = (process.getBuiltinModule('node:process').env['ONTOS_CART_BROWSER_ONLY'] ?? '')
    .split(',')
    .filter((id) => id !== '');
  const journey = (id: string, body: Effect.Effect<Verdict, Failure, Spawns>) =>
    Effect.gen(function* recording() {
      if (only.length > 0 && !only.some((prefix) => id.startsWith(prefix))) {
        return;
      }
      const started = yield* Clock.currentTimeMillis;
      yield* Effect.logInfo('Cart sign-in journey started', { id });
      const mark = bw.relay.calls().length;
      const verdict = yield* body.pipe(
        Effect.catch((error) => {
          const step = failureText(error);
          return Effect.succeed({
            firstFailingStep: step,
            observed: `the journey did not go as expected: ${step}`,
            outcome: 'FAILED',
          } satisfies Verdict);
        }),
      );
      const calls = bw.relay
        .calls()
        .slice(mark)
        .filter(({ request }) => request.path.startsWith(API))
        .map(
          ({ request, response }) =>
            `${request.method} ${request.path.slice(API.length).split('?')[0] ?? ''} -> ${String(response.status)}`,
        );
      records.push({ calls, id, ...verdict });
      const ms = (yield* Clock.currentTimeMillis) - started;
      yield* Effect.logInfo('Cart sign-in journey finished', { id, ms, outcome: verdict.outcome });
    });

  // Enrollment signed this customer in once to resume the verified account. Count it conservatively
  // from now, just as each spec's sign-ins are counted from the end of the spec.
  const signIns = {
    customer: { count: 1, lastAt: yield* Clock.currentTimeMillis },
    other: { count: 0, lastAt: 0 },
  };
  /** One spec of the sign-in project run against the deployment, with the account it signs in as. */
  const run: Run = (id, environment = {}, who = 'customer') =>
    Effect.gen(function* runSpec() {
      // One Chromium project, no retries. Each form submission spends one portal sign-in.
      const { count, waitMillis } = planSignInSpec(signIns[who], id, yield* Clock.currentTimeMillis);
      if (waitMillis > 0) {
        yield* Effect.sleep(waitMillis);
      }
      const pattern = [String.raw`(^|\s)`, id.replaceAll(/[.-]/gu, String.raw`\$&`), '$'].join('');
      // The facts of an earlier run of the same spec are not the facts of this one.
      yield* fileSystem.remove(path.join(directory, 'facts', `${id}.json`), { force: true });
      const { code, output } = yield* runCommand({
        args: ['test', '--config', CONFIG, '--grep', pattern],
        directory: path.join(appDirectory, SHELL_DIRECTORY),
        environment: {
          [INPUT_VARIABLE]: path.join(directory, 'input.json'),
          ONTOS_CART_SIGNIN_CUSTOMER_EMAIL: kit.customer.email,
          ONTOS_CART_SIGNIN_CUSTOMER_PASSWORD: kit.customer.password,
          ONTOS_CART_SIGNIN_OTHER_EMAIL: kit.other.email,
          ONTOS_CART_SIGNIN_OTHER_PASSWORD: kit.other.password,
          ONTOS_CART_SIGNIN_WHO: who,
          [OUTPUT_VARIABLE]: path.join(directory, 'facts'),
          [PORT_VARIABLE]: String(bw.browser.port),
          ...bw.browser.environment,
          ...environment,
        },
        executable: './node_modules/.bin/playwright',
        what: `The sign-in spec ${id}`,
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* recordBurst() {
            signIns[who] = { count, lastAt: yield* Clock.currentTimeMillis };
          }),
        ),
      );
      const factsFile = path.join(directory, 'facts', `${id}.json`);
      const text = yield* fileSystem.readFileString(factsFile).pipe(
        Effect.mapError(
          () =>
            new JourneyFailure({
              step: `the browser run wrote no facts (exit ${String(code)}): ${failureLines(output.tail())}`,
            }),
        ),
      );
      return yield* Schema.decodeUnknownEffect(FactsJson)(text).pipe(
        Effect.mapError(() => new JourneyFailure({ step: `the facts of ${id} are not readable` })),
      );
    });

  const ctx: Context = { bw, kit, run };
  if (lane === 'sessions') {
    yield* journey('i2.signin.lifecycle', lifecycleJourney(ctx));
    yield* journey('i2.signin.transfer-empty', emptyTransferJourney(ctx));
    yield* journey('i2.signin.second-device', secondDeviceJourney(ctx));
    yield* journey('i2.signin.old-session', oldSessionJourney(ctx));
    yield* journey('i2.signin.old-tab', oldTabJourney(ctx));
    yield* journey('i2.signin.inactivity', inactivityJourney(ctx));
    return records;
  }
  yield* journey('i2.signin.rights', rightsJourney(ctx).pipe(Effect.ensuring(grantBoth(ctx))));
  yield* journey('i2.signin.revoked-write-reply', revokedBetweenJourney(ctx).pipe(Effect.ensuring(grantBoth(ctx))));
  yield* journey('i2.signin.transfer-keep', keepTransferJourney(ctx));
  yield* journey('i2.signin.transfer-use-guest', guestTransferJourney(ctx));
  yield* journey('i2.signin.no-role', noRoleJourney(ctx));
  yield* journey('i2.signin.binding-revoked', bindingRevokedJourney(ctx));
  return records;
});
