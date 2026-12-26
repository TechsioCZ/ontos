import { Effect, Fiber, FileSystem, Path } from 'effect';
import type { Scope } from 'effect';
import type { PlatformError } from 'effect/PlatformError';
import type { ChildProcessSpawner } from 'effect/process';

import { WORDS } from './browser-facts.ts';
import type { Facts } from './browser-facts.ts';
import { runBrowserSpec, writeBrowserInput } from './browser-spec.ts';
import type { BrowserWorld } from './browser-world.ts';
import type { DeploymentStartupFailure } from '../deployments.ts';
import type { JourneyRecord } from './cart-acceptance-model.mts';
import { check, JourneyFailure } from './journey-failure.ts';

/*
 * The Guest journeys of #1997 that no earlier browser journey drove (E29 #1906, lane w84), over the world of
 * `bootBrowserWorld`: Chromium, the reference Storefront and its real BFF, the real D24 and the real owners.
 *
 *  - `i1.same-key-visits`    two visits that reuse the `Idempotency-Key` of the first add never share a session or a foreign
 *                            reply, and the visit that comes back with the session its first reply issued is not charged twice.
 *  - `i1.second-session-change`  a second session with a Cart of its own tries to change and to remove the line of the first
 *                            Cart, at the revision it read and at its own: refused, and no revision moves.
 *  - `i1.refused-without-price` / `i1.refused-without-availability`  the Product page showed the Display Price and offered
 *                            the add, then the owner proof (a Current price, or stock) is withdrawn: the page and a direct
 *                            request to D24 are refused alike, no Cart is created, and the public read of the Product stays.
 *
 * Substituted, and named on the plan parts that use these records: the owner seeds the world writes by SQL, and the SQL that
 * withdraws and restores the price revision and the stock position between the Product page and the add.
 */
export type GuestVerdict = Pick<JourneyRecord, 'blockedBy' | 'firstFailingStep' | 'observed' | 'outcome'>;

const API = '/commerce-storefront-api-api/storefront/v1';
const OK = /^2\d\d$/u;
const CLIENT_ERROR = /^4\d\d$/u;

const problemCode = (body: string): string => /"code"\s*:\s*"(?<code>[A-Z_]+)"/u.exec(body)?.groups?.['code'] ?? '';
const quoted = (text: string): string => `“${text.trim().slice(0, 160)}”`;
const plain = (text: string): string => text.replaceAll(/[\u00A0\u202F]/gu, ' ');

const said = (facts: Facts, key: string): string => facts.steps[key] ?? '';

const isAddition = ({ method, path }: { readonly method?: string | undefined; readonly path: string }) =>
  method === 'POST' && path.includes('/carts/current/lines');

const additionsSince = (bw: BrowserWorld, mark: number) =>
  bw.relay
    .calls()
    .slice(mark)
    .filter(({ request }) => isAddition(request));

/** The calls D24 answered since a mark, as `METHOD path -> status`. */
export const callsSince = (bw: BrowserWorld, mark: number): readonly string[] =>
  bw.relay
    .calls()
    .slice(mark)
    .filter(({ request }) => request.path.startsWith(API))
    .map(
      ({ request, response }) =>
        `${request.method} ${request.path.slice(API.length).split('?')[0] ?? ''} -> ${String(response.status)}`,
    );

/** The owners the Shell relayed to since a mark: who was asked, what, and what they answered. */
const ownersAsked = (bw: BrowserWorld, since: number): string =>
  bw.trail.calls
    .slice(since)
    .map(({ owner, path, status }) => `${owner} ${path.split('?')[0] ?? ''}:${String(status)}`)
    .join('; ');

const sqlOf = (bw: BrowserWorld) => {
  const { accessCase } = bw.world;
  return <Row extends object>(statement: string) => accessCase.admin.unsafe<Row>(statement).pipe(Effect.orDie);
};

/** A fresh run folder with the input the specs read. */
const runFolder = (bw: BrowserWorld) =>
  Effect.gen(function* folder() {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    yield* writeBrowserInput(bw, directory);
    return directory;
  });

