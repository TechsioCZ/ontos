/**
 * The consumer views of the two Commerce Purchasing Context operations a channel consumer calls before a Cart exists:
 * `commerce.customer-context.api.storefront-purchasing-context` (asked as the storefront workload) and
 * `commerce.customer-context.api.customer-purchasing-context` (asked as the signed-in customer). A context is for
 * display only: it carries no Quotation, commitment, Permission or Guest history. The owner uses these schemas.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { ownerReadProblems } from './owner-problems.ts';

const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
// Branded identifiers, published as the plain strings the consumer view is read and written with.
const uuidText = Schema.String.check(Schema.isUUID());
const tenantId = Schema.toEncoded(uuidText.pipe(Schema.brand('TenantId')));
const legalEntityId = Schema.toEncoded(uuidText.pipe(Schema.brand('LegalEntityId')));
const marketId = Schema.toEncoded(uuidText.pipe(Schema.brand('MarketId')));
const profileId = Schema.toEncoded(uuidText.pipe(Schema.brand('ProfileId')));
const counterpartyId = Schema.toEncoded(uuidText.pipe(Schema.brand('CounterpartyId')));
const principalId = Schema.toEncoded(reference.pipe(Schema.brand('PrincipalId')));
const profileResourceId = Schema.toEncoded(reference.pipe(Schema.brand('ProfileResourceId')));
const counterpartyResourceId = Schema.toEncoded(reference.pipe(Schema.brand('CounterpartyResourceId')));
const channel = Schema.Literals(['B2C', 'B2B']);
const currencyCode = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u));
const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);

const profileRef = Schema.Struct({
  moduleId: Schema.Literal('commerce.customer-context'),
  resourceId: profileResourceId,
  resourceType: Schema.Literals([
    'commerce.customer-context.retail-customer-profile',
    'commerce.customer-context.counterparty-purchasing-profile',
  ]),
  tenantId,
});

const counterpartyRef = Schema.Struct({
  moduleId: Schema.Literal('party.registry'),
  resourceId: counterpartyResourceId,
  resourceType: Schema.Literal('party.registry.counterparty'),
  tenantId,
});

const guestSubject = Schema.Struct({
  guestEvidenceRef: reference,
  guestSessionRef: reference,
  kind: Schema.Literal('GUEST'),
});

const profileSubject = Schema.Struct({
  authorizationSubject: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('RETAIL') }),
    Schema.Struct({ counterpartyRef, kind: Schema.Literal('COUNTERPARTY') }),
  ]),
  kind: Schema.Literal('PROFILE'),
  profileRef,
});

const decisionBinding = Schema.Struct({ decisionRef: reference, decisionRevision: reference });

/** The Commerce Purchasing Context Pricing consumes, exactly as issued. A consumer never edits or completes it. */
export const IssuedPurchasingContextViewSchema = Schema.Struct({
  accessDecision: decisionBinding,
  actor: Schema.Union([
    Schema.Struct({ guestEvidenceRef: reference, guestSessionRef: reference, kind: Schema.Literal('GUEST') }),
    Schema.Struct({ kind: Schema.Literal('PRINCIPAL'), principalId }),
  ]),
  commercialSettingsDecision: decisionBinding,
  contextRef: reference,
  contextRevision: reference,
  currencyResolution: Schema.Struct({ currencyCode, resolutionRef: reference, resolutionRevision: reference }),
  subject: Schema.Union([guestSubject, profileSubject]),
});
export type IssuedPurchasingContextView = typeof IssuedPurchasingContextViewSchema.Type;

/** The exact commercial scope the context was issued for, and how long Customer Context verifies it. */
const issuedScope = {
  channelId: channel,
  currencyCode,
  marketId,
  operationTime: instant,
  sellingLegalEntityId: legalEntityId,
  validUntil: instant,
} as const;

export const StorefrontPurchasingContextViewRequestSchema = Schema.Struct({
  channel,
  /** Explicit Purchase Currency Choice. Absent: the one Current policy default. */
  currencyCode: Schema.optionalKey(currencyCode),
  /** Explicit Market selection. Absent: the sole eligible or the policy default Market. */
  marketId: Schema.optionalKey(marketId),
});
export type StorefrontPurchasingContextViewRequest = typeof StorefrontPurchasingContextViewRequestSchema.Type;

export const StorefrontPurchasingContextViewSchema = Schema.Union([
  Schema.Struct({
    ...issuedScope,
    /** The storefront reference a signed-in customer's context is issued from. */
    marketContextRef: reference,
    outcome: Schema.Literal('ISSUED'),
    /** The Guest context of anonymous B2C display. B2B has no anonymous purchasing context. */
    purchasingContext: Schema.optionalKey(IssuedPurchasingContextViewSchema),
  }),
  Schema.Struct({
    outcome: Schema.Literals(['MARKET_SELECTION_REQUIRED', 'MARKET_UNAVAILABLE_FOR_SELECTION', 'CURRENCY_UNAVAILABLE']),
  }),
]);
export type StorefrontPurchasingContextView = typeof StorefrontPurchasingContextViewSchema.Type;

export const CustomerPurchasingContextViewRequestSchema = Schema.Struct({
  marketContextRef: reference,
  subject: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('RETAIL'), profileId }),
    Schema.Struct({ counterpartyId, kind: Schema.Literal('COUNTERPARTY') }),
  ]),
});
export type CustomerPurchasingContextViewRequest = typeof CustomerPurchasingContextViewRequestSchema.Type;

export const CustomerPurchasingContextViewSchema = Schema.Union([
  Schema.Struct({
    ...issuedScope,
    outcome: Schema.Literal('ISSUED'),
    purchasingContext: IssuedPurchasingContextViewSchema,
  }),
  Schema.Struct({
    outcome: Schema.Literals([
      /** The storefront reference is not one this storefront and company may still use. */
      'MARKET_CONTEXT_NOT_CURRENT',
      /** The Principal holds no Current right to the selected profile, or the profile does not trade. */
      'PROFILE_NOT_AVAILABLE',
      'PROFILE_RECONCILIATION_REQUIRED',
    ]),
  }),
]);
export type CustomerPurchasingContextView = typeof CustomerPurchasingContextViewSchema.Type;

export const StorefrontPurchasingContextViewApi = HttpApi.make('StorefrontPurchasingContextViewApi').add(
  HttpApiGroup.make('storefrontPurchasingContext').add(
    HttpApiEndpoint.post('execute', '/reads/storefront-purchasing-context', {
      error: ownerReadProblems('StorefrontPurchasingContext'),
      payload: StorefrontPurchasingContextViewRequestSchema,
      success: StorefrontPurchasingContextViewSchema,
    }),
  ),
);

export const CustomerPurchasingContextViewApi = HttpApi.make('CustomerPurchasingContextViewApi').add(
  HttpApiGroup.make('customerPurchasingContext').add(
    HttpApiEndpoint.post('execute', '/reads/customer-purchasing-context', {
      error: ownerReadProblems('CustomerPurchasingContext'),
      payload: CustomerPurchasingContextViewRequestSchema,
      success: CustomerPurchasingContextViewSchema,
    }),
  ),
);
