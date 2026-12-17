import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { OpenApi } from 'effect/http-api';

import { readStorefrontEndpoints } from '../../src/annotations.ts';
import { StorefrontContentReadQuerySchema } from '../../src/contents.ts';
import {
  StorefrontCounterpartyInvitationCreateRequestSchema,
  StorefrontCounterpartyInvitationQuerySchema,
  StorefrontCounterpartyInvitationReadResponseSchema,
  StorefrontCounterpartyInvitationSchema,
  StorefrontInvitationDeliverySchema,
  StorefrontInvitationDeliveryStateSchema,
} from '../../src/counterparty-invitation.ts';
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
import {
  HomepageQuerySchema,
  HomepageResponseSchema,
  LocalizedArticleQuerySchema,
  LocalizedArticleResponseSchema,
  LocalizedProductQuerySchema,
  LocalizedProductResponseSchema,
} from '../../src/host-bindings.ts';
import { StorefrontApi } from '../../src/storefront-api.ts';

const id = '3f2c1b4a-0d5e-4f6a-8b7c-9d0e1f2a3b4c';
const published = readStorefrontEndpoints(StorefrontApi).endpoints;
const routeOf = (operationId: string) => published.find((endpoint) => endpoint.operationId === operationId);

describe('Addressable storefront resources', () => {
  it('distinguishes business operations before resolving a route', () => {
    expect(routeOf('products.localized')?.path).toBe('/storefront/v1/product-details');
    expect(routeOf('contents.localized')?.path).toBe('/storefront/v1/articles');
    expect(routeOf('contents.homepage')?.path).toBe('/storefront/v1/homepage');
    expect(
      published.some(({ path }) =>
        [
          '/storefront/v1/pages',
          '/storefront/v1/addresses',
          '/storefront/v1/host-bindings',
          '/storefront/v1/guest-sessions',
        ].includes(path),
      ),
    ).toBe(false);
    const input = { host: 'shop.example.org', language: 'cs', resource: `product:${id}` };
    expect(Schema.is(LocalizedProductQuerySchema)(input)).toBe(true);
    expect(Schema.is(LocalizedArticleQuerySchema)(input)).toBe(false);
    expect(Schema.is(HomepageQuerySchema)(input)).toBe(false);
    expect(Schema.is(LocalizedProductQuerySchema)({ ...input, resource: 'homepage' })).toBe(false);
    expect(Schema.is(LocalizedArticleQuerySchema)({ ...input, resource: `content:${id}/about-us/TENANT` })).toBe(true);
  });

  it('requires the representation for each detail and excludes binding discovery from all three responses', () => {
    const envelope = {
      context: { channel: 'B2C', choices: [], status: 'SELECTION_REQUIRED' },
      hostRevision: 1,
      indexable: true,
    };
    const route = {
      _tag: 'FOUND',
      alternates: { entries: [], revision: 1, status: 'COMPLETE' },
      canonicalUrl: 'https://shop.example.org/cs',
      disposition: 'CANONICAL',
      host: 'shop.example.org',
      language: 'cs',
      path: '/cs',
      revision: 1,
    };
    const home = { ...envelope, page: { ...route, target: { kind: 'HOMEPAGE' } } };
    expect(Schema.is(HomepageResponseSchema)(home)).toBe(true);
    expect(Schema.is(LocalizedArticleResponseSchema)(home)).toBe(false);
    expect(Schema.is(LocalizedProductResponseSchema)(home)).toBe(false);
    expect(
      Schema.is(LocalizedProductResponseSchema)({
        ...envelope,
        page: { ...route, target: { kind: 'PRODUCT', productId: id } },
      }),
    ).toBe(false);
    expect(
      Schema.is(LocalizedArticleResponseSchema)({
        ...envelope,
        page: { ...route, target: { contentId: id, contentScope: 'TENANT', kind: 'CONTENT', useKey: 'about-us' } },
      }),
    ).toBe(false);
    for (const response of [HomepageResponseSchema, LocalizedArticleResponseSchema, LocalizedProductResponseSchema]) {
      const unknown = { ...envelope, page: { _tag: 'UNKNOWN' } };
      const decode = Schema.decodeUnknownOption(response, { onExcessProperty: 'error' });
      expect(Option.isSome(decode(unknown))).toBe(true);
      expect(Option.isSome(decode({ ...unknown, binding: { hosts: [] } }))).toBe(false);
    }
  });
});