/** Runs the spec `id` and, at its handshake `name`, runs `act` before the page goes on. */
const withHandshake = <ActRequirements>(
  bw: BrowserWorld,
  directory: string,
  id: string,
  name: string,
  act: Effect.Effect<unknown, never, ActRequirements>,
) =>
  Effect.gen(function* handshaking() {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const facts = path.join(directory, 'facts');
    const fiber = yield* Effect.forkScoped(runBrowserSpec(bw, directory, id));
    const ready = path.join(facts, `${name}.ready`);
    let waited = 0;
    while (!(yield* fileSystem.exists(ready).pipe(Effect.orElseSucceed(() => false)))) {
      yield* Effect.sleep('250 millis');
      waited += 250;
      if (fiber.pollUnsafe() !== undefined) {
        return yield* Fiber.join(fiber);
      }
      if (waited > 240_000) {
        return yield* new JourneyFailure({ step: `the page never reached ${name}` });
      }
    }
    yield* act;
    yield* fileSystem.makeDirectory(facts, { recursive: true });
    yield* fileSystem.writeFileString(path.join(facts, `${name}.go`), '');
    return yield* Fiber.join(fiber);
  });

const bodyOf = (call: { readonly response: { readonly body: string } } | undefined): string =>
  call?.response.body ?? '';

const firstVisitOf = (
  facts: Facts,
  first: { readonly response: { readonly status: number } } | undefined,
  cartId: string,
): readonly (readonly [boolean, string])[] => [
  [
    OK.test(String(first?.response.status)) && said(facts, 'aState') === WORDS.added,
    `the first visit was answered ${String(first?.response.status)} and its page said ${quoted(said(facts, 'aState'))}`,
  ],
  [cartId !== '' && said(facts, 'aLines') === '1', 'the first visit does not hold its one Cart with one line'],
];

const ownCartOf = (facts: Facts, cartId: string): readonly (readonly [boolean, string])[] => {
  const state = said(facts, 'bState');
  return [
    [
      said(facts, 'bCartId') !== '' && said(facts, 'bCartId') !== cartId && said(facts, 'bCookie') === 'different',
      `the second visit holds the Cart or the session of the first (${said(facts, 'bCartId')}, cookie ${said(facts, 'bCookie')}, ${state})`,
    ],
  ];
};

/** What the first Cart must still hold after the second visit and after its own repeat that presents its session. */
const untouchedAfter = (facts: Facts, cartId: string): readonly (readonly [boolean, string])[] =>
  ['aAfterSecond', 'aAfterReplay'].map((stage) => {
    const revision = said(facts, `${stage}Revision`);
    const lines = said(facts, `${stage}Lines`);
    const quantity = said(facts, `${stage}Quantity`);
    return [
      said(facts, `${stage}CartId`) === cartId &&
        revision === said(facts, 'aRevision') &&
        lines === '1' &&
        quantity === said(facts, 'aQuantity'),
      `the first Cart changed (${stage}: revision ${revision}, ${lines} line(s), quantity ${quantity}) from revision ${said(facts, 'aRevision')}`,
    ] as const;
  });

const ownCartOrRefusal = (
  facts: Facts,
  cartId: string,
  secondStatus: string,
  refused: boolean,
): readonly (readonly [boolean, string])[] =>
  OK.test(secondStatus)
    ? ownCartOf(facts, cartId)
    : [[refused, `the second visit was refused with ${secondStatus} but holds ${said(facts, 'bState')}`]];

const SAME_KEY_BLOCK = {
  issues: [1973, 1997],
  owner:
    'Commerce Storefront API edge (D24) with its Cart add Action idempotency, and Customer Context (Guest session issue): a product decision between the lost-reply rule of #1973 and the “never the same session or a foreign reply” rule of #1997 B3',
  reason:
    'a request that presents no session and the very key of a first add that issued one is answered with the stored reply of that first add, including its Guest session reference and Cart; D24 cannot tell a lost-reply retry of the visitor from a second visitor that knows the key',
} as const;

