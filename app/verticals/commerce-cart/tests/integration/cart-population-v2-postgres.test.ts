import { defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { randomUUID } from 'node:crypto';

import type { CartTransferPayload } from '@app/commerce-cart-contracts/domain/cart-transfer';
import type { CartRef } from '@app/commerce-cart-contracts/resources/cart';
import { OPEN_SELECTION_POPULATION_V2_PAGE_BYTES } from '@app/commerce-cart-contracts/open-selection-population-v2';
import type {
  OpenSelectionPopulationV2Cursor,
  OpenSelectionPopulationV2Response,
} from '@app/commerce-cart-contracts/open-selection-population-v2';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { Layer, Effect, Option, Schema } from 'effect';
import { WebCrypto } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';

import { CartDraftRejected } from '@app/commerce-cart-contracts/domain/cart-draft';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartPopulationService } from '../../src/services/cart-population.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import {
  contextRef,
  l1bHarness,
  l1bTestLive,
  noCart,
  otherContextRef,
  principalA,
  variant,
} from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1929 (A5) against a real PostgreSQL under the runtime role: the V2 population read is complete (Guest Carts
 * included, no total limit), paged, and carries the generation of the snapshot each page was read at.
 */

const harness = () =>
  l1bHarness({
    customerChange: makeCartCustomerChange,
    handoff: cartHandoffService,
    repeat: cartRepeatService,
    transfer: cartTransferService,
  });
type Harness = Effect.Success<ReturnType<typeof harness>>;

