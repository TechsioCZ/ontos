import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import { AddCartItemPayloadSchema } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { AddCartItemPayload, CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { NodeCrypto } from '@effect/platform-node';
import type { ActionCoreError, OwnerAuthorizationInput } from '@app/core-runtime';
import { makeScriptedBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { makeOwnerApplicationCompositionFixture } from '@app/core-runtime/testing/module-contract';
import { CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import {
  ActionRuntime,
  makeActiveApplicationCompositionService,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { runGovernedActionHttp } from '@app/core-runtime/http/action-runner';
import { Effect, Predicate, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { addCartItemAction } from '../../src/actions/add-cart-item.action.ts';
import { commerceCartRegistration } from '../../vertical.registration.ts';

/*
 * #1973 through the real Action runtime: two sends of one Idempotency-Key. The second is a retry that carries its own,
 * fresh candidate receipt; the runtime answers it with the saved reply and asks the Cart's owner overlay to judge the
 * replay first, with the owner facts the Cart's own Action states for THAT send: the receipt it presented, the context
 * it holds and the candidate it names. The overlay opens that receipt, never the one of the first send.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-0000000000a1';
const authBindingId = '10000000-0000-4000-8000-0000000000a1';
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const unit = Schema.decodeUnknownSync(ProductUnitRefSchema)(
  ref('commerce.catalog.product-unit', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
);
const selection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  productRef: ref('commerce.catalog.product', '55555555-5555-4555-8555-555555555555'),
  variantRef: ref('commerce.catalog.variant', '66666666-6666-4666-8666-000000000001'),
});
const scope = Schema.decodeUnknownSync(CartScopeSchema)({
  channelId: 'B2C',
  holder: {
    kind: 'PRINCIPAL',
    principalId,
    purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
  },
  marketId: '60000000-0000-4000-8000-000000000001',
  sellingLegalEntityId: legalEntityId,
  storefrontId: '70000000-0000-4000-8000-000000000001',
  tenantId,
});
const cartRef = {
  moduleId: 'commerce.cart',
  resourceId: '99999999-9999-4999-8999-999999999999',
  resourceType: 'commerce.cart.cart',
  tenantId,
} as const;
const sendOf = (suffix: string, base: AddCartItemPayload['base']) =>
  Schema.decodeUnknownSync(AddCartItemPayloadSchema)({
    additions: [{ quantity: { amount: '2', unitRef: unit }, selection }],
    base,
    candidateReceipt: `cart:candidate-receipt:${suffix}.${'B'.repeat(43)}`,
    contextRef: `ccc:purchase:${suffix.padEnd(24, 'x')}`,
    scope,
  });

const factOf = (input: OwnerAuthorizationInput, name: string) => input.ownerFacts?.[`commerce.cart.candidate.${name}`];

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('judges the replay of the second send on the receipt that send presented, not the first one', () =>
    Effect.gen(function* twoSendsOfOneKey() {
      let submits = 0;
      const replays: OwnerAuthorizationInput[] = [];
      const service = {
        confirmPrice: () => Effect.die('not asked'),
        read: () => Effect.die('not asked'),
        submit: () =>
          Effect.sync(() => {
            submits += 1;
            return { cartRef, outcome: 'CREATED', revision: 1 } as const;
          }),
      };
      const harness = yield* makeActionTestHarness({
        accessDecision: makeScriptedBoundAccessGate('allowed').bound,
        actionPermission: 'allowed',
        onOwnerAuthorization: () => 'allowed',
        onOwnerReplayAuthorization: (input) => {
          replays.push(input);
          return 'allowed';
        },
        ownerRegistration: commerceCartRegistration,
        services: [bindActionTestServices(addCartItemAction, service)],
      });
      const send = (suffix: string, base: AddCartItemPayload['base']) =>
        harness.runtime.runAction({
          payload: sendOf(suffix, base),
          principal: {
            authBindingId,
            authContextRef: 'cart-replay-test',
            authMethod: 'session',
            legalEntityId,
            principalId,
            tenantId,
          },
          registration: addCartItemAction,
          savedReply: 'answer',
          transport: { correlationId: 'cart-replay-test', idempotencyKey: 'add-once' },
        });
      const first = yield* send('first', { kind: 'NO_OPEN_CART' });
      // The retry is judged afresh: the Cart it reads now is at revision 1, and it carries a receipt of its own.
      const retry = yield* send('second', { cartRef, kind: 'OPEN_CART', revision: 1 });
      expect(retry).toEqual(first);
      expect(submits).toBe(1);
      // The first send is no replay; the second is, and the owner overlay is asked once, with the second send's facts.
      expect(replays).toHaveLength(1);
      const [replay] = replays;
      expect(replay?.operationKey).toBe('commerce.cart.add-cart-item');
      expect(replay === undefined ? undefined : factOf(replay, 'receipt')).toBe(
        `cart:candidate-receipt:second.${'B'.repeat(43)}`,
      );
      expect(replay === undefined ? undefined : factOf(replay, 'contextRef')).toBe(
        `ccc:purchase:${'second'.padEnd(24, 'x')}`,
      );
      expect(replay === undefined ? '' : (factOf(replay, 'material') ?? '')).toContain('"OPEN_CART"');
    }),
  );
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect(
    'answers the saved reply inside the seven-day window and ACTION_ALREADY_COMMITTED after it, with one effect (#1973)',
    () =>
      Effect.gen(function* sevenDayBoundary() {
        const day = 24 * 60 * 60 * 1000;
        const committedAt = Date.UTC(2026, 10, 1, 12, 0);
        yield* TestClock.setTime(committedAt);
        let submits = 0;
        const service = {
          confirmPrice: () => Effect.die('not asked'),
          read: () => Effect.die('not asked'),
          submit: () =>
            Effect.sync(() => {
              submits += 1;
              return { cartRef, outcome: 'CREATED', revision: 1 } as const;
            }),
        };
        // Reobserve the owner on each load: the default one-hour lease expires before the replay boundary.
        const observeComposition = makeOwnerApplicationCompositionFixture({
          ownerRegistration: commerceCartRegistration,
        });
        const { expectedDeployment } = yield* observeComposition;
        const harness = yield* makeActionTestHarness({
          accessDecision: makeScriptedBoundAccessGate('allowed').bound,
          actionPermission: 'allowed',
          applicationComposition: makeActiveApplicationCompositionService(
            observeComposition.pipe(
              Effect.map(({ snapshot }) => snapshot),
              Effect.orDie,
            ),
          ),
          expectedDeployment,
          onOwnerAuthorization: () => 'allowed',
          onOwnerReplayAuthorization: () => 'allowed',
          ownerRegistration: commerceCartRegistration,
          services: [bindActionTestServices(addCartItemAction, service)],
        });
        const send = () =>
          harness.runtime.runAction({
            payload: sendOf('boundary', { kind: 'NO_OPEN_CART' }),
            principal: {
              authBindingId,
              authContextRef: 'cart-replay-test',
              authMethod: 'session',
              legalEntityId,
              principalId,
              tenantId,
            },
            registration: addCartItemAction,
            savedReply: 'answer',
            transport: { correlationId: 'cart-replay-test', idempotencyKey: 'add-at-boundary' },
          });
        const first = yield* send();
        // Exactly seven days after completion the original answer is still returned, without a second effect.
        yield* TestClock.setTime(committedAt + 7 * day);
        expect(yield* send()).toEqual(first);
        expect(submits).toBe(1);
        // One millisecond past the window Core no longer returns the answer: the recorded invocation is confirmed without a
        // body (ACTION_ALREADY_COMMITTED), which proves no change of the Cart by itself, and the handler never runs again.
        yield* TestClock.setTime(committedAt + 7 * day + 1);
        const stopped = yield* send().pipe(Effect.flip);
        expect(Predicate.isTagged(stopped, 'ActionAlreadyCommitted')).toBe(true);
        expect(submits).toBe(1);
      }),
  );
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect(
    'through the Action HTTP seam the handler receives the real receipt, context and base; a retry under the key with fresh proofs is answered from the saved reply and another intent conflicts (#1973)',
    () =>
      Effect.gen(function* throughTheSeam() {
        const seen: { base: unknown; candidateReceipt: string | undefined; contextRef: string }[] = [];
        const service = {
          confirmPrice: () => Effect.die('not asked'),
          read: () => Effect.die('not asked'),
          submit: (authority: {
            readonly base: unknown;
            readonly candidateReceipt?: string | undefined;
            readonly contextRef: string;
          }) =>
            Effect.sync(() => {
              seen.push({
                base: authority.base,
                candidateReceipt: authority.candidateReceipt,
                contextRef: authority.contextRef,
              });
              return { cartRef, outcome: 'CREATED', revision: 1 } as const;
            }),
        };
        const harness = yield* makeActionTestHarness({
          accessDecision: makeScriptedBoundAccessGate('allowed').bound,
          actionPermission: 'allowed',
          onOwnerAuthorization: () => 'allowed',
          onOwnerReplayAuthorization: () => 'allowed',
          ownerRegistration: commerceCartRegistration,
          services: [bindActionTestServices(addCartItemAction, service)],
        });
        const trusted = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
          authBindingId,
          authContextRef: 'cart-seam-test',
          authMethod: 'session',
          legalEntityId,
          principalId,
          tenantId,
        });
        const problem = { _tag: 'Problem' as const };
        const post = (payload: AddCartItemPayload) =>
          runGovernedActionHttp({
            endpointHeaders: { idempotencyKey: 'add-through-the-seam', traceId: 'cart-seam-trace' },
            internalProblem: () => problem,
            invalidCorrelationProblem: () => problem,
            mapError: (failure: CartChangeRejected | ActionCoreError) => failure,
            payload,
            principal: { authenticate: () => Effect.succeed(trusted) },
            registration: addCartItemAction,
            requestHeaders: { authorization: Redacted.make('Bearer test'), 'x-correlation-id': 'cart-seam-test' },
          }).pipe(Effect.provideService(ActionRuntime, harness.runtime));

        const first = sendOf('first', { kind: 'NO_OPEN_CART' });
        yield* post(first);
        expect(seen).toEqual([
          {
            base: { kind: 'NO_OPEN_CART' },
            candidateReceipt: `cart:candidate-receipt:first.${'B'.repeat(43)}`,
            contextRef: `ccc:purchase:${'first'.padEnd(24, 'x')}`,
          },
        ]);
        // The retry carries a new context and receipt and a base the first send moved: the saved reply, no second effect.
        const retried = yield* post(sendOf('second', { cartRef, kind: 'OPEN_CART', revision: 1 }));
        expect(retried).toMatchObject({ outcome: 'CREATED', revision: 1 });
        expect(seen).toHaveLength(1);
        // Another intent under the same key is the idempotency conflict, whatever proofs it carries.
        const other = yield* Schema.decodeUnknownEffect(AddCartItemPayloadSchema)({
          ...(yield* Schema.encodeUnknownEffect(AddCartItemPayloadSchema)(first)),
          additions: [{ quantity: { amount: '9', unitRef: unit }, selection }],
        });
        const conflict = yield* post(other).pipe(Effect.flip);
        expect(conflict).toMatchObject({ code: 'action_request_hash_conflict' });
        expect(seen).toHaveLength(1);
      }),
  );
});