/** Two visits that use one external key: the second never gets the first's session or reply, the first is not charged twice. */
export const sameKeyVisits = (bw: BrowserWorld) =>
  Effect.gen(function* sameKey() {
    const directory = yield* runFolder(bw);
    const mark = bw.relay.calls().length;
    const facts = yield* runBrowserSpec(bw, directory, 'guest.same-key');
    const key = said(facts, 'key');
    const keyed = additionsSince(bw, mark).filter(({ request }) => request.headers?.['idempotency-key'] === key);
    yield* check(keyed.length === 3, `D24 saw ${String(keyed.length)} additions under the one key, not three visits`);
    const [first, second, third] = keyed;
    const trace = [...keyed.entries()]
      .map(
        ([at, { response }]) => `#${String(at + 1)} ${String(response.status)} ${plain(response.body).slice(0, 220)}`,
      )
      .join(' | ');
    const cartId = said(facts, 'aCartId');
    const secondStatus = String(second?.response.status);
    const handedOver = bodyOf(second).includes(cartId);
    const refused = CLIENT_ERROR.test(secondStatus) && said(facts, 'bState') !== 'OPEN_CART';
    const expectations: (readonly [boolean, string])[] = [
      ...firstVisitOf(facts, first, cartId),
      ...(handedOver ? [] : ownCartOrRefusal(facts, cartId, secondStatus, refused)),
      ...untouchedAfter(facts, cartId),
      [
        String(third?.response.status) === '409' &&
          bodyOf(third).includes('idempotency conflict') &&
          said(facts, 'aReplayStatus') === '409',
        `the repeat of the first visit that presents its session was answered ${String(third?.response.status)}, not the typed idempotency conflict`,
      ],
      [handedOver || refused || OK.test(secondStatus), `the second visit was answered ${secondStatus}`],
    ];
    for (const [holds, step] of expectations) {
      yield* check(holds, `${step} [${trace}; facts ${JSON.stringify(facts.steps).slice(0, 900)}]`);
    }
    const aRevision = said(facts, 'aAfterReplayRevision');
    const head = `two Guests sent the same Idempotency-Key: the first was answered ${String(first?.response.status)} (Cart ${cartId.slice(0, 8)}, revision ${said(facts, 'aRevision')})`;
    const tail = `the first Guest, presenting the session its reply issued with the same key, was answered 409 action idempotency conflict and its Cart stayed at revision ${aRevision} with one line`;
    if (handedOver) {
      return {
        blockedBy: SAME_KEY_BLOCK,
        firstFailingStep: `the second visit with the same key was answered ${secondStatus} with the reply of the first (Cart ${cartId.slice(0, 8)}, the Guest session of the first), not its own session or a refusal`,
        observed: `${head}; the second, with no session, was answered ${secondStatus} with the very same stored reply (same Cart, same Guest session reference, the browser holds the session cookie of the first); ${tail}`,
        outcome: 'BLOCKED_UPSTREAM',
      } satisfies GuestVerdict;
    }
    const secondHolds = OK.test(secondStatus)
      ? `holds its own Cart ${said(facts, 'bCartId').slice(0, 8)} under its own session`
      : `holds no Cart (${quoted(said(facts, 'bText'))})`;
    return {
      observed: `${head}; the second, with no session, was answered ${secondStatus} and ${secondHolds}, never the reply or session of the first; ${tail}`,
      outcome: 'PASSED',
    } satisfies GuestVerdict;
  });

const nobody = (text: string, cartId: string) => !text.includes(cartId);

const ATTEMPTS = [
  ['PATCH at the revision of the first Cart', 'patchAtOriginalRevision'],
  ['DELETE at the revision of the first Cart', 'removeAtOriginalRevision'],
  ['PATCH at the revision of its own Cart', 'patchAtOwnRevision'],
] as const;

/** What a second session's attempts on the first Cart must have been answered, and what both Carts must still hold. */
const refusalsOf = (bw: BrowserWorld, facts: Facts, cartId: string): readonly (readonly [boolean, string])[] => {
  const attempts = ATTEMPTS.flatMap(([what, key]) => {
    const status = said(facts, `${key}Status`);
    const text = plain(said(facts, `${key}Text`));
    return [
      [CLIENT_ERROR.test(status), `${what} from the second session was answered ${status}: ${text.slice(0, 200)}`],
      [
        nobody(text, cartId) && !text.includes(bw.products.purchasable.name),
        `${what} disclosed the first Cart: ${text.slice(0, 200)}`,
      ],
    ] as const;
  });
  return [
    [
      said(facts, 'addAState') === WORDS.added && said(facts, 'addBState') === WORDS.added && cartId !== '',
      `both sessions did not get a Cart (${quoted(said(facts, 'addAState'))} / ${quoted(said(facts, 'addBState'))})`,
    ],
    [
      said(facts, 'bCartId') !== '' && said(facts, 'bCartId') !== cartId,
      'the second session holds the Cart of the first',
    ],
    ...attempts,
    [
      said(facts, 'aAfterRevision') === said(facts, 'aRevision') &&
        said(facts, 'aAfterQuantity') === said(facts, 'aQuantity') &&
        said(facts, 'aAfterLines') === said(facts, 'aLines') &&
        said(facts, 'aAfterCartId') === cartId,
      `the first Cart changed: revision ${said(facts, 'aRevision')} -> ${said(facts, 'aAfterRevision')}, quantity ${said(facts, 'aQuantity')} -> ${said(facts, 'aAfterQuantity')}`,
    ],
    [
      said(facts, 'shownQuantityOfFirst') === said(facts, 'aQuantity'),
      `the first page shows quantity ${said(facts, 'shownQuantityOfFirst')}, not ${said(facts, 'aQuantity')}`,
    ],
    [
      said(facts, 'bAfterRevision') === said(facts, 'bRevision') &&
        said(facts, 'bAfterLines') === said(facts, 'bLines'),
      'the refusals changed the Cart of the second session',
    ],
  ];
};

