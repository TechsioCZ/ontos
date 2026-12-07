import { describe, expect, it } from 'effect-rstest';
import { Schema } from 'effect';

import {
  CounterpartyInvitationChannelApi,
  StorefrontCounterpartyInvitationClaimRequestSchema,
  StorefrontCounterpartyInvitationCreateRequestSchema,
  StorefrontCounterpartyInvitationCreateResponseSchema,
  StorefrontCounterpartyInvitationSchema,
} from '../../src/counterparty-invitation.ts';
import { StorefrontProductContentSchema } from '../../src/product-content.ts';
import { readStorefrontEndpoints } from '../../src/annotations.ts';
import { StorefrontApi } from '../../src/storefront-api.ts';

const id = '3f2c1b4a-0d5e-4f6a-8b7c-9d0e1f2a3b4c';
const invitation = {
  expiresAt: '2026-12-31T00:00:00.000Z',
  invitationId: id,
  permissions: ['counterparty.profile.read'],
  revision: 1,
  scope: 'COUNTERPARTY',
  state: 'PENDING',
} as const;

describe('owner contract drafts (D22 invitations, D23 content)', () => {
  it('states an invitation without proof, recipient or reason, and delivery only once a transport answered', () => {
    expect(Schema.is(StorefrontCounterpartyInvitationSchema)(invitation)).toBe(true);
    expect(
      Schema.is(StorefrontCounterpartyInvitationSchema)({
        ...invitation,
        delivery: { method: 'VERIFIED_CONTACT_POINT', state: 'UNCONFIRMED' },
      }),
    ).toBe(true);
    expect(Object.keys(StorefrontCounterpartyInvitationSchema.fields)).not.toContain('claimProof');
    expect(Object.keys(StorefrontCounterpartyInvitationSchema.fields)).not.toContain('deliveryReference');
    expect(Schema.is(StorefrontCounterpartyInvitationCreateResponseSchema)({ invitation, outcome: 'CREATED' })).toBe(
      true,
    );
  });

  it('takes no inviter, claimant or counterparty from the body', () => {
    const create = Object.keys(StorefrontCounterpartyInvitationCreateRequestSchema.fields);
    const claim = Object.keys(StorefrontCounterpartyInvitationClaimRequestSchema.fields);
    for (const forbidden of ['invitedBy', 'claimant', 'counterpartyId', 'principalId']) {
      expect(create).not.toContain(forbidden);
      expect(claim).not.toContain(forbidden);
    }
    expect(claim.toSorted()).toStrictEqual(['claimProof', 'expectedRevision']);
  });

  it('declares four change operations and stays out of the Storefront API definition', () => {
    const paths = Object.values(CounterpartyInvitationChannelApi.groups['counterparty-invitation'].endpoints).map(
      ({ method, path }) => `${method} ${path}`,
    );
    expect(paths).toHaveLength(4);
    expect(
      paths.every((path) => path.startsWith('POST /storefront/v1/counterparties/:counterpartyId/invitations')),
    ).toBe(true);
    expect(readStorefrontEndpoints(StorefrontApi).endpoints.some(({ path }) => path.includes('/invitations'))).toBe(
      false,
    );
  });

  it('states published content with a media reference that is no download right', () => {
    const content = {
      blocks: [
        { kind: 'TEXT', text: 'Popis' },
        { kind: 'MEDIA', media: { entitlement: 'ENTITLED', kind: 'DOCUMENT', mediaId: id } },
      ],
      language: 'cs-CZ',
      publishedAt: '2026-12-01T00:00:00.000Z',
      revisionId: id,
      title: 'Produkt',
    };
    expect(Schema.is(StorefrontProductContentSchema)(content)).toBe(true);
    expect(
      Schema.is(StorefrontProductContentSchema)({
        ...content,
        blocks: [{ kind: 'MEDIA', media: { kind: 'IMAGE', mediaId: id } }],
      }),
    ).toBe(false);
  });
});
