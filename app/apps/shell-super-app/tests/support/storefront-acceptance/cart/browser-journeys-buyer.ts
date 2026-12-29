import { Effect, Fiber, FileSystem, Path } from 'effect';
import type { PlatformError } from 'effect/PlatformError';

import { runCommand } from '../deployments.ts';
import type { DeploymentStartupFailure } from '../deployments.ts';
import { appDirectory } from '../repository.ts';
import { INPUT_VARIABLE, OUTPUT_VARIABLE, PORT_VARIABLE, WORDS } from './browser-facts.ts';
import type { Facts } from './browser-facts.ts';
import type { BuyerName } from './browser-buyer-facts.ts';
import { factsOfRun } from './browser-spec.ts';
import type { BrowserWorld } from './browser-world.ts';
import type { JourneyRecord } from './cart-acceptance-model.mts';
import { check, JourneyFailure } from './journey-failure.ts';

/** What the world gives the Buyer journeys besides the deployment: the Buyers' sessions and the owner's revoke. */
export interface BuyerKit {
  readonly revoke: (who: BuyerName, right: 'prepare' | 'read') => Effect.Effect<void>;
  readonly sessions: Readonly<Record<BuyerName, string>>;
}

type JourneyError = DeploymentStartupFailure | JourneyFailure | PlatformError;
export type Verdict = Pick<JourneyRecord, 'blockedBy' | 'firstFailingStep' | 'observed' | 'outcome'>;

export interface BuyerContext {
  readonly bw: BrowserWorld;
  readonly directory: string;
  readonly journey: <Needed>(
    id: string,
    body: Effect.Effect<Verdict, JourneyError, Needed>,
  ) => Effect.Effect<void, never, Needed>;
}

const SHELL_DIRECTORY = 'apps/shell-super-app';
const CONFIG = 'playwright-cart-browser.config.mts';

/** Runs one test of the Buyer spec against the B2B deployment and reads the facts it wrote. */
export const buyerSpec = (bw: BrowserWorld, directory: string, id: string) =>
  Effect.gen(function* runBuyerSpec() {
    const { buyer } = bw;
    if (buyer === undefined) {
      return yield* new JourneyFailure({ step: 'the world has no B2B deployment' });
    }
    const path = yield* Path.Path;
    const pattern = [String.raw`(^|\s)`, id.replaceAll(/[.-]/gu, String.raw`\$&`), '$'].join('');
    const execution = runCommand({
      args: ['test', '--config', CONFIG, '--grep', pattern, 'cart-journeys-buyer.spec.ts'],
      directory: path.join(appDirectory, SHELL_DIRECTORY),
      environment: {
        [INPUT_VARIABLE]: path.join(directory, 'buyer-input.json'),
        [OUTPUT_VARIABLE]: path.join(directory, 'facts'),
        [PORT_VARIABLE]: String(buyer.port),
        ...buyer.environment,
      },
      executable: './node_modules/.bin/playwright',
      what: `The Buyer browser spec ${id}`,
    });
    return yield* factsOfRun(directory, id, execution);
  });

const ADDITIONS = '/carts/current/lines';

/** The add and the Cart screen of a visit ended in the states a scenario expects. */
const endedAs = (what: string, facts: Facts, add: string, cart: string) =>
  check(
    facts.add?.state === add && facts.cart?.state === cart,
    `${what}: add ${facts.add?.state ?? 'none'}, Cart ${facts.cart?.state ?? 'none'} (expected add ${add}, Cart ${cart})`,
  );

const plain = (value: string): string => value.replaceAll(/[\u00A0\u202F]/gu, ' ');

/** Which of the reference UI's own sentences a page shows, by name: a page also holds the Buyer's data, so none is quoted. */
const wordsOn = (text: string): string => {
  const shown = Object.entries(WORDS).filter(([, words]) => text.includes(words));
  return shown.length === 0 ? 'none of the known words' : `the words ${shown.map(([name]) => name).join(', ')}`;
};

/** The closed code an answer states under `key`; the rest of a body or a header is never part of a message. */
const codeIn = (body: string | undefined, key: 'code' | 'entry'): string =>
  new RegExp(`"${key}":"(?<value>[A-Z_]+)"`, 'u').exec(body ?? '')?.groups?.['value'] ?? `no ${key}`;

const said = (facts: Facts, key: string): string => facts.steps[key] ?? '';