/** A second session with its own Cart tries to change and remove the line of the first Cart. */
export const secondSessionChange = (bw: BrowserWorld) =>
  Effect.gen(function* secondSession() {
    const directory = yield* runFolder(bw);
    const mark = bw.relay.calls().length;
    const ownerSince = bw.trail.calls.length;
    const facts = yield* runBrowserSpec(bw, directory, 'guest.second-session-change');
    const cartId = said(facts, 'aCartId');
    for (const [holds, step] of refusalsOf(bw, facts, cartId)) {
      yield* check(holds, step);
    }
    const owner = ownersAsked(bw, ownerSince).slice(0, 400);
    const attempted = callsSince(bw, mark).filter((call) => /^(?:PATCH|DELETE) /u.test(call));
    const second = `Guest B (own Cart ${said(facts, 'bCartId').slice(0, 8)}, revision ${said(facts, 'bRevision')})`;
    const first = `Guest A's Cart (${cartId.slice(0, 8)}, revision ${said(facts, 'aRevision')})`;
    return {
      observed: `${second} sent from its browser a PATCH to quantity 9 and a DELETE of the line of ${first} and a PATCH at its own revision: D24 answered ${attempted.join(', ')}; none disclosed the Cart of A; A's Cart stayed at revision ${said(facts, 'aAfterRevision')}, quantity ${said(facts, 'aAfterQuantity')}, shown as ${said(facts, 'shownQuantityOfFirst')}; B's Cart stayed at revision ${said(facts, 'bAfterRevision')}; owners asked: ${owner}`,
      outcome: 'PASSED',
    } satisfies GuestVerdict;
  });

/** What a refusal journey withdraws and restores of the owner proof of the purchase. */
interface Withdrawal {
  readonly id: string;
  readonly reason: 'availability' | 'price';
  readonly restore: Effect.Effect<unknown>;
  readonly spec: string;
  readonly withdraw: Effect.Effect<unknown>;
}

const withdrawals = (bw: BrowserWorld): readonly Withdrawal[] => {
  const sql = sqlOf(bw);
  const tenant = bw.world.tenantA;
  const variant = bw.products.purchasable.variantId;
  const priceOf = `select price_id from pricing.prices where tenant_id = '${tenant}' and catalog_selection -> 'variantRef' ->> 'resourceId' = '${variant}'`;
  const stockOf = `select stock_item_id from inventory.stock_items where tenant_id = '${tenant}' and exact_selection_meaning_id = 'catalog-variant:${variant}'`;
  const guarded = (table: string, change: string) =>
    Effect.gen(function* guard() {
      yield* sql(`alter table ${table} disable trigger user`);
      yield* sql(change).pipe(Effect.ensuring(sql(`alter table ${table} enable trigger user`)));
    });
  return [
    {
      id: 'i1.refused-without-price',
      reason: 'price',
      restore: guarded(
        'pricing.price_schedule_entries',
        `update pricing.price_schedule_entries set effective_to = null where tenant_id = '${tenant}' and price_id in (${priceOf})`,
      ),
      spec: 'guest.refused.price',
      withdraw: guarded(
        'pricing.price_schedule_entries',
        `update pricing.price_schedule_entries set effective_to = now() - interval '1 minute' where tenant_id = '${tenant}' and price_id in (${priceOf})`,
      ),
    },
    {
      id: 'i1.refused-without-availability',
      reason: 'availability',
      restore: guarded(
        'inventory.stock_positions',
        `update inventory.stock_positions set on_hand_amount = 25 where tenant_id = '${tenant}' and stock_item_id in (${stockOf})`,
      ),
      spec: 'guest.refused.availability',
      withdraw: guarded(
        'inventory.stock_positions',
        `update inventory.stock_positions set on_hand_amount = 0 where tenant_id = '${tenant}' and stock_item_id in (${stockOf})`,
      ),
    },
  ];
};

