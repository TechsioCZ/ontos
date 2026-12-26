import {
  StorefrontProductFactsQuestionSchema,
  StorefrontProductGroupsSchema,
} from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { client, decodeJson, json, makeWire, STOREFRONT_ORIGIN } from './storefront-wire-edge.ts';
import type { Sent } from './storefront-wire-edge.ts';

const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;
const locale = 'cs-CZ';
const marketId = id(901);
const categoryId = id(902);
const branches = [
  { categoryId, name: 'Nářadí' },
  { categoryId: id(903), name: 'Hidden' },
];
const selection = (n: number) => ({ productId: id(n), variantId: id(1000 + n) });
const member = (n: number) => ({ ...selection(n), imageAssetIds: [id(2000 + n)], memberId: `item-${n}` });
const group = (key: number, numbers: readonly number[]) => ({
  categoryIds: [categoryId],
  groupId: `product-${key}`,
  members: numbers.map(member),
  name: `Group ${key}`,
  revision: 1,
  slug: `group-${key}`,
});
const ref = (resourceId: string) => ({ resourceId, tenantId: client.tenantId });
const localized = { kind: 'PRESENT', locale, name: 'Název' };
const item = (n: number) => ({
  catalogReady: true,
  categories: [],
  lifecycle: 'ACTIVE',
  localized,
  media: [
    {
      assignment: {
        resourceRef: { ...ref(id(2000 + n)), moduleId: 'core.media', resourceType: 'core.media.asset' },
        target: { ...ref(id(n)), resourceType: 'commerce.catalog.product' },
      },
    },
  ],
  productRef: ref(id(n)),
  variants: [{ lifecycle: 'ACTIVE', localized, variantRef: ref(id(1000 + n)) }],
});
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(StorefrontProductGroupsSchema));
const ask = (selector: Schema.Json, cursor?: string): Sent => ({
  body: cursor === undefined ? { locale, marketId, selector } : { cursor, locale, marketId, selector },
  channel: 'B2C',
  headers: { origin: STOREFRONT_ORIGIN },
  method: 'POST',
  path: '/catalog-reads/product-groups',
});
const slug = { operation: 'SLUG', slug: 'group-1' };
const byId = { groupId: 'product-1', operation: 'ID' };
const products = Schema.decodeUnknownSync(
  Schema.Struct({ productIds: StorefrontProductFactsQuestionSchema.fields.productIds }),
);
const harness = (
  source: () => { groups: ReturnType<typeof group>[]; nextGroupId?: string },
  hidden: readonly number[] = [],
) =>
  makeWire(makeCommerceStorefrontApiApiRuntime, ({ body, pathname }) => {
    if (pathname.endsWith('/reads/listing-groups')) {
      return json(200, { branches, ...source() });
    }
    if (pathname.endsWith('/reads/storefront-product-listing')) {
      return json(200, {
        channel: 'B2C',
        disclosableProductIds: products(body).productIds.filter((value) => !hidden.map(id).includes(value)),
        marketId,
        outcome: 'EVALUATED',
      });
    }
    const page = () => {
      const items = products(body).productIds.map((value) => item(Number(value.slice(-12))));
      return json(200, { branches: [], count: items.length, items });
    };
    return pathname.endsWith('/reads/product-page') ? page() : undefined;
  });