const principalOf = (n: number) => `20000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;
const sessionOf = () => `ccc:guest-session:${randomUUID()}`;
const baseOf = (ack: { readonly cartRef: CartRef; readonly revision: number }) =>
  ({ cartRef: ack.cartRef, kind: 'OPEN_CART', revision: ack.revision }) as const;

let variantsUsed = 0;
const takeVariant = () => {
  variantsUsed += 1;
  return variant(variantsUsed);
};
/** One Cart change adding `count` distinct Selections of the Retail or Guest holder. */
const addMany = (h: Harness, count: number, amount = '1') => ({
  additions: Array.from({ length: count }, () => h.addition(takeVariant(), amount)),
  kind: 'ADD' as const,
});

const readPage = (
  h: Harness,
  after: Option.Option<OpenSelectionPopulationV2Cursor>,
  pageSize: Option.Option<number>,
  tenantId: string = h.tenantId,
) =>
  h.database
    .transaction((transaction) => {
      const operational = h.operationScope(principalA, false);
      return installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => cartPopulationService(executor, operational)),
        Effect.flatMap((service) => service.readPopulationPage({ after, pageSize, tenantId })),
      );
    })
    .pipe(Effect.provideService(WebCrypto.WebCrypto, globalThis.crypto));

const readV1 = (h: Harness) =>
  h.database
    .transaction((transaction) => {
      const operational = h.operationScope(principalA, false);
      return installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => cartPopulationService(executor, operational)),
        Effect.flatMap((service) => service.readPopulation(h.tenantId)),
      );
    })
    .pipe(Effect.provideService(WebCrypto.WebCrypto, globalThis.crypto));

/** The pages of one walk, from the first to the last. */
const walk = (
  h: Harness,
  pageSize: Option.Option<number> = Option.none(),
): Effect.Effect<readonly OpenSelectionPopulationV2Response[], Effect.Error<ReturnType<typeof readPage>>> => {
  const from = (
    after: Option.Option<OpenSelectionPopulationV2Cursor>,
    pages: readonly OpenSelectionPopulationV2Response[],
  ): Effect.Effect<readonly OpenSelectionPopulationV2Response[], Effect.Error<ReturnType<typeof readPage>>> =>
    readPage(h, after, pageSize).pipe(
      Effect.flatMap((page) => {
        const read = [...pages, page];
        return Option.isNone(page.next) ? Effect.succeed(read) : from(Option.some(page.next.value), read);
      }),
    );
  return from(Option.none(), []);
};

/** `principalCarts` Retail Carts and `guestCarts` Guest Carts, each holding `perCart` Selections. */
const seed = Effect.fn('CartPopulationV2Test.seed')(function* seedCarts(
  h: Harness,
  population: { readonly guestCarts: number; readonly perCart: number; readonly principalCarts: number },
) {
  const carts = [];
  for (let index = 0; index < population.principalCarts; index += 1) {
    const actor = principalOf(index + 10);
    const scope = h.principalScope(actor);
    carts.push({
      ack: yield* h.submit(actor, scope, noCart, addMany(h, population.perCart)),
      actor,
      scope,
    });
  }
  for (let index = 0; index < population.guestCarts; index += 1) {
    const scope = h.guestScope(sessionOf());
    carts.push({
      ack: yield* h.submit(principalA, scope, noCart, addMany(h, population.perCart)),
      actor: principalA,
      scope,
    });
  }
  return carts;
});

const entriesOf = (pages: readonly OpenSelectionPopulationV2Response[]) => pages.flatMap(({ entries }) => entries);

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'holds exactly 1,000 entries, Guest and Principal Carts mixed, without leaking a Guest secret (#1929)',
    () =>
      Effect.gen(function* exactlyAThousand() {
        const h = yield* harness();
        yield* h.initialize;
        yield* seed(h, { guestCarts: 5, perCart: 100, principalCarts: 5 });
        const pages = yield* walk(h, Option.some(300));
        const entries = entriesOf(pages);
        expect(entries).toHaveLength(1000);
        expect(pages.length).toBe(4);
        expect(new Set(pages.map(({ generation }) => generation)).size).toBe(1);
        expect(new Set(entries.map(({ selectionId }) => selectionId)).size).toBe(1000);
        expect(entries.filter(({ holder }) => holder.kind === 'GUEST')).toHaveLength(500);
        expect(entries.filter(({ holder }) => holder.kind === 'PRINCIPAL')).toHaveLength(500);
        // Only what Catalog needs: a Guest names no session, continuity or evidence reference, no Principal.
        const wire = JSON.stringify(pages);
        expect(wire).not.toContain('guest-session');
        expect(wire).not.toContain('evidence-');
        expect(
          entries
            .filter(({ holder }) => holder.kind === 'GUEST')
            .every((entry) => Option.isNone(entry.createdByPrincipalId)),
        ).toBe(true);
        // The published V1 read keeps its meaning: Principal Carts only, capped, and still answering at 500.
        const v1 = yield* readV1(h);
        expect(v1.selectionCount).toBe(500);
        expect(v1.protocol).toBe('CART_OPEN_SELECTION_POPULATION.v1');
        // The default page size bounds a page even when the caller names none.
        const defaulted = yield* readPage(h, Option.none(), Option.none());
        expect(defaulted.entries).toHaveLength(200);
        expect(Option.isSome(defaulted.next)).toBe(true);
      }),
  );

  suite.effect('holds 1,001 entries where V1 fails closed and V2 stays complete (#1929)', () =>
    Effect.gen(function* aThousandAndOne() {
      const h = yield* harness();
      yield* h.initialize;
      yield* seed(h, { guestCarts: 0, perCart: 100, principalCarts: 10 });
      const extra = h.principalScope(principalOf(99));
      yield* h.submit(principalOf(99), extra, noCart, addMany(h, 1));
      const pages = yield* walk(h, Option.some(500));
      expect(entriesOf(pages)).toHaveLength(1001);
      expect(pages.map(({ entries }) => entries.length)).toEqual([500, 500, 1]);
      expect(new Set(pages.map(({ generation }) => generation)).size).toBe(1);
      // V1 is unchanged: a Principal population above its cap is refused, never truncated.
      const refused = yield* readV1(h).pipe(Effect.flip);
      assert(Schema.is(CartDraftRejected)(refused), 'Expected a Cart rejection');
      expect(refused.code).toBe('cart_population_unavailable');
      // Every page continues exactly after its cursor.
      for (const [index, page] of pages.entries()) {
        const previous = Option.getOrUndefined(pages[index - 1]?.next ?? Option.none());
        const [head] = page.entries;
        if (previous !== undefined && head !== undefined) {
          expect(
            head.cartRef.resourceId > previous.cartId
              ? head.position === 0
              : head.cartRef.resourceId === previous.cartId && head.position === previous.position + 1,
          ).toBe(true);
        }
      }
    }),
  );

  suite.effect(
    'keeps a population above 2 MiB complete across pages, each page within 2 MiB (#1929)',
    () =>
      Effect.gen(function* aboveTwoMebibytes() {
        const h = yield* harness();
        yield* h.initialize;
        // A deferred trigger rechecks the entire revision for each selection. Keep the same 5,000
        // real writes and 50:50 holder mix, but spread them across smaller revisions.
        yield* seed(h, { guestCarts: 50, perCart: 50, principalCarts: 50 });
        const pages = yield* walk(h, Option.some(500));
        const entries = entriesOf(pages);
        expect(entries).toHaveLength(5000);
        const pageBytes = pages.map(
          ({ entries: pageEntries }) => new TextEncoder().encode(JSON.stringify(pageEntries)).length,
        );
        expect(pageBytes.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(
          OPEN_SELECTION_POPULATION_V2_PAGE_BYTES,
        );
        expect(Math.max(...pageBytes)).toBeLessThanOrEqual(OPEN_SELECTION_POPULATION_V2_PAGE_BYTES);
        expect(pages.length).toBeGreaterThan(1);
        expect(new Set(entries.map(({ selectionId }) => selectionId)).size).toBe(5000);
      }),
    600_000,
  );

  suite.effect('moves the generation when a Cart changes, transfers or closes between two pages (#1929)', () =>
    Effect.gen(function* changesBetweenPages() {
      const h = yield* harness();
      yield* h.initialize;
      const [first, second] = yield* seed(h, { guestCarts: 0, perCart: 3, principalCarts: 2 });
      assert(first !== undefined && second !== undefined, 'Expected two seeded Carts');
      const guest = h.guestScope(sessionOf());
      const guestAck = yield* h.submit(principalA, guest, noCart, addMany(h, 3, '1.5'));

      const firstPage = yield* readPage(h, Option.none(), Option.some(4));
      const cursor = Option.getOrUndefined(firstPage.next);
      assert(cursor !== undefined, 'Expected the first page to leave entries behind');
      // Control: with nothing changed, the next page reports the same generation.
      const calm = yield* readPage(h, Option.some(cursor), Option.some(4));
      expect(calm.generation).toBe(firstPage.generation);

      // A change of one Cart.
      const changed = yield* h.submit(first.actor, first.scope, baseOf(first.ack), addMany(h, 1));
      const afterChange = yield* readPage(h, Option.some(cursor), Option.some(4));
      expect(afterChange.generation).not.toBe(firstPage.generation);

      // A Guest Cart transferred to Retail.
      const beforeTransfer = afterChange.generation;
      const retail = h.principalScope(principalA);
      const payload: CartTransferPayload = {
        source: { base: baseOf(guestAck), contextRef: otherContextRef, scope: guest },
        target: { base: noCart, contextRef, scope: retail },
      };
      yield* h.inTransfer(principalA, {}, (service) => service.transfer(payload, randomUUID(), 'rev-1'));
      const afterTransfer = yield* readPage(h, Option.none(), Option.some(4));
      expect(afterTransfer.generation).not.toBe(beforeTransfer);

      // A Cart closed (the way an expiry closes it).
      yield* h.closeCart(second.actor, second.scope, second.ack.cartRef, second.ack.revision);
      const afterClose = yield* readPage(h, Option.none(), Option.some(4));
      expect(afterClose.generation).not.toBe(afterTransfer.generation);
      expect(changed.revision).toBeGreaterThan(first.ack.revision);

      // A restarted walk is one consistent generation, without the closed Cart and with the moved selections.
      const restarted = yield* walk(h, Option.some(4));
      expect(new Set(restarted.map(({ generation }) => generation)).size).toBe(1);
      const entries = entriesOf(restarted);
      expect(entries.some(({ cartRef }) => cartRef.resourceId === second.ack.cartRef.resourceId)).toBe(false);
      expect(entries.some(({ cartRef }) => cartRef.resourceId === guestAck.cartRef.resourceId)).toBe(false);
      expect(entries).toHaveLength(3 + 1 + 3);
    }),
  );

  suite.effect('answers one Tenant only, and an empty Tenant with an empty complete page (#1929)', () =>
    Effect.gen(function* tenantIsolation() {
      const mine = yield* harness();
      const other = yield* harness();
      yield* mine.initialize;
      yield* other.initialize;
      yield* seed(mine, { guestCarts: 1, perCart: 2, principalCarts: 1 });
      expect(entriesOf(yield* walk(mine))).toHaveLength(4);
      // The other Tenant sees nothing of it.
      const empty = yield* walk(other);
      expect(empty).toHaveLength(1);
      expect(empty[0]?.entries).toEqual([]);
      expect(empty[0]?.next).toEqual(Option.none());
      // A scope of one Tenant cannot ask for another's population.
      const refused = yield* readPage(mine, Option.none(), Option.none(), other.tenantId).pipe(Effect.flip);
      assert(Schema.is(CartDraftRejected)(refused), 'Expected a Cart rejection');
      expect(refused.code).toBe('cart_permission_denied');
    }),
  );

  suite.effect('keeps V1 as it was, with a decimal Quantity held in a Principal Cart (#1929)', () =>
    Effect.gen(function* decimalRegression() {
      const h = yield* harness();
      yield* h.initialize;
      const retail = h.principalScope(principalA);
      yield* h.submit(principalA, retail, noCart, addMany(h, 2, '1.5'));
      yield* h.submit(principalOf(20), h.guestScope(sessionOf()), noCart, addMany(h, 2, '0.25'));
      const v1 = yield* readV1(h);
      expect(v1.scope).toBe('TENANT_ALL_DURABLE_OPEN_PRINCIPAL_CART_SELECTIONS');
      expect(v1.entries).toHaveLength(2);
      expect(v1.entries.every(({ preparationPrincipalId }) => preparationPrincipalId === principalA)).toBe(true);
      expect(v1.revisionToken).toBe(`cart:v1:${h.tenantId}:${v1.generation}:${v1.digest}`);
      // The V2 read sees both Carts and names the same generation.
      const pages = yield* walk(h);
      expect(entriesOf(pages)).toHaveLength(4);
      expect(pages[0]?.generation).toBe(v1.generation);
    }),
  );
});
