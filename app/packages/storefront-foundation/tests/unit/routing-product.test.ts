import { expect, it } from 'effect-rstest';

import {
  OwnerCapabilityMissingError,
  OwnerIndeterminateError,
  OwnerRateLimitedError,
  OwnerResponseMismatchError,
  OwnerUnavailableError,
} from '@app/storefront-foundation/resolution';
import { resolveRouteTarget, routeTargetKey } from '@app/storefront-foundation/routing';
import type { ProductNavigation } from '@app/storefront-foundation/routing';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts/notices';
import { Layer, Effect, Redacted } from 'effect';

import {
  detail,
  disclosed,
  open,
  productRef,
  productTarget,
  recordedOwners,
  requestContext,
  tenantId,
  uuid,
  variantRef,
} from './support/routing-fixtures.ts';
import type { RecordedOwners } from './support/routing-fixtures.ts';

const context = requestContext();
const product = productTarget(10);
const exact = (n: number, tenant = tenantId): ProductNavigation => ({
  kind: 'DEEP_LINK',
  selection: { kind: 'EXACT_VARIANT', variantRef: variantRef(n, tenant) },
});

const run = (owners: RecordedOwners, navigation?: ProductNavigation, target = product) =>
  Effect.flatMap(Layer.build(owners.layer), (facts) =>
    Effect.provideContext(
      resolveRouteTarget(navigation === undefined ? { context, target } : { context, navigation, target }),
      facts,
    ),
  );

const visible = (variants: readonly number[], over = {}) =>
  recordedOwners({ gate: open, product: Effect.succeed(disclosed(detail(10, variants, over))) });

// A2-F11, S09, H6: the gate answers first, and nothing else is read for a Product that is not disclosed
it.effect('discloses nothing of a Product the gate does not show and reads no more of it', () =>
  Effect.gen(function* hidden() {
    const owners = recordedOwners({ product: Effect.succeed(disclosed(detail(10, [20]))) });
    const resolution = yield* run(owners);
    expect(resolution).toEqual({ diagnostic: { reason: 'NOT_DISCLOSED' }, outcome: 'MASKED' });
    expect(owners.calls.gate).toHaveLength(1);
    expect(owners.calls.product).toHaveLength(0);
  }),
);

