import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { NodeCrypto } from '@effect/platform-node';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { readCatalogTaxCategoryAnswer } from '../../src/api/catalog-tax-category.read.ts';

const uuid = (prefix: string) => `${prefix}-0000-4000-8000-000000000000`;

const apiKeyScope: OperationalScope = {
  authBindingId: uuid('e1000000'),
  authContextRef: 'catalog-tax-category-admission',
  authMethod: 'api_key',
  correlationId: 'catalog-tax-category-admission',
  principalId: uuid('e2000000'),
  tenantId: uuid('e3000000'),
};

const relayedBy = (appId: string) =>
  trustVerifiedGatewayPrincipalContext(apiKeyScope, 'a'.repeat(64), undefined, {
    appId,
    buildMarker: 'test-build',
    principalId: uuid('e4000000'),
  });

const admitted = (scope: OperationalScope) =>
  readCatalogTaxCategoryAnswer({ items: [{ productId: uuid('e5000000'), variantId: uuid('e6000000') }] }, scope, {
    read: () => Effect.succeed({ items: [{ outcome: 'NOT_STATED' as const }] }),
  }).pipe(Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: () => 'admitted' as const }));

const storefrontWorkload = { ...apiKeyScope, authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID };

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('admits a person and the storefront edge, and neither another caller nor a machine key of its own', () =>
    Effect.gen(function* admission() {
      expect(yield* admitted({ ...apiKeyScope, authMethod: 'session' })).toBe('admitted');
      expect(yield* admitted(relayedBy('commerce-storefront-api'))).toBe('admitted');
      for (const refused of [apiKeyScope, relayedBy('commerce-search')]) {
        expect(yield* admitted(refused)).toBe('ReadPermissionDenied');
      }
    }),
  );

  suite.effect('admits TAX only acting for the storefront workload: not another namespace or another module', () =>
    Effect.gen(function* taxAdmission() {
      const taxFor = (scope: OperationalScope) =>
        trustVerifiedGatewayPrincipalContext(scope, 'a'.repeat(64), undefined, {
          appId: 'tax',
          buildMarker: 'test-build',
          principalId: uuid('e4000000'),
        });
      expect(yield* admitted(taxFor(storefrontWorkload))).toBe('admitted');
      // A key outside the staff namespace is no storefront workload, whoever relays it.
      expect(yield* admitted(taxFor(apiKeyScope))).toBe('ReadPermissionDenied');
      expect(yield* admitted(taxFor({ ...storefrontWorkload, authenticationNamespaceId: 'other-namespace' }))).toBe(
        'ReadPermissionDenied',
      );
      // The staff-namespace key of another module is not TAX.
      expect(
        yield* admitted(
          trustVerifiedGatewayPrincipalContext(storefrontWorkload, 'a'.repeat(64), undefined, {
            appId: 'commerce-cart',
            buildMarker: 'test-build',
            principalId: uuid('e4000000'),
          }),
        ),
      ).toBe('ReadPermissionDenied');
    }),
  );
});
