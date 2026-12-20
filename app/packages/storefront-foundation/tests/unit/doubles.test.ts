import { expect, it } from 'effect-rstest';

import { StorefrontLinks } from '@app/storefront-foundation/address';
import { storefrontLinksDouble } from '@app/storefront-foundation/testing';
import { AddressRevisionSchema, CanonicalPublicUrlSchema } from '@app/storefront-url-contracts';
import { Effect, Option } from 'effect';

const target = { kind: 'HOMEPAGE' } as const;

it.effect('answer no URL in a language that has none', () =>
  Effect.gen(function* linkDouble() {
    const links = yield* StorefrontLinks;
    expect(yield* links.canonicalUrl(target, 'cs')).toEqual(
      Option.some({ revision: AddressRevisionSchema.make(3), url: 'https://shop.example.test/cs' }),
    );
    expect(Option.isNone(yield* links.canonicalUrl(target, 'en'))).toBe(true);
    expect((yield* links.alternates(target)).candidates).toHaveLength(1);
  }).pipe(
    Effect.provide(
      storefrontLinksDouble({
        links: [
          {
            language: 'cs',
            revision: AddressRevisionSchema.make(3),
            target,
            url: CanonicalPublicUrlSchema.make('https://shop.example.test/cs'),
          },
        ],
      }),
    ),
  ),
);