/** The D24 requests of the Buyer deployment since a mark, by method and path part, with the status and body answered. */
const callsSince = (bw: BrowserWorld, mark: number, method: string, part: string) =>
  bw.relay
    .calls()
    .slice(mark)
    .filter(({ request }) => request.method === method && request.path.includes(part));

/** Runs a spec and, at each handshake it raises, does what the scenario does (a revocation), then lets the page go on. */
const withHandshakes = <StepRequirements>(
  context: BuyerContext,
  spec: string,
  steps: readonly { readonly act: Effect.Effect<unknown, never, StepRequirements>; readonly name: string }[],
) =>
  Effect.gen(function* handshaking() {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const facts = path.join(context.directory, 'facts');
    const fiber = yield* Effect.forkScoped(buyerSpec(context.bw, context.directory, spec));
    for (const { act, name } of steps) {
      const ready = path.join(facts, `${name}.ready`);
      let waited = 0;
      while (!(yield* fileSystem.exists(ready).pipe(Effect.orElseSucceed(() => false)))) {
        yield* Effect.sleep('250 millis');
        waited += 250;
        if (fiber.pollUnsafe() !== undefined) {
          return yield* Fiber.join(fiber);
        }
        if (waited > 240_000) {
          return yield* Effect.fail(new JourneyFailure({ step: `the page never reached ${name}` }));
        }
      }
      yield* act;
      yield* fileSystem.makeDirectory(facts, { recursive: true });
      yield* fileSystem.writeFileString(path.join(facts, `${name}.go`), '');
    }
    return yield* Fiber.join(fiber);
  });

/** What D24 answered to the last addition and what the owners answered last, by status and code, for a refused add. */
const diagnosis = (bw: BrowserWorld): string => {
  const add = bw.relay.calls().findLast(({ request }) => request.method === 'POST' && request.path.includes(ADDITIONS));
  const owners = bw.trail.calls.slice(-6).map(({ owner, status }) => `${owner} ${String(status)}`);
  return `D24 ${String(add?.response.status)} ${codeIn(add?.response.body, 'code')} | owners: ${owners.join(', ')}`;
};

/** The Buyer's add ended as an added line and a Cart with that line and its NET price ("bez DPH", the amount without VAT). */
const addedWithNetPrice = (bw: BrowserWorld, what: string, facts: Facts) =>
  Effect.gen(function* added() {
    yield* check(
      said(facts, 'pageAdd') === 'true',
      `${what}: the B2B product page offered no add: it shows ${wordsOn(said(facts, 'productPage'))}`,
    );
    yield* check(
      facts.add?.state === 'ADDED',
      `${what}: the add ended ${facts.add?.state ?? 'nowhere'} | ${diagnosis(bw)}`,
    );
    yield* check(facts.cart?.state === 'LINES', `${what}: the Cart screen shows ${facts.cart?.state ?? 'nothing'}`);
    const cart = plain(facts.cart?.text ?? '');
    yield* check(
      cart.includes('Fixture product') && /\b80,00/u.test(cart) && /bez DPH/u.test(cart),
      `${what}: the Cart shows no line with the NET amount 80,00 “bez DPH”: it shows ${wordsOn(cart)}`,
    );
  });

