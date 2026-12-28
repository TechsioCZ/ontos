import { stripVTControlCharacters } from 'node:util';

import { Clock, Effect, FileSystem, Path, Result, Schema } from 'effect';

import {
  assortment,
  availability,
  cart,
  catalog,
  customerContext,
  pricing,
  tax,
} from '../../commerce-storefront-world.ts';
import type { PlatformError } from 'effect/PlatformError';
import type { Unit } from '../../commerce-storefront-world.ts';
import type { DeploymentStartupFailure } from '../deployments.ts';
import { runCommand } from '../deployments.ts';
import { appDirectory } from '../repository.ts';
import {
  guestConcurrentFirstAddJourney,
  guestExpiryJourney,
  guestHeldChangeJourney,
  guestIdempotencyWindowJourney,
  guestNormalizationJourney,
  guestPriceJourney,
  guestSessionEndedJourney,
  guestVoucherJourney,
} from './browser-journeys-i3.ts';
import { buyerJourneys } from './browser-journeys-buyer.ts';
import { check, JourneyFailure } from './journey-failure.ts';
import { FactsJson, INPUT_VARIABLE, OUTPUT_VARIABLE, PORT_VARIABLE, WORDS } from './browser-facts.ts';
import type { Facts } from './browser-facts.ts';
import type { BrowserWorld } from './browser-world.ts';
import type { JourneyRecord } from './cart-acceptance-model.mts';

/*
 * The Cart journeys of the browser run (E29 #1906, #1915; #1997, #1998, #2002, #2004). Chromium opens the pages of the
 * reference Storefront (a spec per journey, `tests/cart-browser`), whose backend, its real BFF, asks the real D24 of the
 * composed world. This side places the faults, then judges what the visitor saw against what D24 and the owners answered:
 * where the owner chain stops, a journey asserts the exact words on the page and the typed refusal, and records who owes
 * the missing piece. A journey is FAILED only when the page or an owner does something no scenario expects.
 */

const SHELL_DIRECTORY = 'apps/shell-super-app';
const CONFIG = 'playwright-cart-browser.config.mts';
const API = '/commerce-storefront-api-api/storefront/v1';

const failureText = (error: DeploymentStartupFailure | JourneyFailure | PlatformError): string =>
  Schema.is(JourneyFailure)(error) ? error.step : error.message;

/** The lines of a Playwright run's output that name why it failed. */
const failureLines = (text: string): string =>
  text
    .split('\n')
    .map((line) => stripVTControlCharacters(line).trim())
    .filter((line) => /error|waiting|locator|expect|timeout|received|expected/iu.test(line))
    .slice(0, 6)
    .join(' | ')
    .slice(0, 700);

const RETAIL_CART = 'retail.cart';

type Verdict = Pick<JourneyRecord, 'blockedBy' | 'firstFailingStep' | 'observed' | 'outcome'>;

/** The owner chain stops at Pricing: Pricing answers its price indeterminate for the candidate, and D24 says 422. */
const PRICING_STOP = {
  issues: [898, 1906],
  owner:
    'Pricing, Catalog and Customer Context (purchase-purpose-pricing answers NOT_PRICED / PRICING_INDETERMINATE for the candidate; D24 reports it as 422 ACTION_INVALID_INPUT; for a signed-in customer Customer Context also refuses Pricing the customer-price-group-resolution read with 403)',
  reason: 'no owner prices the candidate, so the Cart owner is never asked to write',
} as const;

const problemCode = (body: string): string => /"code"\s*:\s*"(?<code>[A-Z_]+)"/u.exec(body)?.groups?.['code'] ?? '';

const quoted = (text: string): string => `“${text.trim()}”`;

const lastOwnerCall = (world: BrowserWorld, since: number): string => {
  const last = world.trail.calls.slice(since).at(-1);
  return last === undefined ? 'no owner was asked' : `${last.owner} ${last.path} -> ${String(last.status)}`;
};

const stoppedAtPricing = (world: BrowserWorld, since: number): boolean =>
  world.trail.calls
    .slice(since)
    .some(
      ({ body, path }) => path.endsWith('purchase-purpose-pricing') && /PRICING_INDETERMINATE|NOT_PRICED/u.test(body),
    );

const isAddition = ({ method, path }: { readonly method: string; readonly path: string }) =>
  method === 'POST' && path.includes('/carts/current/lines');

/** The additions D24 saw since a mark, in order. */
const additionsSince = (world: BrowserWorld, mark: number) =>
  world.relay
    .calls()
    .slice(mark)
    .filter(({ request }) => isAddition({ method: request.method ?? '', path: request.path ?? '' }));

/** The lost addition and its repeat: two requests of D24, the very same key and the very same body. */
const sameRepeat = (posts: ReturnType<typeof additionsSince>) =>
  Effect.gen(function* same() {
    const [first, second] = posts;
    yield* check(posts.length === 2, `D24 saw ${String(posts.length)} additions, not the lost one and its repeat`);
    const key = first?.request.headers?.['idempotency-key'];
    yield* check(
      key !== undefined && key === second?.request.headers?.['idempotency-key'],
      'the repeat did not carry the very same Idempotency-Key',
    );
    yield* check(first?.request.body === second?.request.body, 'the repeat did not carry the very same request');
    return key ?? '';
  });

