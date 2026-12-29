import {
  PortalAccessSubjectsReadApi,
  PortalAccessSubjectsViewRequestSchema,
  PortalAccessSubjectsViewSchema,
} from '@app/commerce-customer-context-contracts/portal-access-subjects';
import {
  PortalEnrollmentApi,
  PortalEnrollmentAttemptViewSchema,
  PortalEnrollmentStartViewRequestSchema,
} from '@app/commerce-customer-context-contracts/portal-enrollment';
import {
  COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID,
  COMMERCE_PORTAL_COOKIE_PREFIX,
  PortalSessionApi,
  PortalSessionViewSchema,
} from '@app/commerce-customer-context-contracts/portal-session';
import {
  SavedAddressDefaultsViewRequestSchema,
  SavedAddressDetailViewRequestSchema,
  SavedAddressListViewRequestSchema,
  SavedAddressReadApi,
} from '@app/commerce-customer-context-contracts/retail-address-book';
import {
  AddSavedAddressViewRequestSchema,
  ClearAddressDefaultViewRequestSchema,
  RemoveSavedAddressViewRequestSchema,
  SavedAddressActionViewApi,
  SetAddressDefaultViewRequestSchema,
  UpdateSavedAddressViewRequestSchema,
} from '@app/commerce-customer-context-contracts/retail-address-changes';
import {
  RetailProfileReadApi,
  RetailProfileViewRequestSchema,
  RetailProfileViewSchema,
} from '@app/commerce-customer-context-contracts/retail-profile';
import { Array as EffectArray, Effect, Order, Predicate, Schema, SchemaAST, Struct } from 'effect';
import { expect, it } from 'effect-rstest';

import { AddSavedAddressPayloadSchema } from '../../shared/actions/add-saved-address.ts';
import { ClearDefaultBillingAddressPayloadSchema } from '../../shared/actions/clear-default-billing-address.ts';
import { ClearDefaultDeliveryDestinationPayloadSchema } from '../../shared/actions/clear-default-delivery-destination.ts';
import { RemoveSavedAddressPayloadSchema } from '../../shared/actions/remove-saved-address.ts';
import { SetDefaultBillingAddressPayloadSchema } from '../../shared/actions/set-default-billing-address.ts';
import { SetDefaultDeliveryDestinationPayloadSchema } from '../../shared/actions/set-default-delivery-destination.ts';
import { UpdateSavedAddressPayloadSchema } from '../../shared/actions/update-saved-address.ts';
import { CustomerProfileReadRequestSchema } from '../../shared/domain/customer-profile-read-request.ts';
import {
  PortalAccessSubjectsRequestSchema,
  PortalAccessSubjectsResponseSchema,
} from '../../shared/apis/portal-access-subjects.ts';
import { SavedAddressDefaultsRequestSchema } from '../../shared/apis/saved-address-defaults.ts';
import { SavedAddressDetailRequestSchema } from '../../shared/apis/saved-address-detail.ts';
import { SavedAddressListRequestSchema } from '../../shared/apis/saved-address-list.ts';
import { COMMERCE_PORTAL_AUTH_POLICY } from '../../api/portal-auth/provider/config.ts';
import { commerceCustomerContextApi } from '../../shared/api.ts';
import { CommercePortalAuthSessionApi } from '../../shared/portal-auth/session-api.ts';
import { CommercePortalAuthEnrollmentApi } from '../../shared/portal-auth/enrollment-api.ts';
import {
  CommercePortalAuthEnrollmentAttemptProjectionSchema,
  CommercePortalAuthEnrollmentStartInputSchema,
} from '../../api/portal-auth/enrollment/contracts.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';

/*
 * The Storefront API edge calls this owner through consumer views kept in `commerce-customer-context-contracts`. Each
 * view must name the owner's own path, send only what the owner accepts and declare every problem the owner can answer.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const profile = {
  kind: 'RETAIL',
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: '22222222-2222-4222-8222-222222222222',
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  },
};
const savedAddressRef = {
  moduleId: 'commerce.customer-context',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.customer-context.saved-address',
  tenantId,
};
const origin = {
  kind: 'COMMERCE_ONLY',
  postalAddress: { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' },
};
const reason = 'storefront-customer-request';
const profileRead = {
  authorizationSubject: {
    kind: 'RETAIL',
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: '44444444-4444-4444-8444-444444444444',
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
  },
  profileRef: { ...profile.profileRef, kind: 'RETAIL' },
};

/** A view request is exactly what the edge sends: the owner must accept it without any member of its own. */
const acceptedByOwner = <View, Owner>(
  view: Schema.ConstraintDecoder<View>,
  owner: Schema.ConstraintDecoder<Owner>,
  request: Schema.Json,
) =>
  Schema.decodeUnknownEffect(view)(request, { onExcessProperty: 'error' }).pipe(
    Effect.flatMap((sent) => Schema.decodeUnknownEffect(owner)(sent, { onExcessProperty: 'error' })),
  );

