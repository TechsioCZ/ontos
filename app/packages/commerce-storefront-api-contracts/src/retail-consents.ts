/**
 * The signed-in Retail customer's own Consent (#332, #1412): the marketing channels they gave or withdrew Consent on,
 * the channels the shop offers that they decided nothing on yet, every other own Consent they can withdraw, and giving
 * or withdrawing one of them. Privacy owns every answer; the customer names only their profile, a Consent the list
 * showed, the revision they saw and, to give, the Notice they were shown. No Privacy Subject, Party, scope reference or
 * evidence is published. A give or withdrawal is its own group (`retail-consent-change`), so a read entrypoint never
 * carries a change.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { composed, customerReadCodes, retail, retailGates } from './endpoint-facts.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontRevisionSchema } from './request-headers.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

export const CURRENT_APPLICATION = 'commerce.storefront-registry.api.current-storefront-application';
export const PRIVACY_OWN_CONSENTS = 'privacy.core.api.own-consents';

export const STOREFRONT_CONSENT_ID_MAX_LENGTH = 300;
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(STOREFRONT_CONSENT_ID_MAX_LENGTH));
const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);
/** Privacy's reference of one recorded decision. */
const decisionId = Schema.toEncoded(text.pipe(Schema.brand('ConsentDecisionId')));

/** The Consent a list item names: Privacy's opaque id, stable for that Consent; a selector Privacy checks, it grants nothing. */
export const StorefrontConsentIdSchema = Schema.toEncoded(text.pipe(Schema.brand('StorefrontConsentId')));
export const StorefrontConsentChannelSchema = Schema.Literals(['EMAIL', 'SMS', 'PHONE', 'PUSH']);
/**
 * `NOT_GIVEN` also stands for a Consent the customer refused earlier, with no decision id or time. `UNRESOLVED`: Privacy
 * holds decisions that contradict each other; the customer may withdraw it (one they cannot withdraw is not listed).
 */
export const StorefrontConsentStateSchema = Schema.Literals(['GIVEN', 'WITHDRAWN', 'NOT_GIVEN', 'UNRESOLVED']);

/** A language tag such as `cs-CZ`. */
export const StorefrontConsentLanguageSchema = Schema.String.check(
  Schema.isMaxLength(35),
  Schema.isPattern(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u),
);

/** The Notice to show before giving Consent; a give states its `noticeId`. */
export const StorefrontConsentNoticeSchema = Schema.Struct({
  language: StorefrontConsentLanguageSchema,
  noticeId: StorefrontSelectorSchema,
  wording: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100_000)),
});

/**
 * One own Consent of the customer. `revision` is what a change states in `If-Match` (`"<revision>"`): `0` while nothing
 * is decided. A marketing Consent names its `channel`, and `notice` is present where the customer can give it now. An
 * item without `channel` is any other own Consent (another purpose, or more than a channel): it is listed while `GIVEN`
 * or `UNRESOLVED`, has no `notice`, and the customer can only withdraw it.
 */
export const StorefrontConsentSchema = Schema.Struct({
  channel: Schema.optionalKey(StorefrontConsentChannelSchema),
  consentId: StorefrontConsentIdSchema,
  decisionId: Schema.optionalKey(decisionId),
  effectiveAt: Schema.optionalKey(instant),
  notice: Schema.optionalKey(StorefrontConsentNoticeSchema),
  purposeMeaning: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  revision: StorefrontRevisionSchema,
  state: StorefrontConsentStateSchema,
});
export type StorefrontConsent = typeof StorefrontConsentSchema.Type;

export const StorefrontRetailConsentsReadResponseSchema = Schema.Struct({
  consents: Schema.Array(StorefrontConsentSchema),
  profileId: StorefrontSelectorSchema,
});
export type StorefrontRetailConsentsReadResponse = typeof StorefrontRetailConsentsReadResponseSchema.Type;

export const StorefrontRetailConsentsParamsSchema = Schema.Struct({ profileId: StorefrontSelectorSchema });
/** The language of the Notices shown; without one, a Notice is shown only where the shop has it in one language. */
export const StorefrontRetailConsentsQuerySchema = Schema.Struct({
  language: Schema.optionalKey(StorefrontConsentLanguageSchema),
});
export type StorefrontRetailConsentsQuery = typeof StorefrontRetailConsentsQuerySchema.Type;
export const StorefrontRetailConsentParamsSchema = Schema.Struct({
  consentId: StorefrontConsentIdSchema,
  profileId: StorefrontSelectorSchema,
});
export type StorefrontRetailConsentParams = typeof StorefrontRetailConsentParamsSchema.Type;

/** What a change sets: give (`GIVEN`, with the Notice shown) or withdraw (`WITHDRAWN`, which needs no Notice). */
const StorefrontConsentChangeStateSchema = Schema.Literals(['GIVEN', 'WITHDRAWN']);

export const StorefrontRetailConsentChangeRequestSchema = Schema.Struct({
  noticeId: Schema.optionalKey(StorefrontSelectorSchema),
  state: StorefrontConsentChangeStateSchema,
});
export type StorefrontRetailConsentChangeRequest = typeof StorefrontRetailConsentChangeRequestSchema.Type;

/** The decision Privacy recorded; `ETag` is the Consent's new revision. */
export const StorefrontRetailConsentChangeResponseSchema = Schema.Struct({
  consentId: StorefrontConsentIdSchema,
  decisionId,
  effectiveAt: instant,
  state: StorefrontConsentChangeStateSchema,
});
export type StorefrontRetailConsentChangeResponse = typeof StorefrontRetailConsentChangeResponseSchema.Type;

const listCodes = customerReadCodes;

export const ownConsentPermission = (capability: string) =>
  `privacy.core.${capability}; Privacy then asks Customer Context, as the customer, for their own Active binding to the profile with Retail grant retail.consent.manage`;

const retailConsentsEndpoints = [
  HttpApiEndpoint.get('list', '/storefront/v1/retail-profiles/:profileId/consents', {
    error: storefrontProblemSchemas,
    params: StorefrontRetailConsentsParamsSchema,
    query: StorefrontRetailConsentsQuerySchema,
    success: StorefrontRetailConsentsReadResponseSchema,
  }),
] as const;

export const RetailConsentsChannelApi = HttpApi.make('RetailConsentsChannelApi').add(
  HttpApiGroup.make('retail-consents')
    .add(...retailConsentsEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(retailConsentsEndpoints, {
        list: {
          acceptance: {
            negative: [composed('refusals', 'ID-03', 'ID-04', 'RD-08')],
            positive: [composed('consent', 'ACT-02')],
          },
          audience: retail,
          errorCodes: listCodes,
          ownerIssues: retailGates,
          ownerOperations: [CURRENT_APPLICATION, PRIVACY_OWN_CONSENTS],
          permission: ownConsentPermission('own-consent.read'),
          purpose:
            'The Consent of the signed-in customer’s own profile: their marketing Consent per channel (`EMAIL`, `SMS`, `PHONE`, `PUSH`), the channels the shop offers that they decided nothing on yet (`NOT_GIVEN`, revision `0`), and, without a `channel`, every other own Consent they can withdraw (`GIVEN` or `UNRESOLVED`, withdraw only); each with an opaque `consentId`, the revision a change states and, where it can be given now, the Notice to show first.',
          waitingComponents: [],
        },
      }),
    ),
);