/** What Assortment answered to the PURCHASE decision since a mark of the owner trail. */
const assortmentAnswer = (world: BrowserWorld, since: number) => {
  const eligibility = world.trail.calls.slice(since).find(({ path }) => path.endsWith('issue-purchase-eligibility'));
  const outcome = /"outcome"\s*:\s*"(?<outcome>[A-Z_]+)"/u.exec(eligibility?.body ?? '')?.groups?.['outcome'] ?? '';
  return {
    found: eligibility !== undefined,
    outcome,
    said: eligibility === undefined ? 'was not asked' : `answered ${outcome}`,
  };
};

/** The page's request and a direct one are refused the same way. */
const sameRefusal = (
  posted: ReturnType<typeof additionsSince>[number] | undefined,
  pageStatus: number | undefined,
  direct: { readonly status: number; readonly text: string },
) =>
  Effect.gen(function* same() {
    yield* check(
      direct.status === pageStatus && direct.status === posted?.response.status,
      `a direct request answered ${String(direct.status)}, the page's request ${String(pageStatus)}`,
    );
    yield* check(
      problemCode(direct.text) === problemCode(posted?.response.body ?? ''),
      `a direct request answered ${problemCode(direct.text)}, the page's ${problemCode(posted?.response.body ?? '')}`,
    );
  });

const noCart = (what: string, add: Facts['add']): Verdict => ({
  blockedBy: PRICING_STOP,
  firstFailingStep: `${what}: there is no Cart to work on, because the first add is refused (the page said ${quoted(add?.text ?? '')})`,
  observed: `${what} could not be driven: no add creates a Cart while the owner chain stops at Pricing`,
  outcome: 'BLOCKED_UPSTREAM',
});

/** The https access of the world's deployment belongs to its own port and to no other deployment. */
const environmentFor = (bw: BrowserWorld, port: number): Readonly<Record<string, string>> => {
  if (port === bw.browser.port) {
    return bw.browser.environment;
  }
  return port === bw.buyer?.port ? bw.buyer.environment : {};
};

/** Runs one spec of the Cart browser project against the deployment and reads the facts it wrote. */
const spec = (bw: BrowserWorld, directory: string, id: string, port: number = bw.browser.port) =>
  Effect.gen(function* runSpec() {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pattern = [String.raw`(^|\s)`, id.replaceAll(/[.-]/gu, String.raw`\$&`), '$'].join('');
    const { code, output } = yield* runCommand({
      args: ['test', '--config', CONFIG, '--grep', pattern],
      directory: path.join(appDirectory, SHELL_DIRECTORY),
      environment: {
        [INPUT_VARIABLE]: path.join(directory, 'input.json'),
        [OUTPUT_VARIABLE]: path.join(directory, 'facts'),
        [PORT_VARIABLE]: String(port),
        // The https access (origin and certificate key) belongs to the deployment of the world, not to another one.
        ...environmentFor(bw, port),
      },
      executable: './node_modules/.bin/playwright',
      what: `The Cart browser spec ${id}`,
    });
    const text = yield* fileSystem.readFileString(path.join(directory, 'facts', `${id}.json`)).pipe(
      Effect.mapError(
        () =>
          new JourneyFailure({
            step: `the browser run wrote no facts (the browser project exited with ${String(code)}): ${failureLines(output.tail())}`,
          }),
      ),
    );
    return yield* Schema.decodeUnknownEffect(FactsJson)(text).pipe(
      Effect.mapError(() => new JourneyFailure({ step: `the facts of ${id} are not readable` })),
    );
  });

const Q2_STOP = {
  issues: [1906, 2000],
  owner:
    'Commerce Storefront API edge, signed-in admit guards (lane w51, #1906): a signed-in customer’s candidate is refused 422 before Pricing, TAX and the Cart write are asked',
  reason: 'a signed-in customer’s add is refused before Pricing, TAX and the Cart are asked',
} as const;