const viewGroups = {
  ...PortalAccessSubjectsReadApi.groups,
  ...RetailProfileReadApi.groups,
  ...SavedAddressReadApi.groups,
  ...SavedAddressActionViewApi.groups,
};
const groupNames = Struct.keys(viewGroups);

const literalOf = (schema: Schema.Top, member: string): string => {
  const found = SchemaAST.isObjects(schema.ast)
    ? schema.ast.propertySignatures.find(({ name }) => name === member)?.type
    : undefined;
  return found !== undefined && SchemaAST.isLiteral(found) ? String(found.literal) : '';
};

/** Each declared problem as its tag and status, which is what a consumer decides by. */
const problemsOf = (errors: ReadonlySet<Schema.Top>): readonly string[] =>
  EffectArray.sort(
    [...errors].map((schema) => `${literalOf(schema, '_tag')}:${literalOf(schema, 'status')}`),
    Order.String,
  );

it('publishes every view on the owner path and declares every problem the owner endpoint declares', () => {
  for (const name of groupNames) {
    const view = viewGroups[name].endpoints.execute;
    const owner = commerceCustomerContextApi.groups[name].endpoints.execute;
    expect([view.method, view.path], name).toStrictEqual([owner.method, owner.path]);
    expect(problemsOf(view.error), name).toStrictEqual(problemsOf(owner.error));
  }
});

it.effect('sends each owner only requests it accepts', () =>
  Effect.gen(function* ownerAcceptsViewRequests() {
    const change = { expectedRevision: 1, profile, reason, savedAddressRef };
    const select = { expectedDefaultsRevision: 0, profile, reason, savedAddressRef };
    const clear = { expectedDefaultsRevision: 1, profile, reason };
    yield* acceptedByOwner(PortalAccessSubjectsViewRequestSchema, PortalAccessSubjectsRequestSchema, {});
    yield* acceptedByOwner(RetailProfileViewRequestSchema, CustomerProfileReadRequestSchema, profileRead);
    yield* acceptedByOwner(SavedAddressListViewRequestSchema, SavedAddressListRequestSchema, { profile });
    yield* acceptedByOwner(SavedAddressDetailViewRequestSchema, SavedAddressDetailRequestSchema, {
      profile,
      savedAddressRef,
    });
    yield* acceptedByOwner(SavedAddressDefaultsViewRequestSchema, SavedAddressDefaultsRequestSchema, { profile });
    yield* acceptedByOwner(AddSavedAddressViewRequestSchema, AddSavedAddressPayloadSchema, {
      label: 'Doma',
      origin,
      profile,
      purposes: ['DELIVERY'],
      reason,
    });
    yield* acceptedByOwner(UpdateSavedAddressViewRequestSchema, UpdateSavedAddressPayloadSchema, { ...change, origin });
    yield* acceptedByOwner(RemoveSavedAddressViewRequestSchema, RemoveSavedAddressPayloadSchema, change);
    yield* acceptedByOwner(SetAddressDefaultViewRequestSchema, SetDefaultBillingAddressPayloadSchema, select);
    yield* acceptedByOwner(SetAddressDefaultViewRequestSchema, SetDefaultDeliveryDestinationPayloadSchema, select);
    yield* acceptedByOwner(ClearAddressDefaultViewRequestSchema, ClearDefaultBillingAddressPayloadSchema, clear);
    yield* acceptedByOwner(ClearAddressDefaultViewRequestSchema, ClearDefaultDeliveryDestinationPayloadSchema, clear);
  }),
);

it.effect('reads the portal session of the owner realm under the same names', () =>
  Effect.gen(function* portalSessionView() {
    expect(COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID).toBe(COMMERCE_AUTHENTICATION_NAMESPACE_ID);
    expect(COMMERCE_PORTAL_COOKIE_PREFIX).toBe(`${COMMERCE_PORTAL_AUTH_POLICY.cookie.namePrefix}.`);
    const view = PortalSessionApi.groups.portalAuthSession.endpoints.getSession;
    const owner = CommercePortalAuthSessionApi.groups.portalAuthSession.endpoints.getSession;
    expect([view.method, view.path]).toStrictEqual([owner.method, owner.path]);
    const session = yield* Schema.decodeUnknownEffect(PortalSessionViewSchema)({
      session: {
        authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
        createdAt: '2026-11-28T00:00:00.000Z',
        providerSubjectId: 'subject-1',
        sessionRef: `better-auth-session:${COMMERCE_AUTHENTICATION_NAMESPACE_ID}:session-1`,
        subjectType: 'user',
      },
      state: 'authenticated',
    });
    expect(session).toStrictEqual({
      session: {
        authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
        providerSubjectId: 'subject-1',
        sessionRef: `better-auth-session:${COMMERCE_AUTHENTICATION_NAMESPACE_ID}:session-1`,
        subjectType: 'user',
      },
      state: 'authenticated',
    });
  }),
);

