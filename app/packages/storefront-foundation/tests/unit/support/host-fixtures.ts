import { StorefrontDeploymentProfileSchema } from '@app/storefront-foundation/host';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { Schema } from 'effect';

const preferredCzechHost = 'obchod.example.test';

export const tenantId = '0198c000-0000-7000-8000-000000000001';
export const otherTenantId = '0198c000-0000-7000-8000-0000000000ff';
export const applicationUuid = '0198c000-0000-7000-8000-000000000003';
export const otherApplicationUuid = '0198c000-0000-7000-8000-000000000004';

export const identity = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: applicationUuid,
  tenantId,
} as const;

const namespaces = (content: string, product: string, productCategory: string) => ({
  content,
  product,
  productCategory,
});

const czech = {
  catalogLocale: 'cs-CZ',
  language: 'cs',
  namespaces: namespaces('clanky', 'produkt', 'kategorie'),
  preferredHost: preferredCzechHost,
  urlSegment: 'cs',
} as const;
const czechWithoutSegment = {
  catalogLocale: 'cs-CZ',
  language: 'cs',
  namespaces: namespaces('clanky', 'produkt', 'kategorie'),
  preferredHost: preferredCzechHost,
} as const;
const slovak = {
  catalogLocale: 'sk-SK',
  language: 'sk',
  namespaces: namespaces('clanky', 'produkt', 'kategoria'),
  preferredHost: 'obchod.example.sk',
  urlSegment: 'sk',
} as const;

const base = {
  application: identity,
  approvedHosts: [
    { host: preferredCzechHost, origin: `https://${preferredCzechHost}` },
    { host: 'obchod.example.sk', origin: 'https://obchod.example.sk' },
  ],
  contentUses: { homepage: [{ scope: { kind: 'TENANT' }, useKey: 'homepage' }], product: [] },
  d24: { apiBaseUrl: 'https://api.example.test/', channel: 'B2C', tokenUrl: 'https://api.example.test/token' },
  ingress: { hostSource: 'HOST' },
  languages: [czech, slovak],
  profileVersion: 1,
  queryClasses: { measurementParameters: ['gclid'], measurementPrefixes: ['utm_'], variantParameter: 'variant' },
  reservedPaths: ['/health'],
} as const;

type ProfileInput = typeof StorefrontDeploymentProfileSchema.Encoded;
const decode = Schema.decodeUnknownSync(StorefrontDeploymentProfileSchema);

/** Two hosts and two languages, each with its preferred host: cs on obchod.example.test, sk on obchod.example.sk. */
export const multilingualProfile = (overrides: Partial<ProfileInput> = {}): StorefrontDeploymentProfile =>
  decode({ ...base, ...overrides });

/** One language whose paths carry no prefix, which is the one approved single-language default route. */
export const singleLanguageProfile = (overrides: Partial<ProfileInput> = {}): StorefrontDeploymentProfile =>
  decode({
    ...base,
    approvedHosts: [base.approvedHosts[0]],
    languages: [czechWithoutSegment],
    ...overrides,
  });

/** One language that is still addressed by its own segment: no default route is approved. */
export const prefixedSingleLanguageProfile = (): StorefrontDeploymentProfile =>
  decode({ ...base, approvedHosts: [base.approvedHosts[0]], languages: [czech] });

/** The same two languages as `multilingualProfile`, configured in the opposite order. */
export const reorderedLanguagesProfile = (): StorefrontDeploymentProfile =>
  decode({ ...base, languages: [slovak, czech] });
