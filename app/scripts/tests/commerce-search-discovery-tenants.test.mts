import { randomUUID } from 'node:crypto';
import { Effect, Redacted } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { isDiscoveryTenantsProof } from '../integration/support/commerce-search-discovery-tenants.mts';
import { exerciseRefusal } from './support/commerce-search-discovery-configuration.spec.mts';
import { groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import { exactSku, title } from './support/commerce-search-discovery-retail.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';
import { runTenants, tenants } from './support/commerce-search-discovery-tenants.spec.mts';

const unexpected = (): never => {
  throw new Error('Invalid tenant controls reached storefront');
};
const firstToken = 'offline-category-bearer';
const otherShop = 'other-shop';
const { catalog, limitProductIds } = groupFixture;
const { second } = tenants;
const projectionRevision = `${randomUUID()}:2:4:0`;
const fixture = Effect.gen(function* fixture() {
  const refusal = exerciseRefusal(undefined, projectionRevision);
  const { configurationProof, groupsProof, productsOnlyProof } = yield* refusal.run;
  return {
    catalog,
    configurationProof,
    englishProjectionRevision: `${randomUUID()}:2:4:0`,
    groupsProof,
    limitProductIds,
    productsOnlyProof,
    projectionRevision,
    tenants: { ...tenants, first: { ...tenants.first, tenantId: refusal.definitionRef.tenantId } },
  };
});
const reject = (input: Parameters<typeof runTenants>[0], at: number, change: (reply: Reply) => Reply) =>
  Effect.gen(function* refusal() {
    let calls = 0;
    const issue = yield* Effect.flip(
      runTenants(input, (index, reply) => {
        calls += 1;
        return index === at ? change(reply) : reply;
      }),
    );
    expect(calls).toBe(at + 1);
    return issue;
  });

describe('D24 tenant isolation across storefront activation', () => {
  it.effect('binds both scopes, lanes and original activation receipts to an opaque proof', () =>
    Effect.gen(function* binding() {
      const input = yield* fixture;
      const other = yield* fixture;
      const proof = yield* runTenants(input);
      expect(Reflect.ownKeys(proof)).toStrictEqual([]);
      expect(isDiscoveryTenantsProof(proof, input)).toBe(true);
      expect(isDiscoveryTenantsProof({ ...proof }, input)).toBe(false);
      const { first } = input.tenants;
      for (const patch of [
        { catalog: { ...catalog } },
        { limitProductIds: limitProductIds.toReversed() },
        { groupsProof: other.groupsProof },
        { configurationProof: other.configurationProof },
        { productsOnlyProof: other.productsOnlyProof },
        { projectionRevision: other.englishProjectionRevision },
        { englishProjectionRevision: other.englishProjectionRevision },
        { tenants: other.tenants },
        { tenants: { first: { ...first, deniedProductId: randomUUID() }, second } },
        { tenants: { first: { ...first, deniedVariantId: randomUUID() }, second } },
        ...['clientId', 'marketId', 'tenantId', 'legalEntityId', 'storefrontRegistrationId'].map((key) => ({
          tenants: { first, second: { ...second, [key]: randomUUID() } },
        })),
        ...[
          { productIds: second.productIds.toReversed() },
          { variantIds: second.variantIds.toReversed() },
          { projectionRevision: other.englishProjectionRevision },
          { englishProjectionRevision: other.englishProjectionRevision },
        ].map((change) => ({ tenants: { first, second: { ...second, ...change } } })),
      ]) {
        expect(isDiscoveryTenantsProof(proof, { ...input, ...patch })).toBe(false);
      }
      for (const patch of [
        { groupsProof: { ...input.groupsProof } },
        { configurationProof: other.configurationProof },
        { productsOnlyProof: other.productsOnlyProof },
        { configurationProof: { ...input.configurationProof } },
        { productsOnlyProof: { ...input.productsOnlyProof } },
        { tenants: { first: { ...first, tenantId: randomUUID() }, second } },
        {
          tenants: {
            first: { ...first, storefrontAppId: otherShop },
            second: { ...second, storefrontAppId: otherShop },
          },
        },
        {
          tenants: { first: { ...first, tenantId: second.tenantId }, second: { ...second, tenantId: first.tenantId } },
        },
      ]) {
        yield* Effect.flip(runTenants({ ...input, ...patch }));
      }
    }),
  );
  it.effect('refuses aliased scopes, credentials, products, variants and publication lanes before reading', () =>
    Effect.gen(function* identities() {
      const input = yield* fixture;
      const { first } = input.tenants;
      yield* Effect.flip(runTenants(input, unexpected, Redacted.make(firstToken)));
      for (const patch of [
        { deniedProductId: catalog.hidden },
        { deniedVariantId: catalog.permittedVariant },
        { deniedProductId: first.deniedVariantId },
        { deniedProductId: limitProductIds[0] },
      ]) {
        yield* Effect.flip(runTenants({ ...input, tenants: { first: { ...first, ...patch }, second } }, unexpected));
      }
      for (const patch of [
        { productIds: [first.deniedProductId, second.productIds[1]] },
        { variantIds: [first.deniedVariantId, second.variantIds[1]] },
        { tenantId: first.tenantId },
        { legalEntityId: first.legalEntityId },
        { marketId: first.marketId },
        { clientId: first.clientId },
        { storefrontRegistrationId: first.storefrontRegistrationId },
        { storefrontAppId: otherShop },
        { tenantId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
        { marketId: 'not-a-market' },
        { productIds: second.productIds.slice(1) },
        { variantIds: [...second.variantIds, randomUUID()] },
        { productIds: [catalog.permitted, second.productIds[1]] },
        { variantIds: [catalog.permittedVariant, second.variantIds[1]] },
        { productIds: [limitProductIds[0], second.productIds[1]] },
        { productIds: second.variantIds },
        { variantIds: [second.variantIds[0], second.variantIds[0]] },
        { projectionRevision },
        { englishProjectionRevision: input.englishProjectionRevision },
        { englishProjectionRevision: second.projectionRevision },
        { projectionRevision: `${input.englishProjectionRevision.split(':')[0]}:1:1:0` },
      ]) {
        yield* Effect.flip(runTenants({ ...input, tenants: { first, second: { ...second, ...patch } } }, unexpected));
      }
    }),
  );
  it.effect('rejects foreign SKU targets, activation leaks, invalid pages and uncorrelated restart responses', () =>
    Effect.gen(function* isolation() {
      const input = yield* fixture;
      const leak = {
        ...title,
        matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'SYNONYM' }],
        name: 'Stoneware set yellow amber mug',
        productId: second.productIds[0],
      };
      for (const [at, patch] of [
        [1, { items: [exactSku] }],
        [4, { items: [leak], total: 1 }],
        [7, { items: [leak], total: 1 }],
        [12, { total: 2 }],
        [13, { nextCursor: '' }],
        [14, { code: 'CONFLICT' }],
        [15, { correlationId: randomUUID() }],
        [16, { items: [] }],
        [17, { nextCursor: 'v1.fixture.0123456789abcdef.unneeded' }],
        [22, { items: [], total: 0 }],
        [23, { items: [leak], total: 1 }],
        [29, { items: [exactSku] }],
        [32, { detail: 'leaked' }],
        [35, { total: 6 }],
      ] as const) {
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, ...patch } }));
      }
      yield* reject(input, 33, (reply) => ({ ...reply, status: 200 }));
      let cursor: Reply['body'][string] = null;
      yield* Effect.flip(
        runTenants(input, (index, reply) => {
          if (index === 12) {
            cursor = reply.body['nextCursor'] ?? null;
          }
          return index === 30 ? { ...reply, body: { ...reply.body, nextCursor: cursor } } : reply;
        }),
      );
    }),
  );
  it.effect('rejects missing visible mugs, swapped tenant products and every denied hit', () =>
    Effect.gen(function* guestIsolation() {
      const input = yield* fixture;
      for (let at = 36; at < 48; at += 1) {
        const items =
          at < 40 ? [] : [{ ...title, productId: at % 4 < 2 ? catalog.hidden : input.tenants.first.deniedProductId }];
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, items, total: items.length } }));
      }
      for (const [offset, name] of [
        title.name,
        'Kameninová sada jantarová - hrnek',
        'Highland mug - visible',
        'Stoneware set yellow amber mug',
      ].entries()) {
        const productId = offset % 2 === 0 ? second.productIds[0] : catalog.permitted;
        yield* reject(input, 36 + offset, (reply) => ({
          ...reply,
          body: { ...reply.body, items: [{ ...title, name, productId }] },
        }));
      }
    }),
  );
  it.effect('rejects disabled groups, incorrect totals and truncated or reordered tenant B suggestions', () =>
    Effect.gen(function* groups() {
      const input = yield* fixture;
      const amber = { ...title, name: 'Kameninová sada jantarová - hrnek', productId: second.productIds[0] };
      const copper = { ...title, name: 'Kameninová sada měděná', productId: second.productIds[1] };
      for (const patch of [
        { categories: { state: 'disabled' } },
        { content: { state: 'disabled' } },
        { products: { items: [amber, copper], total: 1 } },
        { products: { items: [copper, amber], total: 2 } },
        { products: { items: [copper, copper], total: 2 } },
        { products: { items: [copper, title], total: 2 } },
      ] as const) {
        yield* reject(input, 48, (reply) => ({ ...reply, body: { ...reply.body, ...patch } }));
      }
      const categories = { group: 'CATEGORIES', items: [] };
      const content = { group: 'CONTENT', items: [] };
      const products = { group: 'PRODUCTS', items: [amber, copper] };
      for (const changedGroups of [
        [products],
        [products, content, categories],
        [products, categories, content, content],
        [{ ...products, items: [copper] }, categories, content],
        [{ ...products, items: [copper, amber] }, categories, content],
      ]) {
        yield* reject(input, 49, (reply) => ({ ...reply, body: { ...reply.body, groups: changedGroups } }));
      }
    }),
  );
  it.effect('requires two valid, distinct and stable Guest policy epochs from the owner', () =>
    Effect.gen(function* visibility() {
      const input = yield* fixture;
      const a = randomUUID();
      const b = randomUUID();
      const missing: [string, string] = [a, b];
      missing.pop();
      for (const boundary of [0, 1]) {
        for (const invalid of [
          Effect.fail(new Error('owner unavailable')),
          Effect.succeed(missing),
          Effect.succeed(['', b] as const),
          Effect.succeed([a, 'invalid'] as const),
          Effect.succeed([a, a] as const),
        ]) {
          let calls = 0;
          yield* Effect.flip(
            runTenants(
              input,
              (_index, reply) => {
                calls += 1;
                return reply;
              },
              undefined,
              (index) => (index === boundary ? invalid : Effect.succeed([a, b] as const)),
            ),
          );
          expect(calls).toBe(boundary === 0 ? 36 : 50);
        }
      }
      for (const after of [
        [randomUUID(), b],
        [a, randomUUID()],
        [b, a],
      ] as const) {
        yield* Effect.flip(
          runTenants(input, undefined, undefined, (index) => Effect.succeed(index === 0 ? ([a, b] as const) : after)),
        );
      }
    }),
  );
  it.effect('stops at unsafe headers and redacts both credentials and private data', () =>
    Effect.gen(function* privacy() {
      const input = yield* fixture;
      for (const [name, value] of [
        ['cache-control', 'public'],
        ['set-cookie', 'session=secret'],
        ['x-correlation-id', 'invalid'],
        ['x-debug', catalog.hiddenVariant],
        ['x-debug', second.tenantId],
        ['x-debug', 'offline-second-bearer'],
        ['x-debug', firstToken],
      ] as const) {
        yield* reject(input, 14, (reply) => {
          reply.headers.set(name, value);
          return reply;
        });
      }
      const secrets = [catalog.hidden, second.clientId, firstToken, 'offline-second-bearer'];
      const issue = yield* reject(input, 19, (reply) => ({ ...reply, body: { secrets }, status: 503 }));
      for (const secret of secrets) {
        expect(issue.message).not.toContain(secret);
      }
    }),
  );
});
