import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { readStorefrontEndpoints } from '../../src/annotations.ts';
import { StorefrontContentReadQuerySchema } from '../../src/contents.ts';
import { StorefrontCounterpartyInvitationRevokeQuerySchema } from '../../src/counterparty-invitation.ts';
import {
  StorefrontRetailPaymentTermPreferenceSetRequestSchema,
  StorefrontRetailPaymentTermPreferenceSetResponseSchema,
} from '../../src/retail-payment-term-preference.ts';
import {
  StorefrontContentChangeSchema,
  StorefrontContentEntrySchema,
  StorefrontContentPageSchema,
  StorefrontContentSchema,
} from '../../src/product-content.ts';
import { StorefrontApi } from '../../src/storefront-api.ts';

const id = '3f2c1b4a-0d5e-4f6a-8b7c-9d0e1f2a3b4c';
const published = readStorefrontEndpoints(StorefrontApi).endpoints;
const routeOf = (operationId: string) => published.find((endpoint) => endpoint.operationId === operationId);

describe('Content, invitation and payment term preference routes', () => {
  it('publishes the Content reads to anonymous visitors and the changes to their customers', () => {
    expect(
      published
        .filter(({ group }) =>
          ['contents', 'counterparty-invitation', 'retail-payment-term-preference'].includes(group),
        )
        .map(({ annotations, method, path }) => `${method} ${path} ${annotations.audience.actors.join(',')}`),
    ).toStrictEqual([
      'GET /storefront/v1/content-changes guest',
      'GET /storefront/v1/contents guest',
      'GET /storefront/v1/products/:productId/contents/:useKey guest',
      'GET /storefront/v1/contents/:useKey guest',
      'GET /storefront/v1/products/:productId/variants/:variantId/contents/:useKey guest',
      'DELETE /storefront/v1/counterparties/:counterpartyId/invitations/:invitationId b2b',
      'DELETE /storefront/v1/retail-profiles/:profileId/payment-term-preference retail',
      'PUT /storefront/v1/retail-profiles/:profileId/payment-term-preference retail',
    ]);
    expect(readStorefrontEndpoints(StorefrontApi).gaps).toStrictEqual([]);
  });

  it('names no create, resend or acceptance of an invitation', () => {
    expect(published.some(({ path }) => path.endsWith('/invitations') || path.endsWith('/acceptance'))).toBe(false);
    expect(published.some(({ path }) => path.endsWith('/deliveries'))).toBe(false);
    expect(routeOf('retail-payment-term-preference.clear')?.method).toBe('DELETE');
    expect(Schema.is(StorefrontCounterpartyInvitationRevokeQuerySchema)({ scope: 'STOREFRONT' })).toBe(true);
    expect(Schema.is(StorefrontCounterpartyInvitationRevokeQuerySchema)({})).toBe(false);
  });

  it('sets a payment term preference by the term alone and answers the preference it holds', () => {
    const set = routeOf('retail-payment-term-preference.set');
    expect(set?.method).toBe('PUT');
    expect(set?.annotations.ownerOperations).toStrictEqual([
      'commerce.storefront-registry.api.current-storefront-application',
      'commerce.customer-context.api.customer-payment-term-entitlement-read',
      'commerce.customer-context.change-retail-payment-term-preference',
    ]);
    expect(set?.annotations.errorCodes).toEqual(
      expect.arrayContaining(['ACTION_REVISION_REQUIRED', 'ACTION_REVISION_CONFLICT', 'ACTION_INVALID_INPUT']),
    );
    expect(Schema.is(StorefrontRetailPaymentTermPreferenceSetRequestSchema)({ paymentTermId: id })).toBe(true);
    // The revision travels in `If-Match`, and no owner reference or Tenant is stated by the storefront.
    expect(Object.keys(StorefrontRetailPaymentTermPreferenceSetRequestSchema.fields)).toStrictEqual(['paymentTermId']);
    expect(
      Schema.is(StorefrontRetailPaymentTermPreferenceSetResponseSchema)({
        outcome: 'SET',
        preference: { effectiveFrom: '2026-12-08T10:00:00.000Z', paymentTermId: id },
      }),
    ).toBe(true);
  });

  it('reads Content in exactly one stated language and Product visibility before a subject', () => {
    expect(Schema.is(StorefrontContentReadQuerySchema)({ language: 'cs-CZ' })).toBe(true);
    expect(Schema.is(StorefrontContentReadQuerySchema)({})).toBe(false);
    expect(routeOf('contents.product-read')?.annotations.ownerOperations).toStrictEqual([
      'commerce.storefront-registry.api.current-storefront-application',
      'commerce.assortment.api.storefront-product-visibility',
      'commerce.catalog.api.customer-product-detail',
      'commerce.content.api.published-content',
      'commerce.assortment.api.storefront-product-listing',
    ]);
    expect(routeOf('contents.changes')?.annotations.errorCodes).toContain('CONTENT_CHANGES_RESTART_REQUIRED');
    expect(routeOf('contents.read')?.annotations.errorCodes).toContain('CONTENT_UNAVAILABLE');
  });

  it('states Content without a Tenant, a Channel context or the owner’s selection internals', () => {
    const fields = Object.keys(StorefrontContentSchema.fields);
    for (const forbidden of ['tenantId', 'context', 'contextKey', 'publishedBy', 'selectionId']) {
      expect(fields).not.toContain(forbidden);
    }
    expect(
      Schema.is(StorefrontContentEntrySchema)({ language: 'cs-CZ', outcome: 'NO_SELECTION', useKey: 'about-us' }),
    ).toBe(true);
    expect(
      Schema.is(StorefrontContentPageSchema)({ changePosition: 4, complete: true, entries: [], nextCursor: 'a/b' }),
    ).toBe(false);
    expect(
      Schema.is(StorefrontContentChangeSchema)({
        changePosition: 5,
        contentId: id,
        kind: 'PUBLICATION_CHANGED',
        revisionId: id,
        variantId: id,
      }),
    ).toBe(true);
  });
});
