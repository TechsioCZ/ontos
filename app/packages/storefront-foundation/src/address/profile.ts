import { languageProblem } from '@app/storefront-registry-contracts/storefront-host';
import {
  AddressProfileVersionSchema,
  NormalizedHostSchema,
  NormalizedPathSchema,
  StorefrontApplicationIdentitySchema,
  StorefrontCatalogLocaleSchema,
  StorefrontLanguageSchema,
  StorefrontUrlSegmentSchema,
} from '@app/storefront-url-contracts';
import type { NormalizedHost } from '@app/storefront-url-contracts';
import { Schema, Struct } from 'effect';

import { normalizeRequestPath } from './normalize.ts';
import { NORMALIZER_VERSION, NormalizerVersionSchema } from './normalizer-version.ts';

const queryParameter = Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^[A-Za-z0-9_.-]+$/u));

/** What a language is called on the web and in the owners' reads. The mapping is configured, never derived. */
export const AddressLanguageSchema = Schema.Struct({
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
export type AddressLanguage = typeof AddressLanguageSchema.Type;

/**
 * What of a query a request may carry. Every parameter no class names is unsupported: it is dropped, and never founds
 * a resource or a right.
 */
export const AddressQueryClassesSchema = Schema.Struct({
  measurementParameters: Schema.Array(queryParameter),
  measurementPrefixes: Schema.Array(queryParameter.check(Schema.isNonEmpty())),
  variantParameter: queryParameter,
});
export type AddressQueryClasses = typeof AddressQueryClassesSchema.Type;

const profileFields = Schema.Struct({
  application: StorefrontApplicationIdentitySchema,
  defaultLanguage: Schema.optionalKey(StorefrontLanguageSchema),
  /** The approved public hosts of the application. A host outside this list has no address here. */
  hosts: Schema.NonEmptyArray(NormalizedHostSchema),
  languages: Schema.NonEmptyArray(AddressLanguageSchema),
  /** The rules every host and path of this profile is spelled by; the addresses stored under it hold that spelling. */
  normalizerVersion: NormalizerVersionSchema,
  profileVersion: AddressProfileVersionSchema,
  queryClasses: AddressQueryClassesSchema,
  reservedPaths: Schema.Array(NormalizedPathSchema),
});

type ProfileFields = typeof profileFields.Type;

const isUnique = (values: readonly unknown[]): boolean => new Set(values).size === values.length;

const hostProblem = ({ hosts, languages }: ProfileFields): string | undefined => {
  if (!isUnique(hosts)) {
    return 'Approved hosts must be unique';
  }
  const approved = new Set(hosts);
  return languages.every(({ preferredHost }) => approved.has(preferredHost))
    ? undefined
    : 'A preferred host must be an approved host';
};

const queryProblem = ({ queryClasses: classes }: ProfileFields): string | undefined => {
  const { measurementParameters, measurementPrefixes, variantParameter } = classes;
  const name = variantParameter.toLowerCase();
  return measurementParameters.some((parameter) => parameter.toLowerCase() === name) ||
    measurementPrefixes.some((prefix) => name.startsWith(prefix.toLowerCase()))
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

const spelledAsNormalized = (path: string): boolean => {
  const normalized = normalizeRequestPath(path);
  return normalized.outcome === 'NORMALIZED' && normalized.path === path;
};

const reservedProblem = (profile: ProfileFields): string | undefined => {
  const { reservedPaths } = profile;
  if (!isUnique(reservedPaths)) {
    return 'Reserved paths must be unique';
  }
  if (reservedPaths.some((path) => path === '/')) {
    return 'The root cannot be reserved';
  }
  if (reservedPaths.some((path) => !spelledAsNormalized(path))) {
    return 'A reserved path must be spelled as the normalizer spells it, or no request can match it';
  }
  const claimed = claimedPaths(profile);
  return reservedPaths.some((path) => claimed.has(path))
    ? 'A reserved path cannot be a language prefix or a path namespace'
    : undefined;
};

/**
 * One versioned meaning of an application's public addresses: the hosts, the language of each path, the fixed typed
 * namespaces, the reserved paths and the query classes. The one profile of a version serves the acceptance of an
 * address, its reservation, its output and every redirect; nothing in it has a default.
 */
export const AddressProfileSchema = profileFields.check(
  Schema.makeFilter(
    (profile) => hostProblem(profile) ?? languageProblem(profile) ?? reservedProblem(profile) ?? queryProblem(profile),
  ),
);
export type AddressProfile = typeof AddressProfileSchema.Type;

/**
 * The part of a deployment profile this profile is read from. It is structural so the address code does not follow
 * every change of the deployment profile.
 */
export interface DeploymentAddressSource {
  readonly application: AddressProfile['application'];
  readonly approvedHosts: readonly { readonly host: NormalizedHost }[];
  readonly defaultLanguage?: AddressProfile['defaultLanguage'];
  readonly languages: AddressProfile['languages'];
  readonly profileVersion: AddressProfile['profileVersion'];
  readonly queryClasses: AddressQueryClasses;
  readonly reservedPaths: AddressProfile['reservedPaths'];
}

/** The address profile a deployment profile states; no credential or origin is carried over. */
export const addressProfileFromDeployment = (source: DeploymentAddressSource) =>
  Schema.decodeUnknownResult(AddressProfileSchema)({
    application: source.application,
    ...Struct.pick(source, ['defaultLanguage']),
    hosts: source.approvedHosts.map(({ host }) => host),
    languages: source.languages,
    normalizerVersion: NORMALIZER_VERSION,
    profileVersion: source.profileVersion,
    queryClasses: source.queryClasses,
    reservedPaths: source.reservedPaths,
  });
