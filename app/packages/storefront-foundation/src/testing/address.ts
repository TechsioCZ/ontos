import { AddressRevisionSchema, routeTargetEquivalence } from '@app/storefront-url-contracts';
import type {
  AddressRevision,
  CanonicalPublicUrl,
  StorefrontLanguage,
  StorefrontRouteTarget,
} from '@app/storefront-url-contracts';
import { Effect, Layer, Option } from 'effect';
import { StorefrontLinks } from '../address/links.ts';

export interface StorefrontLinksFixture {
  /** The language whose address is the `x-default` candidate of a target that has one in it. */
  readonly defaultLanguage?: StorefrontLanguage;
  readonly links: readonly {
    readonly language: StorefrontLanguage;
    /** The head revision the double answers the link at; 1 unless stated. */
    readonly revision?: AddressRevision;
    readonly target: StorefrontRouteTarget;
    readonly url: CanonicalPublicUrl;
  }[];
}

const firstRevision = AddressRevisionSchema.make(1);

/** Test double: exactly the URLs it was given. */
export const storefrontLinksDouble = ({
  defaultLanguage,
  links,
}: StorefrontLinksFixture): Layer.Layer<StorefrontLinks> => {
  const linksOf = (target: StorefrontRouteTarget) =>
    links.filter((entry) => routeTargetEquivalence(entry.target, target));
  return Layer.succeed(StorefrontLinks, {
    alternates: (target) => {
      const own = linksOf(target);
      const candidates = own.map(({ language, revision, url }) => ({
        candidateUrl: url,
        language,
        revision: revision ?? firstRevision,
      }));
      const xDefaultCandidate = own.find((entry) => entry.language === defaultLanguage)?.url;
      return Effect.succeed(xDefaultCandidate === undefined ? { candidates } : { candidates, xDefaultCandidate });
    },
    canonicalUrl: (target, language) =>
      Effect.succeed(
        Option.map(
          Option.fromUndefinedOr(linksOf(target).find((entry) => entry.language === language)),
          ({ revision, url }) => ({ revision: revision ?? firstRevision, url }),
        ),
      ),
  });
};
