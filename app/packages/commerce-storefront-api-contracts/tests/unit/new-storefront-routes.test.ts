import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { readStorefrontEndpoints } from '../../src/annotations.ts';
import { StorefrontContentReadQuerySchema } from '../../src/contents.ts';
import { StorefrontCounterpartyInvitationRevokeQuerySchema } from '../../src/counterparty-invitation.ts';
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
  it('publishes the Content reads to anonymous visitors and the two changes to their customers', () => {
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
    ]);
    expect(readStorefrontEndpoints(StorefrontApi).gaps).toStrictEqual([]);
  });

  it('names no create or resend of an invitation and no payment term set, and one acceptance outside the Counterparty', () => {
    expect(published.some(({ path }) => path.endsWith('/invitations'))).toBe(false);
    // The accepting customer has no Counterparty access yet, so the acceptance is not under `/counterparties/{id}`.
    expect(
      published
        .filter(({ path }) => path.endsWith('/acceptance'))
        .map(({ annotations, method, path }) => `${method} ${path} ${annotations.audience.actors.join(',')}`),
    ).toStrictEqual(['PUT /storefront/v1/invitations/:invitationId/acceptance b2b']);
    expect(routeOf('invitation-acceptance.accept')?.annotations.errorCodes).toEqual(
      expect.arrayContaining([
        'ACTION_IDEMPOTENCY_KEY_REQUIRED',
        'INVITATION_EMAIL_UNVERIFIED',
        'INVITATION_NOT_FOUND',
        'INVITATION_RECIPIENT_MISMATCH',
      ]),
    );
    expect(published.some(({ path }) => path.endsWith('/deliveries'))).toBe(false);
    expect(routeOf('retail-payment-term-preference.clear')?.method).toBe('DELETE');
    expect(Schema.is(StorefrontCounterpartyInvitationRevokeQuerySchema)({ scope: 'STOREFRONT' })).toBe(true);
    expect(Schema.is(StorefrontCounterpartyInvitationRevokeQuerySchema)({})).toBe(false);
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
