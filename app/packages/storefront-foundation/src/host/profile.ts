import { ContentScopeSchema } from '@app/content-contracts/scope';
import { UseKeySchema } from '@app/content-contracts/use';
import {
  StorefrontChannelSchema,
  StorefrontOriginSchema,
} from '@app/storefront-registry-contracts/current-storefront-application';
import {
  AddressProfileVersionSchema,
  NormalizedHostSchema,
  NormalizedPathSchema,
  PublicUrlSchema,
  StorefrontApplicationIdentitySchema,
  StorefrontCatalogLocaleSchema,
  StorefrontLanguageSchema,
  StorefrontMarketIdSchema,
  StorefrontSellingLegalEntityIdSchema,
  StorefrontUrlSegmentSchema,
} from '@app/storefront-url-contracts';
import { Schema } from 'effect';

import { languageProblem } from '@app/storefront-registry-contracts/storefront-host';

const queryParameter = Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^[A-Za-z0-9_.-]+$/u));

const approvedHost = Schema.Struct({ host: NormalizedHostSchema, origin: StorefrontOriginSchema });

const language = Schema.Struct({
  catalogLocale: StorefrontCatalogLocaleSchema,
  language: StorefrontLanguageSchema,
  namespaces: Schema.Struct({
    content: StorefrontUrlSegmentSchema,
    product: StorefrontUrlSegmentSchema,
    productCategory: StorefrontUrlSegmentSchema,
  }),
  preferredHost: NormalizedHostSchema,
  /** The default route may keep its unprefixed paths when another language is enabled. */
  urlSegment: Schema.optionalKey(StorefrontUrlSegmentSchema),
});

/** What of a query a request may carry. Every parameter no class names is unsupported. */
const queryClasses = Schema.Struct({
  measurementParameters: Schema.Array(queryParameter),
  measurementPrefixes: Schema.Array(queryParameter),
  variantParameter: queryParameter,
});

/** A Content use and the exact scope it is read in; no scope is derived from a host, a Market or another use. */
const contentUse = Schema.Struct({ scope: ContentScopeSchema, useKey: UseKeySchema });

const profileFields = Schema.Struct({
  application: StorefrontApplicationIdentitySchema,
  approvedHosts: Schema.NonEmptyArray(approvedHost),
  bindingSnapshot: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
  contentUses: Schema.Struct({ homepage: Schema.Array(contentUse), product: Schema.Array(contentUse) }),
  d24: Schema.Struct({
    apiBaseUrl: PublicUrlSchema,
    channel: StorefrontChannelSchema,
    marketId: Schema.optionalKey(StorefrontMarketIdSchema),
    sellingLegalEntityId: Schema.optionalKey(StorefrontSellingLegalEntityIdSchema),
    tokenUrl: PublicUrlSchema,
  }),
  defaultLanguage: Schema.optionalKey(StorefrontLanguageSchema),
  indexable: Schema.optionalKey(Schema.Boolean),
  /** Which request header the admitted host is read from; a forwarded host only behind a proxy that overwrites it. */
  ingress: Schema.Struct({ hostSource: Schema.Literals(['HOST', 'TRUSTED_FORWARDED_HOST']) }),
  languages: Schema.NonEmptyArray(language),
  profileVersion: AddressProfileVersionSchema,
  queryClasses,
  reservedPaths: Schema.Array(NormalizedPathSchema),
  xDefaultLanguage: Schema.optionalKey(StorefrontLanguageSchema),
});

// The transport and rendering configuration is local. Host ownership and languages come from D24.
export const StorefrontConnectionSchema = Schema.Struct({
  application: profileFields.fields.application,
  contentUses: profileFields.fields.contentUses,
  d24: profileFields.fields.d24,
  ingress: profileFields.fields.ingress,
  queryClasses: Schema.Struct({
    measurementParameters: queryClasses.fields.measurementParameters,
    measurementPrefixes: queryClasses.fields.measurementPrefixes,
  }),
  reservedPaths: profileFields.fields.reservedPaths,
});

type ProfileFields = typeof profileFields.Type;

const isUnique = (values: readonly unknown[]): boolean => new Set(values).size === values.length;

const hostProblem = ({ approvedHosts, languages }: ProfileFields): string | undefined => {
  const hosts = new Set(approvedHosts.map(({ host }) => host));
  if (hosts.size !== approvedHosts.length) {
    return 'Approved hosts must be unique';
  }
  if (approvedHosts.some(({ host, origin }) => new URL(origin).hostname !== host)) {
    return 'An approved origin must be on its own host';
  }
  return languages.every(({ preferredHost }) => hosts.has(preferredHost))
    ? undefined
    : 'A preferred host must be an approved host';
};

const queryProblem = ({ queryClasses: classes }: ProfileFields): string | undefined => {
  const { measurementParameters, measurementPrefixes, variantParameter } = classes;
  return measurementParameters.includes(variantParameter) ||
    measurementPrefixes.some((prefix) => variantParameter.startsWith(prefix))
    ? 'The Variant parameter cannot also be a measurement parameter'
    : undefined;
};

/** The paths a language and its namespaces already take: its prefix, and each namespace under it. */
const claimedPaths = ({ languages }: ProfileFields): ReadonlySet<string> =>
  new Set(
    languages.flatMap(({ namespaces, urlSegment }) => {
      const prefix = urlSegment === undefined ? '' : `/${urlSegment}`;
      return [
        ...(urlSegment === undefined ? [] : [prefix]),
        ...Object.values(namespaces).map((name) => `${prefix}/${name}`),
      ];
    }),
  );

const reservedProblem = (profile: ProfileFields): string | undefined => {
  const { reservedPaths } = profile;
  if (!isUnique(reservedPaths)) {
    return 'Reserved paths must be unique';
  }
  if (reservedPaths.some((path) => path === '/')) {
    return 'The root cannot be reserved';
  }
  const claimed = claimedPaths(profile);
  return reservedPaths.some((path) => claimed.has(path))
    ? 'A reserved path cannot be a language prefix or a path namespace'
    : undefined;
};

const d24Problem = ({ d24 }: ProfileFields): string | undefined =>
  new URL(d24.apiBaseUrl).search === '' ? undefined : 'The API base URL carries no query';

const contentUseProblem = ({ application, contentUses, d24 }: ProfileFields): string | undefined =>
  [...contentUses.homepage, ...contentUses.product].every(
    ({ scope }) =>
      scope.kind === 'TENANT' ||
      (scope.channel === d24.channel &&
        (scope.kind === 'CHANNEL' || scope.storefrontAppId === application.storefrontAppId)),
  )
    ? undefined
    : 'A Content use must be of this application and its Channel';

const marketProblem = ({ d24 }: ProfileFields): string | undefined =>
  (d24.marketId === undefined) === (d24.sellingLegalEntityId === undefined)
    ? undefined
    : 'A Market is configured with its Selling Legal Entity or not at all';

/** Everything one deployment states about itself. It holds no secret and nothing in it has a default. */
export const StorefrontDeploymentProfileSchema = profileFields.check(
  Schema.makeFilter(
    (profile) =>
      hostProblem(profile) ??
      languageProblem(profile) ??
      reservedProblem(profile) ??
      d24Problem(profile) ??
      queryProblem(profile) ??
      contentUseProblem(profile) ??
      marketProblem(profile),
  ),
);
export type StorefrontDeploymentProfile = typeof StorefrontDeploymentProfileSchema.Type;