/** The Product page showed the Display Price; the owner proof is withdrawn; the add is refused, in the page and directly. */
export const refusedAfterDetail = (bw: BrowserWorld, reason: 'availability' | 'price') =>
  Effect.gen(function* refused() {
    const withdrawal = withdrawals(bw).find((one) => one.reason === reason);
    if (withdrawal === undefined) {
      return yield* new JourneyFailure({ step: `no withdrawal of ${reason}` });
    }
    const directory = yield* runFolder(bw);
    const mark = bw.relay.calls().length;
    const ownerSince = bw.trail.calls.length;
    // The proof stays withdrawn from the handshake until the direct request was made, and is restored on every exit.
    const { direct, facts } = yield* Effect.gen(function* withdrawn() {
      const seen = yield* withHandshake(bw, directory, withdrawal.spec, `refused-${reason}`, withdrawal.withdraw);
      return { direct: yield* bw.directAdd(bw.products.purchasable), facts: seen };
    }).pipe(Effect.ensuring(withdrawal.restore));
    const [posted] = additionsSince(bw, mark);
    const owner = ownersAsked(bw, ownerSince);
    yield* check(
      said(facts, 'detailStatus') === '200' &&
        said(facts, 'detailNamed') === 'true' &&
        said(facts, 'detailShowsPrice') === 'true',
      `the public Product read did not succeed with its Display Price (status ${said(facts, 'detailStatus')}, named ${said(facts, 'detailNamed')}, price ${said(facts, 'detailShowsPrice')})`,
    );
    const pageStatus = said(facts, 'addStatus');
    yield* check(
      CLIENT_ERROR.test(pageStatus) && posted?.response.status === Number(pageStatus),
      `the page's add was answered ${pageStatus} (D24: ${String(posted?.response.status)}), not a refusal: ${owner.slice(0, 300)}`,
    );
    yield* check(
      [WORDS.rejected, WORDS.notPurchasable].some((words) => words === said(facts, 'addState')),
      `the page said ${quoted(said(facts, 'addText'))}, not a safe reason for the refusal`,
    );
    yield* check(
      direct.status === Number(pageStatus) && problemCode(direct.text) === problemCode(posted?.response.body ?? ''),
      `a direct request to D24 was answered ${String(direct.status)} ${problemCode(direct.text)}, the page's ${pageStatus} ${problemCode(posted?.response.body ?? '')}`,
    );
    yield* check(
      said(facts, 'cartState') !== 'OPEN_CART' && said(facts, 'cartLines') === '0',
      `a Cart exists after the refusal (${said(facts, 'cartState')}, ${said(facts, 'cartLines')} line(s))`,
    );
    const cartWrites = bw.trail.calls
      .slice(ownerSince)
      .filter(({ owner: name, path, status }) => name === 'commerce-cart' && status < 300 && !/read/u.test(path));
    yield* check(
      cartWrites.length === 0,
      `the Cart owner wrote after the refusal: ${cartWrites.map(({ path }) => path).join(', ')}`,
    );
    const withdrawn = reason === 'price' ? 'Current price revision was ended' : 'stock position was set to 0';
    return {
      observed: `the Product page answered 200 and showed “Fixture product” with its Display Price while the visitor had no Guest Cart; after the ${withdrawn} the add was refused ${pageStatus} ${problemCode(direct.text)} in the page (${quoted(said(facts, 'addText'))}) and the same request sent straight to D24 answered ${String(direct.status)} ${problemCode(direct.text)}; no Cart was created (${quoted(said(facts, 'cartScreen'))}, the Cart owner was asked no write); owners asked: ${owner.slice(0, 500)}`,
      outcome: 'PASSED',
    } satisfies GuestVerdict;
  });

type GuestJourney = (
  bw: BrowserWorld,
) => Effect.Effect<
  GuestVerdict,
  DeploymentStartupFailure | JourneyFailure | PlatformError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope
>;

export const GUEST_JOURNEYS: readonly { readonly id: string; readonly run: GuestJourney }[] = [
  { id: 'i1.same-key-visits', run: sameKeyVisits },
  { id: 'i1.second-session-change', run: secondSessionChange },
  { id: 'i1.refused-without-availability', run: (bw) => refusedAfterDetail(bw, 'availability') },
  { id: 'i1.refused-without-price', run: (bw) => refusedAfterDetail(bw, 'price') },
];