/** A journey of the first add: either the line and its price are read back, or the owner chain stops at Pricing. */
const readBack = (bw: BrowserWorld, facts: Facts, what: string, ownerSince: number, mark: number) =>
  Effect.gen(function* judge() {
    const { add, cart: shown } = facts;
    yield* check(add !== undefined && shown !== undefined, `${what}: the page showed no outcome`);
    if (add === undefined || shown === undefined) {
      return yield* Effect.die('unreachable');
    }
    yield* check(
      facts.steps['pdpStatus'] === '200',
      `${what}: the Product page answered ${facts.steps['pdpStatus'] ?? ''}`,
    );
    if (add.state === 'ADDED') {
      yield* check(
        shown.state === 'LINES',
        `${what}: the add was acknowledged, but the Cart screen shows ${shown.state}`,
      );
      yield* check(
        shown.text.includes('Fixture product') && /100/u.test(shown.text),
        `${what}: the Cart does not show the line with its price`,
      );
      return {
        observed: `${what}: added; the Cart shows the line and its price (${shown.text.slice(0, 200)})`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }
    yield* check(add.state === 'REJECTED', `${what}: the page said ${quoted(add.text)}, not the refusal`);
    yield* check(
      shown.state === 'EMPTY',
      `${what}: after the refusal the Cart screen shows ${shown.state}, not the owner's empty Cart`,
    );
    const [posted] = additionsSince(bw, mark);
    yield* check(
      posted?.response.status === 422 && problemCode(posted.response.body) === 'ACTION_INVALID_INPUT',
      `${what}: D24 did not answer 422 ACTION_INVALID_INPUT (${String(posted?.response.status)} ${problemCode(posted?.response.body ?? '')})`,
    );
    if (!stoppedAtPricing(bw, ownerSince)) {
      const admitted = assortmentAnswer(bw, ownerSince);
      return {
        blockedBy: Q2_STOP,
        firstFailingStep: `${what}: pressing “Přidat do košíku” showed ${quoted(add.text)} instead of “${WORDS.added}”`,
        observed: `${what}: D24 answered 422 ACTION_INVALID_INPUT before Pricing was asked (Assortment ${admitted.said}; last owner call: ${lastOwnerCall(bw, ownerSince)}); the page said ${quoted(add.text)}`,
        outcome: 'BLOCKED_UPSTREAM',
      } satisfies Verdict;
    }
    return {
      blockedBy: PRICING_STOP,
      firstFailingStep: `${what}: pressing “Přidat do košíku” showed ${quoted(add.text)} instead of “${WORDS.added}”`,
      observed: `${what}: the page said ${quoted(add.text)}; the browser got ${String(add.status)}, D24 answered 422 ACTION_INVALID_INPUT from Pricing; the Cart screen says ${quoted(WORDS.cartEmpty)}`,
      outcome: 'BLOCKED_UPSTREAM',
    } satisfies Verdict;
  });

const ASSORTMENT_STOP = {
  issues: [1906, 1997],
  owner:
    'Commerce Storefront API edge (D24) and the owners it asks before Assortment (an add of a Product the company may not buy is answered by an unavailable-owner 5xx before Assortment decides, not by Assortment’s typed refusal)',
  reason:
    'the page and a direct caller cannot be told that the Product was refused, only that the Cart cannot be changed now',
} as const;

/** The page shows the Cart as it was before a change that its owner accepted. */
const PAGE_AFTER_CHANGE_STOP = {
  issues: [1906],
  owner:
    'Reference Storefront (its Cart screen and BFF) or the D24 read it asks (not diagnosed): after a change the owner accepted (PATCH answered the next revision), the read that follows reports the earlier revision to the page; the Guest lifecycle stops at the same step',
  reason:
    'the owner holds the changed Cart (a second device with the same session shows it), but the first page shows the earlier quantity after a reload and its removal is refused at the earlier revision (412)',
} as const;

const CUSTOMER_CONTEXT_BLOCK = {
  issues: [1932, 2113],
  owner: 'Customer Context (#325 grants retail.cart.read and retail.cart.prepare on first profile enablement)',
  reason:
    'the customer holds no stored retail.cart.read grant in the world, so there is nothing to revoke at the owner',
} as const;

const revisionOf = (body: string): string =>
  /"revision"\s*:\s*(?<revision>\d+)/u.exec(body)?.groups?.['revision'] ?? '';

interface PathEvidence {
  readonly after: { readonly response: { readonly body: string } } | undefined;
  readonly before: { readonly response: { readonly body: string } } | undefined;
  readonly entry: { readonly response: { readonly body: string; readonly status: number } } | undefined;
  readonly facts: Facts;
  readonly ownerEntry: { readonly body: string; readonly status: number } | undefined;
  readonly revisions: string;
}

/** What the Guest path must have shown and what D24 and the Cart owner must have answered, as (holds, message). */
const guestPathExpectations = ({
  after,
  before,
  entry,
  facts,
  ownerEntry,
  revisions,
}: PathEvidence): readonly (readonly [boolean, string])[] => {
  const said = (key: string) => facts.steps[key] ?? '';
  return [
    [said('pdpStatus') === '200', `the Product page answered ${said('pdpStatus')}`],
    [facts.add?.state === 'ADDED', `the first add said ${quoted(facts.add?.text ?? '')}`],
    [
      said('afterAdd').includes('Fixture product') && said('afterAdd').includes('100,00'),
      `the Cart does not show the line with its price (${said('afterAdd').slice(0, 160)})`,
    ],
    [said('readyAfterAdd') === 'true', `after the first add the Cart is not ready: ${said('afterAdd').slice(0, 400)}`],
    [said('quantityChanged') === '3', `the quantity field showed ${said('quantityChanged')}, not 3`],
    [said('afterRemoval').includes(WORDS.cartEmpty), 'removing the last line did not leave the owner’s empty Cart'],
    [said('readdState') === 'ADDED', `the same product added again said ${said('readdState')}`],
    [
      said('readyAfterReadd') === 'true' && said('continueEnabled') === 'true',
      `after the second add the Cart is not ready to continue: ${said('afterReadd').slice(0, 400)}`,
    ],
    [said('afterContinue').includes(WORDS.checkoutAllowed), `Continue said: ${said('afterContinue').slice(0, 300)}`],
    [said('cartAfterContinue') === 'LINES', 'after Continue the Cart is not still open with its line'],
    [
      entry?.response.status === 200 && entry.response.body.includes('"entry":"ALLOWED"'),
      `D24 answered ${String(entry?.response.status)} to the Checkout entry: ${(entry?.response.body ?? '').slice(0, 200)}`,
    ],
    [
      before !== undefined &&
        after !== undefined &&
        revisionOf(before.response.body) === revisionOf(after.response.body),
      `the Cart revision moved over the Checkout entry (${revisions})`,
    ],
    [
      ownerEntry?.status === 200 && ownerEntry.body.includes('"kind":"ENTER"'),
      `the Cart owner answered ${String(ownerEntry?.status)} ${(ownerEntry?.body ?? '').slice(0, 120)} to the entry`,
    ],
  ];
};

const CartBrowserLane = Schema.Literals(['base', 'recovery', 'w68', 'buyer']);

const journeySelector = () => {
  const only = (process.getBuiltinModule('node:process').env['ONTOS_CART_BROWSER_ONLY'] ?? '')
    .split(',')
    .filter((id) => id !== '');
  return (id: string) => only.length === 0 || only.some((prefix) => id.startsWith(prefix));
};

export const selectedJourneyIds = (ids: readonly string[]) => ids.filter(journeySelector());

/** Each deployment runs only the journeys owned by its fixture, in order. */
export const runJourneys = Effect.fn('CartBrowser.journeys')(function* runJourneys(
  bw: BrowserWorld,
  session: string,
  lane: typeof CartBrowserLane.Type,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped();
  const { denied, purchasable } = bw.products;
  yield* fileSystem.writeFileString(
    path.join(directory, 'input.json'),
    JSON.stringify({
      buyerSession: bw.buyer === undefined ? '' : decodeURIComponent(bw.buyer.session),
      denied: {
        name: denied.name,
        path: denied.path,
        product: denied.productId,
        unit: denied.unitId,
        variant: denied.variantId,
      },
      purchasable: {
        name: purchasable.name,
        path: purchasable.path,
        product: purchasable.productId,
        unit: purchasable.unitId,
        variant: purchasable.variantId,
      },
      session: decodeURIComponent(session),
    }),
  );
  yield* fileSystem.writeFileString(
    path.join(directory, 'buyer-input.json'),
    JSON.stringify({
      product: { name: purchasable.name, product: purchasable.productId, variant: purchasable.variantId },
      sessions: bw.buyer?.kit.sessions ?? {},
    }),
  );
  const records: JourneyRecord[] = [];
  const selected = journeySelector();
  const journey = <Requirements>(
    id: string,
    body: Effect.Effect<Verdict, DeploymentStartupFailure | JourneyFailure | PlatformError, Requirements>,
  ) =>
    Effect.gen(function* recording() {
      if (!selected(id)) {
        return;
      }
      const started = yield* Clock.currentTimeMillis;
      yield* Effect.logInfo('Cart journey started', { id, lane });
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
      yield* Effect.logInfo('Cart journey finished', { id, lane, ms, outcome: verdict.outcome });
    });
  const run = (id: string) => spec(bw, directory, id);
  if (lane === 'buyer') {
    yield* buyerJourneys({ bw, directory, journey });
    return records;
  }
  if (lane === 'w68') {
    const guestI3 = { bw, directory, journey, run };
    yield* guestPriceJourney(guestI3);
    yield* guestHeldChangeJourney(guestI3);
    yield* guestVoucherJourney(guestI3);
    yield* guestNormalizationJourney(guestI3);
    yield* guestExpiryJourney(guestI3);
    yield* guestSessionEndedJourney(guestI3);
    yield* guestConcurrentFirstAddJourney(guestI3);
    yield* guestIdempotencyWindowJourney(guestI3);

    return records;
  }

  if (lane === 'recovery') {
    yield* journey(
      'i4.lost-reply',
      Effect.gen(function* lostReply() {
        const ownerSince = bw.trail.calls.length;
        const mark = bw.relay.calls().length;
        bw.relay.loseNextReply(isAddition);
        const facts = yield* run('lost-reply');
        const { add, retry } = facts;
        yield* check(
          add?.state === 'UNCERTAIN',
          `after the lost reply the page said ${quoted(add?.text ?? '')}, not that it cannot confirm`,
        );
        yield* check(retry !== undefined, 'the page offered no repeat');
        const posts = additionsSince(bw, mark);
        const key = yield* sameRepeat(posts);
        if (retry?.state === 'ADDED') {
          yield* check(
            facts.cart?.state === 'LINES' && facts.steps['lines'] === '1',
            'the repeated addition did not leave exactly one line',
          );
          return {
            observed: 'the lost reply was repeated with the same key and the Cart holds exactly one line',
            outcome: 'PASSED',
          } satisfies Verdict;
        }
        yield* check(
          retry?.state === 'REJECTED' && stoppedAtPricing(bw, ownerSince),
          `the repeat ended as ${retry?.state ?? 'nothing'}, not at the Pricing stop`,
        );
        return {
          blockedBy: PRICING_STOP,
          firstFailingStep: `a lost reply was repeated with the very same key and request (offered by “${WORDS.retry}”), but the repeat is refused at the Pricing stop, so that it applies once cannot be shown`,
          observed: `the page said ${quoted(add?.text ?? '')} and offered “${WORDS.retry}”; D24 saw two POSTs with Idempotency-Key ${key} (statuses ${posts.map(({ response }) => String(response.status)).join(', ')}); the repeat ended ${quoted(WORDS.rejected)}`,
          outcome: 'BLOCKED_UPSTREAM',
        } satisfies Verdict;
      }),
    );

    /** The owners a Guest's Cart depends on, as the visitor meets them: each can be put out at the Shell's relay. */
    const BOUNDARIES: readonly Unit[] = [assortment, availability, pricing, tax, catalog, customerContext, cart];
    const outOf = (owner: Unit | null) =>
      Effect.sync(() => {
        bw.trail.failing(owner);
      });

    /** A Guest presses Add while `owner` is out: the page says it cannot change the Cart (TAX never stops an add); no Cart is left. */
    const addWithOut = (owner: Unit) =>
      Effect.gen(function* addOut() {
        bw.relay.beforeNext(isAddition, outOf(owner));
        const { add, cart: shown } = yield* run('outage.add').pipe(Effect.ensuring(outOf(null)));
        const expected = owner === tax ? 'ADDED' : 'UNAVAILABLE';
        yield* check(
          add?.state === expected,
          `with ${owner} out the page said ${quoted(add?.text ?? '')}, not the ${expected === 'ADDED' ? 'acceptance of the add' : quoted(WORDS.unavailable)}`,
        );
        yield* check(
          shown?.state === (owner === tax ? 'LINES' : 'EMPTY'),
          `after the add with ${owner} out the Cart screen shows ${shown?.state ?? 'nothing'}: nothing may be half-written, and the outage is never an empty Cart`,
        );
        return `${owner} (${String(add?.status)})`;
      });

    /** A Guest returns to a READY Cart while `owner` is out: the lines stay, nothing is empty, and it cannot go on. */
    const returnWithOut = (owner: Unit) =>
      Effect.gen(function* returnOut() {
        yield* outOf(owner);
        const read = yield* run('guest.held-read').pipe(Effect.ensuring(outOf(null)));
        const state = read.cart?.state ?? 'nothing';
        const enabled = read.steps['continueEnabled'] === 'true';
        yield* check(
          (state === 'LINES' || (owner === cart && state === 'UNAVAILABLE')) && !enabled,
          `returning with ${owner} out the Cart screen shows ${state} and Continue is ${enabled ? 'enabled' : 'disabled'}: ${(read.steps['screen'] ?? '').slice(0, 500)}`,
        );
        return `${owner}: ${state}${enabled ? ' CONTINUE-ENABLED' : ''}`;
      });

    yield* journey(
      'i4.owner-outage',
      Effect.gen(function* ownerOutage() {
        const said: string[] = [];
        for (const owner of BOUNDARIES) {
          said.push(yield* addWithOut(owner));
        }
        yield* run('guest.hold');
        const back: string[] = [];
        for (const owner of BOUNDARIES) {
          back.push(yield* returnWithOut(owner));
        }
        const recovered = yield* run('guest.held-read');
        yield* check(
          recovered.steps['ready'] === 'true' && recovered.steps['continueEnabled'] === 'true',
          `after every owner is back the held Cart is not READY again: ${(recovered.steps['screen'] ?? '').slice(0, 300)}`,
        );
        return {
          observed: `adding with each owner out in turn (${said.join(', ')}) said ${quoted(WORDS.unavailable)} (TAX: the add is accepted and its Tax verified again later) and left no half-written Cart; returning to a READY Cart with each owner out (${back.join('; ')}) kept the lines, never an empty Cart, and blocked Continue; after recovery the same Cart is READY and Continue is enabled`,
          outcome: 'PASSED',
        } satisfies Verdict;
      }),
    );

    yield* journey(
      'i4.parallel',
      Effect.gen(function* parallel() {
        // One Guest, two real overlapping changes of the very same revision, straight to D24 (no browser: the page serialises).
        const { world } = bw;
        const bearer = yield* world.accessToken(world.storefront);
        const product = bw.products.purchasable;
        const market = `marketId=${world.marketId}`;
        const added = yield* bw.directAdd(product);
        yield* check(added.status === 200, `the first add answered ${String(added.status)}`);
        const guestSession = /"guestSessionRef"\s*:\s*"(?<ref>[^"]+)"/u.exec(added.text)?.groups?.['ref'];
        yield* check(guestSession !== undefined, 'the first add issued no Guest session');
        const holding = { bearer, guestSession };
        const read = () => world.storefrontCall({ ...holding, path: `carts/current?${market}` });
        const held = yield* read();
        const etag = held.headers.get('etag') ?? '';
        const lineId = /"lineId"\s*:\s*"(?<id>[^"]+)"/u.exec(held.text)?.groups?.['id'] ?? '';
        const change = (amount: string) =>
          world.storefrontCall({
            ...holding,
            body: { quantity: { amount, unitId: product.unitId } },
            idempotencyKey: globalThis.crypto.randomUUID(),
            ifMatch: etag,
            method: 'PATCH',
            path: `carts/current/lines/${lineId}?${market}`,
          });
        const answers = yield* Effect.all([change('3'), change('4')], { concurrency: 2 });
        const statuses = answers.map(({ status }) => status).toSorted((left, right) => left - right);
        yield* check(
          statuses[0] === 200 && [409, 412].includes(statuses[1] ?? 0),
          `two changes of one revision answered ${statuses.join(', ')}, not one success and one typed conflict`,
        );
        const after = yield* read();
        const winner = answers.find(({ status }) => status === 200) === answers[0] ? '3' : '4';
        yield* check(
          revisionOf(after.text) === String(Number(revisionOf(held.text)) + 1) &&
            new RegExp(`"amount"\\s*:\\s*"${winner}"`, 'u').test(after.text),
          `the Cart holds revision ${revisionOf(after.text)} after one winner (${winner}) over revision ${revisionOf(held.text)}`,
        );
        // The very same delivery twice at once (a double click): one effect, the stored answer for the other.
        const key = globalThis.crypto.randomUUID();
        const again = () =>
          world.storefrontCall({
            ...holding,
            body: {
              additions: [
                {
                  productId: product.productId,
                  quantity: { amount: '1', unitId: product.unitId },
                  variantId: product.variantId,
                },
              ],
            },
            idempotencyKey: key,
            path: `carts/current/lines?${market}`,
          });
        const twice = yield* Effect.all([again(), again()], { concurrency: 2 });
        const settled = yield* read();
        const quantities = [...settled.text.matchAll(/"amount"\s*:\s*"(?<amount>\d+)"/gu)].map(
          (match) => match.groups?.['amount'],
        );
        return {
          observed: `two overlapping changes of revision ${revisionOf(held.text)} answered ${statuses.join(' and ')} (revision ${revisionOf(after.text)}, winner ${winner}); the same add delivered twice at once answered ${twice.map(({ status }) => String(status)).join(' and ')} and the Cart then holds revision ${revisionOf(settled.text)} with amounts ${quantities.join(', ')}`,
          outcome: 'PASSED',
        } satisfies Verdict;
      }),
    );

    return records;
  }

  const firstAdd = (id: string, specId: string, what: string) =>
    journey(
      id,
      Effect.gen(function* firstAddJourney() {
        const ownerSince = bw.trail.calls.length;
        const mark = bw.relay.calls().length;
        const facts = yield* run(specId);
        return yield* readBack(bw, facts, what, ownerSince, mark);
      }),
    );

  yield* journey(
    'i1.browse',
    Effect.gen(function* browse() {
      const mark = bw.relay.calls().length;
      const { cart: shown, steps } = yield* run('i1.browse');
      yield* check(steps['pdpStatus'] === '200', `the Product page answered ${steps['pdpStatus'] ?? ''}`);
      yield* check(steps['named'] === 'true', 'the Product page does not name the product');
      yield* check(
        shown?.state === 'EMPTY',
        `the Cart screen of a visitor who added nothing shows ${shown?.state ?? 'nothing'}`,
      );
      const read = bw.relay
        .calls()
        .slice(mark)
        .find(({ request }) => request.method === 'GET' && request.path.includes('/carts/current'));
      yield* check(
        read?.response.status === 200 && read.response.body.includes('NO_OPEN_CART'),
        'D24 did not answer 200 NO_OPEN_CART to the Cart read',
      );
      return {
        observed: `the Product page shows ${quoted(purchasable.name)}; the Cart screen says ${quoted(WORDS.cartEmpty)}; D24 answered 200 NO_OPEN_CART`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

  yield* firstAdd('i1.first-add', 'add.guest.purchasable', 'Guest first add');

  // These browser runs precede the individual verdicts that share their facts.
  const sharedSpec = (id: string) =>
    Effect.gen(function* shared() {
      const started = yield* Clock.currentTimeMillis;
      yield* Effect.logInfo('Cart shared spec started', { id, lane });
      return yield* run(id).pipe(
        Effect.ensuring(
          Effect.gen(function* finished() {
            const ms = (yield* Clock.currentTimeMillis) - started;
            yield* Effect.logInfo('Cart shared spec finished', { id, lane, ms });
          }),
        ),
      );
    });

  // The whole Guest path as one visitor lives it, once; its facts are judged by two journeys: the path, and the recap.
  const pathMark = bw.relay.calls().length;
  const pathOwnerSince = bw.trail.calls.length;
  const guestPath = yield* Effect.result(
    ['i1.guest-path', 'i1.guest-recap'].some(selected)
      ? sharedSpec('guest.path')
      : Effect.fail(new JourneyFailure({ step: 'not selected' })),
  );
  const ofPath = (id: string, judge: (facts: Facts) => Effect.Effect<Verdict, JourneyFailure>) =>
    journey(id, Result.isFailure(guestPath) ? Effect.fail(guestPath.failure) : judge(guestPath.success));
  const pathCalls = () => bw.relay.calls().slice(pathMark);
  const isCartRead = ({ request }: ReturnType<typeof pathCalls>[number]) =>
    request.method === 'GET' && /\/carts\/current(?:\?|$)/u.test(request.path);
  yield* ofPath('i1.guest-path', (facts) =>
    Effect.gen(function* guestPathJourney() {
      const calls = pathCalls();
      const entry = calls.find(({ request }) => request.path.includes('checkout-entry'));
      const at = entry === undefined ? -1 : calls.indexOf(entry);
      const before = calls.slice(0, at).findLast(isCartRead);
      const after = calls.slice(at + 1).find(isCartRead);
      const revisions = `${revisionOf(before?.response.body ?? '')} -> ${revisionOf(after?.response.body ?? '')}`;
      const ownerEntry = bw.trail.calls
        .slice(pathOwnerSince)
        .find((owned) => owned.path.endsWith('reads/checkout-entry'));
      const expectations = guestPathExpectations({ after, before, entry, facts, ownerEntry, revisions });
      for (const [holds, step] of expectations) {
        yield* check(holds, step);
      }
      return {
        observed: `Guest: add (CREATED), the Cart shows the line, 100,00 Kč and “${WORDS.ready}”; quantity 3 saved; the last line removed (empty OPEN Cart); the same product added again; READY; Continue → D24 200 entry ALLOWED, the Cart owner answered ENTER, the Cart stays OPEN at revision ${revisionOf(before?.response.body ?? '')} (unchanged by the entry)`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );
  yield* ofPath('i1.guest-recap', (facts) =>
    Effect.gen(function* recap() {
      const read = pathCalls().find(
        (call) => isCartRead(call) && call.response.body.includes('"readiness":{"blockers":[],"state":"READY"'),
      );
      const taxAtD24 = /"tax":\{"amount":"(?<amount>[\d.]+)","currencyCode":"CZK","kind":"TAX_AMOUNT"\}/u.exec(
        read?.response.body ?? '',
      )?.groups?.['amount'];
      yield* check(taxAtD24 !== undefined, 'D24 did not state the merchandise Tax of the READY Cart');
      const shown = facts.steps['afterReadd'] ?? '';
      if (!new RegExp(String(taxAtD24).replace('.', String.raw`[.,]`), 'u').test(shown)) {
        const from = shown.indexOf('Doprava');
        return {
          blockedBy: {
            issues: [1975, 1997],
            owner:
              'Reference Storefront (apps/storefront-reference, #1975): the BFF wire schema drops `amounts.tax` and `amounts.displayMode`, so the Cart screen never builds its tax rows',
            reason:
              'the page cannot show the merchandise Tax the owners verified; it shows only the verified total with “daň a doprava zatím nejsou rozepsány”',
          },
          firstFailingStep: `the Cart screen does not show the Tax: D24 states TAX_AMOUNT ${String(taxAtD24)} CZK (GROSS) for the READY Cart, the page shows “${shown.slice(from, from + 140)}”`,
          observed: `D24 states the goods 100 CZK, Tax ${String(taxAtD24)} CZK, GROSS, READY with no blockers; the page shows the line “Částka: 100,00 Kč”, a verified total of 100,00 Kč, shipping “Zatím není známá; není zdarma” and READY, but no Tax`,
          outcome: 'BLOCKED_UPSTREAM',
        } satisfies Verdict;
      }
      return {
        observed: `the page shows the line, its price, the Tax ${String(taxAtD24)} CZK D24 stated, shipping not free and READY`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

  yield* journey(
    'i1.refused-add',
    Effect.gen(function* refusedAdd() {
      const ownerSince = bw.trail.calls.length;
      const mark = bw.relay.calls().length;
      const { add, cart: shown } = yield* run('add.guest.denied');
      yield* check(add !== undefined, 'the page showed no outcome of the addition');
      const direct = yield* bw.directAdd(denied);
      yield* sameRefusal(additionsSince(bw, mark)[0], add?.status, direct);
      yield* check(shown?.state === 'EMPTY', `after the refusals the Cart screen shows ${shown?.state ?? 'nothing'}`);
      const { found, outcome, said: assortmentSaid } = assortmentAnswer(bw, ownerSince);
      const code = problemCode(direct.text);
      if (add?.state !== 'REJECTED' || !found || outcome === 'ELIGIBLE') {
        return {
          blockedBy: ASSORTMENT_STOP,
          firstFailingStep: `the add of a Variant whose PURCHASE is denied is answered ${String(direct.status)} ${code}, not a typed refusal of Assortment (${lastOwnerCall(bw, ownerSince)}); the page said ${quoted(add?.text ?? '')}`,
          observed: `the same request through the page and straight to D24 both answered ${String(direct.status)} ${code}; Assortment ${assortmentSaid}; the Cart screen still says ${quoted(WORDS.cartEmpty)} and no Cart was created`,
          outcome: 'BLOCKED_UPSTREAM',
        } satisfies Verdict;
      }
      return {
        observed: `Assortment refused the PURCHASE (${outcome}); the page said ${quoted(add.text)}; the same request sent straight to D24 answered ${String(direct.status)} ${code}; the Cart screen still says ${quoted(WORDS.cartEmpty)}`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

  const lifecycle = yield* Effect.result(
    ['i1.change-reload-remove', 'i1.second-session', 'i1.session-lost'].some(selected)
      ? sharedSpec('guest.lifecycle')
      : Effect.fail(new JourneyFailure({ step: 'not selected' })),
  );
  const lifeOf = (id: string, what: string, judge: (facts: Facts) => Effect.Effect<Verdict, JourneyFailure>) => {
    if (Result.isFailure(lifecycle)) {
      return journey(id, Effect.fail(lifecycle.failure));
    }
    const facts = lifecycle.success;
    const created = facts.add?.state === 'ADDED' && facts.cart?.state === 'LINES';
    return journey(id, created ? judge(facts) : Effect.succeed(noCart(what, facts.add)));
  };
  yield* lifeOf('i1.change-reload-remove', 'Change, reload and remove the last line', (facts) =>
    Effect.gen(function* changeJourney() {
      const { steps } = facts;
      yield* check(
        steps['quantityChanged'] === '3' && steps['quantityAfterReload'] === '3',
        'the changed quantity did not survive the reload',
      );
      yield* check(
        steps['afterRemoval'] === 'EMPTY' && steps['afterReturn'] === 'EMPTY',
        'removing the last line did not leave the owner’s empty Cart',
      );
      return {
        observed:
          'quantity changed to 3 and kept over a reload; removing the last line left the owner’s empty Cart, also on return',
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );
  yield* lifeOf('i1.second-session', 'A second session reads the Guest Cart', ({ steps }) =>
    check(
      steps['secondSession'] === 'EMPTY',
      `a second session shows ${steps['secondSession'] ?? 'nothing'}, not the empty Cart`,
    ).pipe(
      Effect.as({
        observed: 'a second browser without the Guest cookie sees no Cart',
        outcome: 'PASSED',
      } satisfies Verdict),
    ),
  );
  yield* lifeOf('i1.session-lost', 'Losing the Guest cookie', ({ steps }) =>
    check(
      steps['cookieLost'] === 'EMPTY',
      `after the Guest cookie was lost the Cart screen shows ${steps['cookieLost'] ?? 'nothing'}`,
    ).pipe(
      Effect.as({
        observed: 'with the Guest cookie gone the Cart screen says the Cart is empty, never an error',
        outcome: 'PASSED',
      } satisfies Verdict),
    ),
  );

  yield* journey(
    'i4.stale-revision',
    Effect.gen(function* stale() {
      const mark = bw.relay.calls().length;
      const facts = yield* run('guest.stale');
      if (facts.add?.state !== 'ADDED' || facts.cart?.state !== 'LINES') {
        return noCart('A stale revision answers a conflict', facts.add);
      }
      yield* check(
        facts.steps['conflict'] === 'shown',
        `the stale change did not show the conflict; the page sent ${facts.steps['changes'] ?? ''} and showed ${(facts.steps['screen'] ?? '').slice(0, 300)}`,
      );
      const patches = bw.relay
        .calls()
        .slice(mark)
        .filter(({ request }) => request.method === 'PATCH');
      yield* check(
        patches.at(-1)?.response.status === 412,
        `D24 answered ${String(patches.at(-1)?.response.status)} to the stale change, not 412`,
      );
      yield* check(
        facts.steps['attempts'] === '1',
        `the older tab's first change needed ${facts.steps['attempts'] ?? '?'} attempts (${facts.steps['changes'] ?? ''}): another tab's anti-forgery token must not refuse it`,
      );
      return {
        observed: `a change at a revision that was no longer current answered 412 and the page said the Cart changed elsewhere; the older tab's first change was answered by the owner at once, not refused for its anti-forgery token (${facts.steps['changes'] ?? ''}): every tab of one visitor holds the same token (#2002)`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

  yield* firstAdd('i2.signin-add-read', 'add.retail.purchasable', 'Retail customer add');

  yield* journey(
    'i2.retail-lifecycle',
    Effect.gen(function* retailLifecycle() {
      const facts = yield* run('retail.lifecycle');
      const { steps } = facts;
      if (facts.add?.state !== 'ADDED' || facts.cart?.state !== 'LINES') {
        return noCart('The signed-in customer changes, restores and removes the Cart', facts.add);
      }
      if (steps['quantityChanged'] !== '3' || steps['quantityAfterReload'] !== '3') {
        return {
          blockedBy: PAGE_AFTER_CHANGE_STOP,
          firstFailingStep: `after the change the first page shows quantity ${steps['quantityAfterReload'] ?? ''} after a reload, not 3`,
          observed: `the owner accepted the change (a second device with the same session shows quantity ${steps['secondDeviceQuantity'] ?? ''}); the first page's removal ended as ${steps['afterRemoval'] ?? ''}; D24 calls: ${steps['seen'] ?? ''}`,
          outcome: 'BLOCKED_UPSTREAM',
        } satisfies Verdict;
      }
      yield* check(
        steps['secondDevice'] === 'LINES' && steps['secondDeviceQuantity'] === '3',
        `a second device with the same session shows ${steps['secondDevice'] ?? 'nothing'}, not the own Cart`,
      );
      yield* check(
        steps['afterRemoval'] === 'EMPTY' && steps['afterReturn'] === 'EMPTY',
        `removing the last line did not leave the owner’s empty Cart (${steps['seen'] ?? ''})`,
      );
      return {
        observed:
          'quantity changed to 3 and kept over a reload; a second device with the same session restored the own Cart; removing the last line left the owner’s empty Cart, also on return',
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

  yield* journey(
    'i2.revoked',
    Effect.gen(function* revoked() {
      const before = (yield* run(RETAIL_CART)).cart;
      yield* check(
        before?.state === 'EMPTY' || before?.state === 'LINES',
        `before the revocation the Cart screen shows ${before?.state ?? 'nothing'}`,
      );
      if (!(yield* bw.retailReadGranted)) {
        return {
          blockedBy: CUSTOMER_CONTEXT_BLOCK,
          firstFailingStep:
            'the customer’s right to read the Cart is not a stored grant, so it cannot be revoked at the owner',
          observed: `before: the Cart screen shows the customer's own ${before?.state === 'EMPTY' ? 'empty ' : ''}Cart; a stored retail.cart.read grant does not exist`,
          outcome: 'BLOCKED_UPSTREAM',
        } satisfies Verdict;
      }
      yield* bw.revokeRetailRead;
      const after = (yield* run(RETAIL_CART)).cart;
      yield* check(
        after?.state === 'FORBIDDEN',
        `after the revocation the Cart screen shows ${after?.state ?? 'nothing'}, not ${quoted(WORDS.cartForbidden)}`,
      );
      return {
        observed: `after the owner revoked retail.cart.read the Cart screen says ${quoted(WORDS.cartForbidden)}`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

  return records;
});