describe('Content, invitation and payment term preference routes', () => {
  it('publishes the Content reads to anonymous visitors and the changes to their customers', () => {
    expect(
      published
        .filter(({ group }) =>
          [
            'contents',
            'counterparty-invitation',
            'counterparty-invitation-detail',
            'retail-payment-term-preference',
          ].includes(group),
        )
        .map(({ annotations, method, path }) => `${method} ${path} ${annotations.audience.actors.join(',')}`),
    ).toStrictEqual([
      'GET /storefront/v1/content-changes guest',
      'GET /storefront/v1/homepage guest',
      'GET /storefront/v1/contents guest',
      'GET /storefront/v1/articles guest',
      'GET /storefront/v1/products/:productId/contents/:useKey guest',
      'GET /storefront/v1/contents/:useKey guest',
      'GET /storefront/v1/products/:productId/variants/:variantId/contents/:useKey guest',
      'GET /storefront/v1/counterparties/:counterpartyId/invitations/:invitationId b2b',
      'POST /storefront/v1/counterparties/:counterpartyId/invitations b2b',
      'POST /storefront/v1/counterparties/:counterpartyId/invitations/:invitationId/deliveries b2b',
      'DELETE /storefront/v1/counterparties/:counterpartyId/invitations/:invitationId b2b',
      'DELETE /storefront/v1/retail-profiles/:profileId/payment-term-preference retail',
      'PUT /storefront/v1/retail-profiles/:profileId/payment-term-preference retail',
    ]);
    expect(readStorefrontEndpoints(StorefrontApi).gaps).toStrictEqual([]);
  });

  it('publishes one acceptance of an invitation, outside the Counterparty', () => {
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
    expect(routeOf('retail-payment-term-preference.clear')?.method).toBe('DELETE');
    expect(Schema.is(StorefrontCounterpartyInvitationQuerySchema)({ scope: 'STOREFRONT' })).toBe(true);
    expect(Schema.is(StorefrontCounterpartyInvitationQuerySchema)({})).toBe(false);
  });

  it('creates and resends an invitation over Customer Context, which asks Party Registry for the customer', () => {
    for (const [operationId, action] of [
      ['counterparty-invitation.create', 'create-counterparty-access-invitation'],
      ['counterparty-invitation.deliver', 'resend-counterparty-access-invitation'],
    ] as const) {
      const route = routeOf(operationId);
      expect(route?.method).toBe('POST');
      expect(route?.annotations.ownerOperations).toStrictEqual([
        'commerce.storefront-registry.api.current-storefront-application',
        `commerce.customer-context.${action}`,
        // the answer states the delivery from the owner's record as it is once the Action answered
        'commerce.customer-context.api.counterparty-access-invitation-read',
      ]);
      expect(route?.annotations.permission).toContain('party.registry.api.contact-point-counterparty-link');
      // The owner Action answers a repeat itself; no change record is asked first.
      expect(route?.annotations.ownerOperations).not.toContain('commerce.customer-context.api.customer-change-commit');
      expect(route?.annotations.purpose).toContain('INVITATION_DELIVERY_UNCONFIRMED');
    }
    expect(routeOf('counterparty-invitation.deliver')?.annotations.errorCodes).toContain('ACTION_REVISION_REQUIRED');
    expect(routeOf('counterparty-invitation.create')?.annotations.errorCodes).not.toContain('ACTION_REVISION_REQUIRED');
    const contactPoint = { contactPointId: id, revision: 2 };
    const body = { contactPoint, expiresAt: '2026-12-15T10:00:00.000Z', permissions: ['counterparty.profile.read'] };
    expect(Schema.is(StorefrontCounterpartyInvitationCreateRequestSchema)({ ...body, scope: 'COUNTERPARTY' })).toBe(
      true,
    );
    for (const refused of [
      { ...body, permissions: [], scope: 'COUNTERPARTY' },
      { ...body, permissions: ['counterparty.purchase.submit'], scope: 'COUNTERPARTY' },
      { ...body, contactPoint: { contactPointId: id, revision: 0 }, scope: 'COUNTERPARTY' },
      { ...body, expiresAt: 'tomorrow', scope: 'COUNTERPARTY' },
      { ...body, expiresAt: '2026-02-30T10:00:00.000Z', scope: 'COUNTERPARTY' },
      { ...body, expiresAt: '2026-12-15T10:00:00Z', scope: 'COUNTERPARTY' },
      body,
    ]) {
      expect(Schema.is(StorefrontCounterpartyInvitationCreateRequestSchema)(refused)).toBe(false);
    }
    // Each change names the Customer Context capability that runs it.
    for (const [operationId, capability] of [
      ['counterparty-invitation.create', 'create'],
      ['counterparty-invitation.deliver', 'resend'],
      ['counterparty-invitation.revoke', 'revoke'],
    ] as const) {
      expect(routeOf(operationId)?.annotations.permission).toMatch(
        new RegExp(`^commerce\\.customer-context\\.counterparty-access-invitation\\.${capability};`, 'u'),
      );
    }
    const answered = Object.keys(StorefrontCounterpartyInvitationSchema.fields);
    for (const forbidden of ['claimProof', 'deliveryReference', 'invitedBy', 'reason', 'claimant']) {
      expect(answered).not.toContain(forbidden);
    }
  });

  it('reads one invitation with the delivery the owner recorded, never a final delivery or a secret', () => {
    const read = routeOf('counterparty-invitation-detail.read');
    expect(read?.method).toBe('GET');
    expect(read?.annotations.ownerOperations).toStrictEqual([
      'commerce.storefront-registry.api.current-storefront-application',
      'commerce.customer-context.api.counterparty-access-invitation-read',
    ]);
    expect(read?.annotations.permission).toContain('counterparty.access.read');
    expect(read?.annotations.errorCodes).toContain('CUSTOMER_DATA_NOT_FOUND');
    expect(read?.annotations.purpose).toContain('PROVIDER_ACCEPTED');
    // A provider acceptance is not a delivery: no state states one, and the record's own states are all there is.
    expect(StorefrontInvitationDeliveryStateSchema.literals).toStrictEqual([
      'NOT_OBSERVED',
      'NOT_SUBMITTED',
      'PENDING',
      'PROVIDER_ACCEPTED',
      'NOT_SENT',
      'FAILED',
      'UNCERTAIN',
      'UNKNOWN',
    ]);
    expect(Schema.is(StorefrontInvitationDeliverySchema)({ state: 'DELIVERED' })).toBe(false);
    expect(
      Schema.is(StorefrontInvitationDeliverySchema)({ observedAt: '2026-12-09T08:02:00.000Z', state: 'FAILED' }),
    ).toBe(true);
    expect(Schema.is(StorefrontInvitationDeliverySchema)({ observedAt: '2026-12-09T08:02:00Z', state: 'FAILED' })).toBe(
      false,
    );
    expect(Object.keys(StorefrontInvitationDeliverySchema.fields)).toStrictEqual(['observedAt', 'state']);
    expect(Object.keys(StorefrontCounterpartyInvitationReadResponseSchema.fields)).toStrictEqual([
      'delivery',
      'invitation',
      'notices',
    ]);
    // every answer that says an invitation was made also says what is known of its delivery
    for (const operationId of ['counterparty-invitation.create', 'counterparty-invitation.deliver'] as const) {
      expect(routeOf(operationId)?.annotations.purpose).toContain('`delivery`');
    }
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
      'commerce.storefront-registry.api.storefront-application-hosts',
      'commerce.catalog.api.customer-product-page',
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

const headersOf = (response: OpenApi.OpenApiSpecResponse | undefined) =>
  Object.keys(response?.headers ?? {}).toSorted();

describe('Counterparty invitation answers', () => {
  const { paths } = OpenApi.fromApi(StorefrontApi);
  const invitations = paths['/storefront/v1/counterparties/{counterpartyId}/invitations'];
  const invitation = paths['/storefront/v1/counterparties/{counterpartyId}/invitations/{invitationId}'];
  const deliveries = paths['/storefront/v1/counterparties/{counterpartyId}/invitations/{invitationId}/deliveries'];

  it('answers a create 201, and 200 when a pending invitation to the contact already exists', () => {
    expect(Object.keys(invitations?.post?.responses ?? {})).toEqual(expect.arrayContaining(['200', '201']));
    expect(Object.keys(deliveries?.post?.responses ?? {})).toContain('201');
    expect(Object.keys(deliveries?.post?.responses ?? {})).not.toContain('200');
  });

  it('declares no Idempotent-Replayed: the owner Action answers a repeat itself', () => {
    for (const response of [
      invitations?.post?.responses['201'],
      invitations?.post?.responses['200'],
      deliveries?.post?.responses['201'],
      invitation?.delete?.responses['204'],
    ]) {
      expect(response).toBeDefined();
      expect(headersOf(response)).not.toContain('idempotent-replayed');
    }
  });
});

describe('Retail payment term preference answers', () => {
  const preference =
    OpenApi.fromApi(StorefrontApi).paths['/storefront/v1/retail-profiles/{profileId}/payment-term-preference'];

  it('declares Idempotent-Replayed on the set only: a clear answers a committed repeat from the read, as a 204', () => {
    expect(headersOf(preference?.put?.responses['200'])).toContain('idempotent-replayed');
    expect(preference?.delete?.responses['204']).toBeDefined();
    expect(headersOf(preference?.delete?.responses['204'])).not.toContain('idempotent-replayed');
  });
});