it.effect('keeps owner references and diagnostics out of the profile view', () =>
  Effect.gen(function* profileViewDropsOwnerFacts() {
    const view = yield* Schema.decodeUnknownEffect(RetailProfileViewSchema)({
      _tag: 'BOUND_PROFILE_AVAILABLE',
      completeness: 'PARTIAL',
      profile: { revision: 2, state: 'ACTIVE', subject: { partyRef: 'party' } },
      provenance: [{ projection: 'PARTY_REGISTRY' }],
      unavailableSections: ['PARTY_IDENTITY'],
    });
    expect(Predicate.isTagged(view, 'BOUND_PROFILE_AVAILABLE')).toBe(true);
    expect(Struct.omit(view, ['_tag'])).toStrictEqual({
      completeness: 'PARTIAL',
      profile: { revision: 2, state: 'ACTIVE' },
      unavailableSections: ['PARTY_IDENTITY'],
    });
    expect(JSON.stringify(view)).not.toContain('party');
  }),
);

it.effect('reads every subject answer of the owner as the same answer', () =>
  Effect.gen(function* ownerSubjectAnswers() {
    for (const answer of [
      { _tag: 'SUBJECTS_AVAILABLE', retailProfiles: [{ profileRef: profile.profileRef, state: 'SUSPENDED' }] },
      { _tag: 'SUBJECTS_RECONCILIATION_REQUIRED' },
    ]) {
      const owned = yield* Schema.decodeUnknownEffect(PortalAccessSubjectsResponseSchema)(answer, {
        onExcessProperty: 'error',
      });
      expect(
        yield* Schema.decodeUnknownEffect(PortalAccessSubjectsViewSchema)(owned, { onExcessProperty: 'error' }),
      ).toStrictEqual(answer);
    }
  }),
);

it.effect(
  'starts a Retail or existing-account enrollment and reads it on the owner realm under the same paths and fields',
  () =>
    Effect.gen(function* portalEnrollmentView() {
      const views = PortalEnrollmentApi.groups.portalAuthEnrollment.endpoints;
      const owners = CommercePortalAuthEnrollmentApi.groups.portalAuthEnrollment.endpoints;
      for (const name of ['readEnrollment', 'startEnrollment'] as const) {
        expect([views[name].method, views[name].path]).toStrictEqual([owners[name].method, owners[name].path]);
      }
      // The edge sends the view's JSON; the owner decodes that same JSON, the password a secret on both sides.
      const viewJson = Schema.toCodecJson(PortalEnrollmentStartViewRequestSchema);
      const sent = yield* Schema.decodeUnknownEffect(viewJson)(
        {
          company: { dic: 'CZ12345678', ico: '12345678', name: 'AKROS Test s.r.o.' },
          displayName: 'Jana Nováková',
          email: 'jana@example.cz',
          journey: 'RETAIL_SELF_ENROLLMENT',
          password: 'correct horse battery staple',
          sellingLegalEntityId: '22222222-2222-4222-8222-222222222222',
        },
        { onExcessProperty: 'error' },
      );
      yield* Schema.decodeUnknownEffect(Schema.toCodecJson(CommercePortalAuthEnrollmentStartInputSchema))(
        yield* Schema.encodeEffect(viewJson)(sent),
        { onExcessProperty: 'error' },
      );
      // An existing account is stated by its address alone; the realm proves it from the portal session.
      const existing = {
        email: 'jana@example.cz',
        journey: 'EXISTING_ACCOUNT',
        sellingLegalEntityId: '22222222-2222-4222-8222-222222222222',
      };
      yield* Schema.decodeUnknownEffect(Schema.toCodecJson(CommercePortalAuthEnrollmentStartInputSchema))(
        yield* Schema.encodeEffect(viewJson)(yield* Schema.decodeUnknownEffect(viewJson)(existing)),
        { onExcessProperty: 'error' },
      );
      const projection = {
        journey: 'RETAIL_SELF_ENROLLMENT',
        portalEnrollmentAttemptId: '33333333-3333-4333-8333-333333333333',
        revision: 1,
        state: 'IN_PROGRESS',
      };
      yield* Schema.decodeUnknownEffect(CommercePortalAuthEnrollmentAttemptProjectionSchema)(projection);
      expect(yield* Schema.decodeUnknownEffect(PortalEnrollmentAttemptViewSchema)(projection)).toStrictEqual({
        portalEnrollmentAttemptId: projection.portalEnrollmentAttemptId,
        revision: 1,
        state: 'IN_PROGRESS',
      });
    }),
);
