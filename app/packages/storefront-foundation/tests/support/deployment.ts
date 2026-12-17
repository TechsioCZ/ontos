import { StorefrontDeploymentProfileSchema } from '@app/storefront-foundation/host';
import type { StorefrontPageResponse } from '@app/commerce-storefront-api-contracts/host-bindings';
import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import {
  StorefrontMarketIdSchema,
  StorefrontSellingLegalEntityIdSchema,
  StorefrontTenantIdSchema,
} from '@app/storefront-url-contracts';
import { Layer, Redacted, Schema } from 'effect';

export const tenantA = Schema.decodeSync(StorefrontTenantIdSchema)('0198c000-0000-7000-8000-000000000001');
export const sellerOne = Schema.decodeSync(StorefrontSellingLegalEntityIdSchema)(
  '0198c000-0000-7000-8000-0000000000a1',
);
export const sellerTwo = Schema.decodeSync(StorefrontSellingLegalEntityIdSchema)(
  '0198c000-0000-7000-8000-0000000000a2',
);
export const marketOne = Schema.decodeSync(StorefrontMarketIdSchema)('0198c000-0000-7000-8000-0000000000b1');
export const shopHost = 'shop.example.test';
export const secretText = 'test-only-secret-value';
export const clientIdText = 'reference-client-id';

const language = (code: string, locale: string, segment: string, host: string) => ({
  catalogLocale: locale,
  language: code,
  namespaces: { content: `${segment}-content`, product: `${segment}-product`, productCategory: `${segment}-category` },
  preferredHost: host,
  urlSegment: segment,
});

export const profileInput = (
  overrides: Partial<typeof StorefrontDeploymentProfileSchema.Encoded> = {},
): typeof StorefrontDeploymentProfileSchema.Encoded => ({
  application: {
    storefrontAppId: 'reference-shop',
    storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
    tenantId: tenantA,
  },
  approvedHosts: [
    { host: shopHost, origin: `https://${shopHost}` },
    { host: 'www.shop.example.test', origin: 'https://www.shop.example.test' },
  ],
  contentUses: { homepage: [{ scope: { kind: 'TENANT' }, useKey: 'homepage' }], product: [] },
  d24: {
    apiBaseUrl: 'https://api.example.test/commerce-storefront-api-api',
    channel: 'B2C',
    tokenUrl: 'https://api.example.test/shell-super-app-api/auth/oauth2/token',
  },
  ingress: { hostSource: 'HOST' },
  languages: [language('cs-CZ', 'cs-CZ', 'cs', shopHost), language('en-GB', 'en-GB', 'en', shopHost)],
  profileVersion: 1,
  queryClasses: { measurementParameters: ['gclid'], measurementPrefixes: ['utm_'], variantParameter: 'variant' },
  reservedPaths: ['/health'],
  ...overrides,
});

export const decodeProfile = (
  input: typeof StorefrontDeploymentProfileSchema.Encoded = profileInput(),
): StorefrontDeploymentProfile => Schema.decodeUnknownSync(StorefrontDeploymentProfileSchema)(input);

export const deploymentLayer = (
  profile: StorefrontDeploymentProfile = decodeProfile(),
  response?: StorefrontPageResponse,
) => {
  const local = {
    credentials: { clientId: Redacted.make(clientIdText), clientSecret: Redacted.make(secretText) },
    profile,
  };
  return Layer.succeed(
    StorefrontDeployment,
    response === undefined ? local : { ...local, requestHost: shopHost, response },
  );
};