// A2-F12, S15: a bad exact Variant is not an oracle for a hidden Product
it.effect('does not tell a hidden Product from an absent one, whatever Variant the link carries', () =>
  Effect.gen(function* maskedLink() {
    const hiddenGate = recordedOwners({ gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' }) });
    const hiddenFacts = recordedOwners({ gate: open, product: Effect.succeed({ outcome: 'NOT_DISCLOSED' }) });
    const answers = [
      yield* run(hiddenGate),
      yield* run(hiddenGate, exact(20)),
      yield* run(hiddenFacts),
      yield* run(hiddenFacts, exact(99)),
    ];
    for (const answer of answers) {
      expect(answer).toEqual(answers[0]);
      expect(answer.outcome).toBe('MASKED');
    }
  }),
);

// T15: the same outage answers a hidden and an absent Product alike
it.effect('answers an outage of the gate the same for a hidden and an absent Product', () =>
  Effect.gen(function* outage() {
    const down = recordedOwners({ gate: Effect.fail(new OwnerUnavailableError({ reason: 'down' })) });
    const first = yield* run(down);
    const second = yield* run(down, exact(20), productTarget(77));
    expect(first).toEqual({ diagnostic: { reason: 'OWNER_UNAVAILABLE' }, outcome: 'UNAVAILABLE' });
    expect(second).toEqual(first);
    expect(down.calls.product).toHaveLength(0);
  }),
);

// A2-F14, S07, S05: a Product page is no purchase selection and promises no offer
it.effect('answers a disclosed Product with its facts and no selection, price, availability or purchase', () =>
  Effect.gen(function* safe() {
    const owners = visible([20, 21]);
    const resolution = yield* run(owners);
    expect(resolution.outcome).toBe('SAFE');
    if (resolution.outcome !== 'SAFE' || resolution.family !== 'PRODUCT') {
      throw new Error('expected a safe Product');
    }
    expect(resolution.target).toEqual(product);
    expect(resolution.name).toBe('Aku vrtačka');
    expect(resolution.product.variants.map(({ variantId }) => variantId)).toEqual([uuid(20), uuid(21)]);
    expect(Object.keys(resolution).toSorted()).toEqual(['family', 'name', 'outcome', 'product', 'target']);
    expect(owners.calls.product).toHaveLength(1);
    expect(owners.calls.product[0]?.productRef).toEqual(productRef(10));
  }),
);

// A2-F04, S16: a Product without active Variants is a valid page
it.effect('keeps a Product page valid when D24 lists no Variant and invents none', () =>
  Effect.gen(function* noVariants() {
    const owners = visible([]);
    const plain = yield* run(owners);
    expect(plain.outcome).toBe('SAFE');
    if (plain.outcome === 'SAFE' && plain.family === 'PRODUCT') {
      expect(plain.product.variants).toEqual([]);
    }
    const link = yield* run(owners, exact(20));
    expect(link).toEqual({
      diagnostic: { reason: 'INVALID_SELECTION' },
      outcome: 'INVALID_SELECTION',
      target: product,
    });
  }),
);

// A2-F05, F17, S04, S05, H2, H3, PO-AC2: two exact Variant links, one Product
it.effect('keeps each exact Variant link exact and puts both on the one Product', () =>
  Effect.gen(function* twoLinks() {
    const owners = visible([20, 21]);
    const first = yield* run(owners, exact(20));
    const second = yield* run(owners, exact(21));
    for (const [resolution, variant] of [
      [first, 20],
      [second, 21],
    ] as const) {
      expect(resolution.outcome).toBe('SAFE');
      if (resolution.outcome !== 'SAFE' || resolution.family !== 'PRODUCT') {
        throw new Error('expected a safe Product');
      }
      expect(resolution.selection).toEqual({ kind: 'EXACT_VARIANT', variantRef: variantRef(variant) });
      expect(resolution.navigationHint).toBeUndefined();
      expect(routeTargetKey(resolution.target)).toBe(routeTargetKey(product));
    }
  }),
);

// A2-F17, S06, S15, PO-AC2: a Variant the Product does not list is never replaced
it.effect('refuses a Variant the Product does not list and chooses no other', () =>
  Effect.gen(function* foreign() {
    const owners = visible([20, 21]);
    for (const link of [exact(22), exact(20, '0198c000-0000-7000-8000-0000000000ff')]) {
      const resolution = yield* run(owners, link);
      expect(resolution).toEqual({
        diagnostic: { reason: 'INVALID_SELECTION' },
        outcome: 'INVALID_SELECTION',
        target: product,
      });
      expect(Object.keys(resolution)).not.toContain('selection');
    }
  }),
);

// A2-F17: the Variant is compared as an identity, not as a spelling
it.effect('finds a listed Variant whatever the case of its identifier', () =>
  Effect.gen(function* spelling() {
    const owners = visible([20]);
    const upper = {
      kind: 'DEEP_LINK',
      selection: { kind: 'EXACT_VARIANT', variantRef: { ...variantRef(20), resourceId: uuid(20).toUpperCase() } },
    } as const;
    expect((yield* run(owners, upper)).outcome).toBe('SAFE');
  }),
);

// PO-2, F17: a hint is optional, never changes the answer and may be explicitly not applied
it.effect('applies a Variant hint when the Product lists it and says so when it does not', () =>
  Effect.gen(function* hints() {
    const owners = visible([20]);
    const applied = yield* run(owners, { hint: { kind: 'VARIANT', variantRef: variantRef(20) }, kind: 'HINT' });
    const skipped = yield* run(owners, { hint: { kind: 'VARIANT', variantRef: variantRef(99) }, kind: 'HINT' });
    const packageOption = yield* run(owners, {
      hint: {
        kind: 'PACKAGE_OPTION',
        packageOptionRef: { ...variantRef(30), resourceType: 'commerce.catalog.package-option' },
        variantRef: variantRef(20),
      },
      kind: 'HINT',
    });
    for (const [resolution, hint] of [
      [applied, 'APPLIED'],
      [skipped, 'NOT_APPLIED'],
      [packageOption, 'NOT_APPLIED'],
    ] as const) {
      expect(resolution.outcome).toBe('SAFE');
      if (resolution.outcome === 'SAFE' && resolution.family === 'PRODUCT') {
        expect(resolution.navigationHint).toBe(hint);
        expect(resolution.selection).toBeUndefined();
        expect(resolution.target).toEqual(product);
      }
    }
  }),
);

// A2-F05: a refusal of the Product is the same whatever navigation was asked
it.effect('reports a hint on a Product that is not disclosed as no more than the Product being masked', () =>
  Effect.gen(function* maskedHint() {
    const owners = recordedOwners({ gate: Effect.succeed({ outcome: 'NOT_DISCLOSED' }) });
    expect(yield* run(owners, { hint: { kind: 'VARIANT', variantRef: variantRef(20) }, kind: 'HINT' })).toEqual(
      yield* run(owners),
    );
  }),
);

// A2-F01: what D24 answers has to be the Product that was asked for
it.effect('stops on an answer for another Product', () =>
  Effect.gen(function* wrongProduct() {
    const owners = recordedOwners({ gate: open, product: Effect.succeed(disclosed(detail(11, [20]))) });
    expect(yield* run(owners)).toEqual({
      diagnostic: { reason: 'OWNER_RESPONSE_MISMATCH' },
      outcome: 'UNAVAILABLE',
    });
  }),
);

// T9: a name that is not truthful in the language is no page in it
it.effect('answers no page for a Product without a name in the language', () =>
  Effect.gen(function* untranslated() {
    const { name: _name, ...bare } = detail(10, [20]);
    const owners = recordedOwners({
      gate: open,
      product: Effect.succeed(disclosed({ ...bare, notices: [storefrontNotice('PRODUCT_TRANSLATION_MISSING')] })),
    });
    expect(yield* run(owners)).toEqual({
      diagnostic: { reason: 'LANGUAGE_MISSING' },
      outcome: 'LANGUAGE_MISSING',
    });
  }),
);

// A2-F12, O10: what the owner says is kept apart, and an outage is never absence
it.effect('keeps each owner failure and refusal apart', () =>
  Effect.gen(function* taxonomy() {
    const cases = [
      [Effect.fail(new OwnerUnavailableError({ reason: 'x' })), 'UNAVAILABLE', 'OWNER_UNAVAILABLE'],
      [Effect.fail(new OwnerIndeterminateError({ reason: 'x' })), 'UNAVAILABLE', 'OWNER_INDETERMINATE'],
      [Effect.fail(new OwnerResponseMismatchError({ reason: 'x' })), 'UNAVAILABLE', 'OWNER_RESPONSE_MISMATCH'],
      [
        Effect.fail(new OwnerCapabilityMissingError({ capability: 'IDENTIFIED_BROWSE', reason: 'x' })),
        'CAPABILITY_BLOCKED',
        'OWNER_CAPABILITY_MISSING',
      ],
      [Effect.succeed({ outcome: 'FORBIDDEN' } as const), 'FORBIDDEN', 'FORBIDDEN'],
      [Effect.succeed({ outcome: 'SELECTION_REQUIRED' } as const), 'SELECTION_REQUIRED', 'SELECTION_REQUIRED'],
      [Effect.succeed({ outcome: 'LANGUAGE_MISSING' } as const), 'LANGUAGE_MISSING', 'LANGUAGE_MISSING'],
    ] as const;
    for (const [replyEffect, outcome, reason] of cases) {
      const owners = recordedOwners({ gate: open, product: replyEffect });
      // a signed-in visitor: a Guest is never answered FORBIDDEN
      const resolution = yield* resolveRouteTarget({
        context,
        customerSession: Redacted.make('session-token'),
        target: product,
      }).pipe(Effect.provideContext(yield* Layer.build(owners.layer)));
      expect(resolution.outcome).toBe(outcome);
      if (resolution.outcome !== 'SAFE') {
        expect('diagnostic' in resolution ? resolution.diagnostic.reason : undefined).toBe(reason);
      }
    }
    const limited = yield* run(
      recordedOwners({
        gate: open,
        product: Effect.fail(new OwnerRateLimitedError({ reason: 'x', retryAfterSeconds: 7 })),
      }),
    );
    expect(limited).toEqual({
      diagnostic: { reason: 'OWNER_RATE_LIMITED' },
      outcome: 'RATE_LIMITED',
      retryAfterSeconds: 7,
    });
  }),
);

it.effect('names the capability a blocked ask lacks and keeps the owner evidence, not its cause', () =>
  Effect.gen(function* evidence() {
    const owners = recordedOwners({
      gate: Effect.fail(
        new OwnerCapabilityMissingError({
          capability: 'IDENTIFIED_BROWSE',
          correlationId: 'corr-1',
          ownerCode: 'ROUTE_DENIED',
          reason: 'internal text',
        }),
      ),
    });
    const resolution = yield* run(owners);
    expect(resolution).toEqual({
      capability: 'IDENTIFIED_BROWSE',
      diagnostic: { correlationId: 'corr-1', ownerCode: 'ROUTE_DENIED', reason: 'OWNER_CAPABILITY_MISSING' },
      outcome: 'CAPABILITY_BLOCKED',
    });
    expect(JSON.stringify(resolution)).not.toContain('internal text');
  }),
);

// A2-F11: a refusal that is not one a Product owner can give is not passed on as a fact
it.effect('stops on a Content refusal given for a Product', () =>
  Effect.gen(function* oddRefusal() {
    const owners = recordedOwners({ gate: open, product: Effect.succeed({ outcome: 'SELECTED_WITHDRAWN' }) });
    expect(yield* run(owners)).toEqual({
      diagnostic: { reason: 'OWNER_RESPONSE_MISMATCH' },
      outcome: 'UNAVAILABLE',
    });
  }),
);

// A2-F13, S02: a rename changes what is shown, never what the address points at
it.effect('keeps the target and its key when the Product is renamed', () =>
  Effect.gen(function* renamed() {
    const before = yield* run(visible([20], { name: 'Aku vrtačka' }));
    const after = yield* run(visible([20], { name: 'Aku vrtačka PRO' }));
    expect(before.outcome === 'SAFE' && after.outcome === 'SAFE').toBe(true);
    if (before.outcome === 'SAFE' && after.outcome === 'SAFE') {
      expect(after.target).toEqual(before.target);
      expect(routeTargetKey(after.target)).toBe(routeTargetKey(before.target));
    }
  }),
);

// A2-F16 side: another Tenant's Product is no target of this application
it.effect('reads nothing for a Product of another Tenant', () =>
  Effect.gen(function* foreignTenant() {
    const owners = visible([20]);
    const resolution = yield* resolveRouteTarget({
      context,
      target: { kind: 'PRODUCT', productRef: productRef(10, '0198c000-0000-7000-8000-0000000000ff') },
    }).pipe(Effect.provideContext(yield* Layer.build(owners.layer)));
    expect(resolution).toEqual({ diagnostic: { reason: 'NOT_DISCLOSED' }, outcome: 'MASKED' });
    expect(owners.calls.gate).toHaveLength(0);
    expect(owners.calls.product).toHaveLength(0);
  }),
);

// A2-F06, F14: every ask is made for the request's own context and nothing else is asked
it.effect('asks every owner for the context of the request', () =>
  Effect.gen(function* asked() {
    const owners = visible([20]);
    yield* run(owners, exact(20));
    expect(owners.calls.gate[0]?.context).toEqual(context);
    expect(owners.calls.product[0]?.context).toEqual(context);
    expect(owners.calls.gate[0]?.target).toEqual(product);
  }),
);