export const buyerJourneys = (context: BuyerContext) => {
  const { bw, directory, journey } = context;
  const kit = bw.buyer?.kit;
  if (kit === undefined) {
    // A world without a B2B deployment records no Buyer journey: the suite that hosts one does (`commerce-storefront-cart-buyer-browser.test.ts`).
    return Effect.void;
  }
  const run = (id: string) => buyerSpec(bw, directory, id);

  const first = journey(
    'i2.buyer',
    Effect.gen(function* buyerAdd() {
      const mark = bw.relay.calls().length;
      const facts = yield* run('buyer.path');
      yield* addedWithNetPrice(bw, 'Counterparty Buyer add on the B2B product page', facts);
      const reads = callsSince(bw, 0, 'GET', '/b2b-products/');
      yield* check(
        reads.length >= 3 && reads.every(({ response }) => response.status === 200),
        `the B2B product page's three reads of D24 did not all answer 200 (${reads.map(({ response }) => String(response.status)).join(', ')})`,
      );
      const adds = callsSince(bw, mark, 'POST', ADDITIONS);
      yield* check(
        adds[0]?.response.status === 200 || adds[0]?.response.status === 201,
        `D24 answered ${String(adds[0]?.response.status)} to the first add`,
      );
      // The rest of the same visit: change, reload, a second device, removal, again, Checkout entry.
      yield* check(
        said(facts, 'readyAfterAdd') === 'true',
        `after the first add the Cart is not ready: it shows ${wordsOn(said(facts, 'afterAdd'))}`,
      );
      yield* check(
        said(facts, 'quantityChanged') === '3' && said(facts, 'changeStatus') === '200',
        `the change of the quantity: ${said(facts, 'quantityChanged')} (${said(facts, 'changeStatus')})`,
      );
      yield* check(
        said(facts, 'quantityAfterReload') === '3',
        `after a reload the quantity is ${said(facts, 'quantityAfterReload')}, not 3`,
      );
      yield* check(
        said(facts, 'secondDevice') === 'LINES' && said(facts, 'secondDeviceQuantity') === '3',
        `on a second device the Cart is ${said(facts, 'secondDevice')} with quantity ${said(facts, 'secondDeviceQuantity')}`,
      );
      yield* check(
        said(facts, 'afterRemoval') === 'EMPTY',
        'removing the last line did not leave the owner’s empty Cart',
      );
      yield* check(
        said(facts, 'readdState') === 'ADDED',
        `the same product added again said ${said(facts, 'readdState')}`,
      );
      yield* check(
        said(facts, 'continueEnabled') === 'true',
        `after the second add Continue is not enabled: the Cart shows ${wordsOn(said(facts, 'afterReadd'))}`,
      );
      yield* check(
        said(facts, 'afterContinue').includes(WORDS.checkoutAllowed),
        `after Continue the page shows ${wordsOn(said(facts, 'afterContinue'))}`,
      );
      yield* check(
        said(facts, 'cartAfterContinue') === 'LINES',
        'after Continue the Cart is not still open with its line',
      );
      const entry =
        callsSince(bw, mark, 'POST', 'checkout-entry').at(0) ?? callsSince(bw, mark, 'GET', 'checkout-entry').at(0);
      yield* check(
        entry?.response.status === 200 && entry.response.body.includes('"entry":"ALLOWED"'),
        `D24 answered ${String(entry?.response.status)} to the Checkout entry: ${codeIn(entry?.response.body, 'entry')}`,
      );
      return {
        observed: `a Buyer of the B2B Storefront added from the B2B product page (the Product's public price with VAT is shown there, the Cart shows the NET amount 80,00 “bez DPH”), changed the quantity to 3, reloaded, saw it on a second device, removed the line, added again and Continue was answered “${WORDS.checkoutAllowed}” (D24 entry ALLOWED) while the Cart stays open`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

  const pair = journey(
    'i2.buyer-pair',
    Effect.gen(function* buyerPair() {
      const facts = yield* run('buyer.pair');
      yield* check(
        said(facts, 'firstAddState') === 'ADDED' && said(facts, 'firstCartState') === 'LINES',
        `the first Buyer: add ${said(facts, 'firstAddState')}, Cart ${said(facts, 'firstCartState')}`,
      );
      yield* check(
        said(facts, 'secondBeforeAdd') === 'EMPTY',
        `before it added anything the second Buyer of the same firm saw ${said(facts, 'secondBeforeAdd')}, not an empty Cart of its own`,
      );
      yield* check(
        said(facts, 'secondAddState') === 'ADDED' && said(facts, 'secondCartState') === 'LINES',
        `the second Buyer: add ${said(facts, 'secondAddState')}, Cart ${said(facts, 'secondCartState')}`,
      );
      yield* check(
        said(facts, 'firstQuantity') === '1' && said(facts, 'secondQuantity') === '4',
        `quantities: first ${said(facts, 'firstQuantity')}, second ${said(facts, 'secondQuantity')} (expected 1 and 4)`,
      );
      yield* check(
        said(facts, 'firstAfterSecondChange') === '1',
        `after the second Buyer changed its line the first Buyer's Cart shows ${said(facts, 'firstAfterSecondChange')}, not 1`,
      );
      return {
        observed:
          'two Buyers of one company, each in a browser of its own, added the same Product: each Cart is its own (first 1, second 4 after its own change, the first unmoved)',
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

  const foreign = journey(
    'i2.buyer-foreign',
    Effect.gen(function* foreignActors() {
      const other = yield* run('buyer.foreign.otherFirm');
      const retail = yield* run('buyer.foreign.retail');
      yield* endedAs('a Buyer of another company on the B2B deployment', other, 'FORBIDDEN', 'FORBIDDEN');
      yield* endedAs(
        'the Retail customer on the B2B deployment (no Cart across the Channel)',
        retail,
        'FORBIDDEN',
        'FORBIDDEN',
      );
      return {
        observed: `a Buyer of another firm: add ${other.add?.state ?? 'none'} (${String(other.add?.status)}), Cart ${other.cart?.state ?? 'none'}; the Retail customer on the B2B deployment: add ${retail.add?.state ?? 'none'} (${String(retail.add?.status)}), Cart ${retail.cart?.state ?? 'none'}`,
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

  const rights = journey(
    'i2.buyer-rights',
    Effect.gen(function* rightsMatrix() {
      const mark = bw.relay.calls().length;
      const readOnly = yield* run('buyer.right.read-only');
      const prepareOnly = yield* run('buyer.right.prepare-only');
      const neither = yield* run('buyer.right.neither');
      yield* endedAs('only counterparty.cart.read', readOnly, 'FORBIDDEN', 'EMPTY');
      yield* endedAs('only counterparty.purchase.prepare', prepareOnly, 'FORBIDDEN', 'FORBIDDEN');
      const preparedBody = callsSince(bw, mark, 'POST', ADDITIONS).find(
        ({ response }) => response.status === 403 && response.body.includes('ACTION_PERMISSION_DENIED'),
      );
      yield* check(
        preparedBody !== undefined && !/"lineId"|"lines"/u.test(preparedBody.response.body),
        `the reply to the write of a Buyer without read exposes the Cart or is not the refusal: ${codeIn(preparedBody?.response.body, 'code')}`,
      );
      yield* endedAs('neither right', neither, 'FORBIDDEN', 'FORBIDDEN');
      return {
        observed:
          'the rights matrix on real operations in a browser: only read (add refused, empty Cart readable), only prepare (the write’s reply is refused and shows no content, the Cart is not shown), neither (both refused); both is the journey i2.buyer',
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

  const revoke = journey(
    'i2.buyer-revoke',
    Effect.gen(function* revocation() {
      if (kit === undefined) {
        return yield* new JourneyFailure({ step: 'the world gave the Buyer journeys no revoke' });
      }
      const mark = bw.relay.calls().length;
      const add = yield* withHandshakes(context, 'buyer.revoke-add', [
        { act: kit.revoke('revokeAdd', 'prepare'), name: 'revoke-add' },
      ]);
      yield* check(
        add.add?.state === 'FORBIDDEN' && add.cart?.state === 'EMPTY',
        `after the prepare grant was revoked between the page and the write: add ${add.add?.state ?? 'none'}, Cart ${add.cart?.state ?? 'none'} (expected the add refused, no Cart written, the Cart still readable)`,
      );
      const change = yield* withHandshakes(context, 'buyer.revoke-change', [
        { act: kit.revoke('revokeChange', 'prepare'), name: 'revoke-change' },
      ]);
      yield* check(
        said(change, 'changeStatus') === '403',
        `a change from the old tab after the prepare grant was revoked answered ${said(change, 'changeStatus')}, not 403`,
      );
      yield* check(
        said(change, 'afterState') === 'LINES' && said(change, 'afterQuantity') === said(change, 'before'),
        `after the refused change the Cart shows ${said(change, 'afterState')} with quantity ${said(change, 'afterQuantity')} (was ${said(change, 'before')}): the read stays authorised and nothing changed`,
      );
      const read = yield* withHandshakes(context, 'buyer.revoke-read', [
        { act: kit.revoke('revokeRead', 'read'), name: 'revoke-read' },
      ]);
      yield* check(
        said(read, 'afterRevokeState') === 'FORBIDDEN',
        `after the read grant was revoked the Cart screen shows ${said(read, 'afterRevokeState')}: ${wordsOn(said(read, 'afterRevokeText'))}`,
      );
      yield* check(
        said(read, 'stillSignedIn') === 'true',
        'after the read grant was revoked the Buyer fell back to a Guest',
      );
      const refused = callsSince(bw, mark, 'GET', '/carts/current').filter(({ response }) => response.status === 403);
      yield* check(refused.length > 0, 'D24 refused no read after the revocation');
      return {
        observed:
          'a prepare grant revoked between the page and the write refuses the add (no Cart written, the Cart still readable); revoked from an old tab it refuses the change with 403 and the line stays; a read grant revoked shows the Cart as forbidden and does not turn the Buyer into a Guest',
        outcome: 'PASSED',
      } satisfies Verdict;
    }),
  );

  return Effect.gen(function* all() {
    yield* first;
    yield* pair;
    yield* foreign;
    yield* rights;
    yield* revoke;
  });
};