describe('Public Product groups', () => {
  it.live('RD-02 category page projects only granted paths of visible groups, active pairs and assigned images', () =>
    Effect.gen(function* categoryPage() {
      const first = group(1, [1, 2, 3]);
      first.members.push({ ...member(4), variantId: id(1999) });
      const [assigned] = first.members;
      if (assigned !== undefined) {
        assigned.imageAssetIds.push(id(2002));
      }
      let source = { groups: [first, group(2, [8])], nextGroupId: 'product-2' };
      const wire = yield* harness(() => source, [2, 8]);
      const selector = { categoryId, limit: 2, operation: 'PAGE' };
      const answer = decode((yield* wire.send(ask(selector))).text);
      expect(answer.groups).toEqual([group(1, [1, 3])]);
      expect(answer.categories).toEqual([branches[0]]);
      expect(wire.calls).toHaveLength(3);
      expect(wire.calls[0]?.body).toEqual({ ...selector, locale });
      expect(answer.nextCursor).toBeDefined();
      source = { groups: [group(3, [5])], nextGroupId: 'product-3' };
      const next = decode((yield* wire.send(ask(selector, answer.nextCursor))).text);
      expect(next.groups).toEqual(source.groups);
      expect(wire.calls[3]?.body).toEqual({ ...selector, afterGroupId: 'product-2', locale });
    }),
  );
  it.live('RD-02 resumes a split category group without losing its successor or repeating preceding cards', () =>
    Effect.gen(function* split() {
      const numbers = Array.from({ length: 25 }, (_, index) => index + 2);
      const large = group(2, numbers);
      let groups = [group(1, [1]), large, group(3, [27])];
      const wire = yield* harness(() => ({ groups }));
      const selector = { categoryId, limit: 3, operation: 'PAGE' };
      const first = decode((yield* wire.send(ask(selector))).text);
      expect(first.groups).toEqual([group(1, [1]), group(2, numbers.slice(0, 23))]);
      groups = [large, group(3, [27])];
      const second = decode((yield* wire.send(ask(selector, first.nextCursor))).text);
      expect(wire.calls[3]?.body).toEqual({ ...selector, afterGroupId: 'product-1', locale });
      expect(second.groups).toEqual([group(2, [25, 26]), group(3, [27])]);
      expect(second.nextCursor).toBeUndefined();
      expect((yield* wire.send(ask({ ...selector, categoryId: id(903) }, first.nextCursor))).status).toBe(400);
    }),
  );
  it.live('RD-02 ranked matches return only the named selections, once per group in first visible rank order', () =>
    Effect.gen(function* ranked() {
      const wire = yield* harness(() => ({ groups: [group(1, [1, 2, 3]), group(2, [4, 5]), group(3, [6, 7])] }), [6]);
      const selector = { operation: 'MEMBERS', selections: [6, 5, 3, 1].map(selection) };
      const answer = decode((yield* wire.send(ask(selector))).text);
      expect(answer.groups).toEqual([group(2, [5]), group(1, [3, 1])]);
      expect(answer.nextCursor).toBeUndefined();
      expect(wire.calls[1]?.body).toEqual({ marketId, productIds: [1, 3, 5, 6].map(id) });
    }),
  );
  it.live('RD-08 detail resumes only the pinned group and anchor; changed or vanished groups restart', () =>
    Effect.gen(function* revision() {
      const large = group(
        1,
        Array.from({ length: 386 }, (_, index) => index + 1),
      );
      let groups = [large];
      const wire = yield* harness(() => ({ groups }));
      const first = decode((yield* wire.send(ask(slug))).text);
      expect(first.groups[0]?.members).toHaveLength(24);
      expect(first.nextCursor).toBeDefined();
      expect(wire.calls[0]?.body).toEqual({ locale, operation: 'SLUGS', slugs: [slug.slug] });
      expect((yield* wire.send(ask(byId, first.nextCursor))).status).toBe(400);
      expect((yield* wire.send(ask(slug, `x${first.nextCursor}`))).status).toBe(400);
      const second = decode((yield* wire.send(ask(slug, first.nextCursor))).text);
      expect(second.groups[0]?.members[0]).toEqual(member(25));
      groups = [{ ...large, revision: 2 }];
      expect(decodeJson((yield* wire.send(ask(slug, first.nextCursor))).text)).toMatchObject({
        code: 'SEARCH_RESTART_REQUIRED',
      });
      groups = [{ ...large, members: large.members.slice(1) }];
      expect(decodeJson((yield* wire.send(ask(slug, first.nextCursor))).text)).toMatchObject({
        code: 'SEARCH_RESTART_REQUIRED',
      });
      groups = [];
      expect(decodeJson((yield* wire.send(ask(slug, first.nextCursor))).text)).toMatchObject({
        code: 'SEARCH_RESTART_REQUIRED',
      });
    }),
  );
  it.live('RD-08 no visible group is indistinguishable from absence, including a withheld first slice', () =>
    Effect.gen(function* hidden() {
      const numbers = Array.from({ length: 25 }, (_, index) => index + 1);
      let groups = [group(1, numbers)];
      const wire = yield* harness(() => ({ groups }), numbers.slice(0, 24));
      const first = decode((yield* wire.send(ask(byId))).text);
      expect(first.groups).toEqual([]);
      expect(first.categories).toEqual([]);
      expect(first.nextCursor).toBeDefined();
      const second = decode((yield* wire.send(ask(byId, first.nextCursor))).text);
      expect(second.groups).toEqual([group(1, [25])]);
      expect(second.nextCursor).toBeUndefined();
      groups = [{ ...group(1, numbers), revision: 2 }];
      expect(decodeJson((yield* wire.send(ask(byId, first.nextCursor))).text)).toMatchObject({
        code: 'SEARCH_RESTART_REQUIRED',
      });
      groups = [];
      const absent = decode((yield* wire.send(ask(byId))).text);
      expect(absent.groups).toEqual([]);
      expect(absent.nextCursor?.length).toBe(first.nextCursor?.length);
    }),
  );
  it.live('ID-03 refuses B2B, anonymous credentials, overlong batches and undeclared selectors before Catalog', () =>
    Effect.gen(function* admission() {
      const wire = yield* harness(() => ({ groups: [] }));
      expect((yield* wire.send({ ...ask(slug), channel: 'B2B' })).status).toBe(403);
      expect((yield* wire.send({ ...ask(slug), headers: { authorization: null } })).status).toBe(401);
      expect((yield* wire.send(ask({ ...slug, includeDrafts: true }))).status).toBe(400);
      expect(
        (yield* wire.send(
          ask({ operation: 'MEMBERS', selections: Array.from({ length: 25 }, (_, index) => selection(index)) }),
        )).status,
      ).toBe(400);
      expect(wire.calls).toEqual([]);
    }),
  );
});
