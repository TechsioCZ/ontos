import { executePersonPartyEvidenceWithAuthorization } from '@app/party-registry/apis/person-party-evidence/client';
import type { OperationalScope } from '@app/core-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { PersonPartyEvidenceResponseSchema } from '@app/party-registry/apis/person-party-evidence';
import type { PersonPartyEvidenceResponse } from '@app/party-registry/apis/person-party-evidence';
import { Context, Effect, Layer, Match, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { OwnConsentDenied } from '../../../shared/domain/own-consent-denied.ts';
import { OwnConsentUnavailable } from '../../../shared/domain/own-consent-unavailable.ts';
import { observeConsentBinding } from './commerce-customer-context-consent-binding.ts';
import type { ConsentBinding } from './commerce-customer-context-consent-binding.ts';

/*
 * What Privacy asks other owners before it serves a storefront customer's own Consent. Each observation is one fresh
 * delegated call for the requester: Customer Context for the binding, its Consent Permission and the Party of the
 * profile, and Party Registry for whether that Party is still a current person.
 */

export type OwnConsentAuthorityError = OwnConsentDenied | OwnConsentUnavailable;
export const OwnConsentAudienceSchema = Schema.Literals(['commerce-customer-context', 'party-registry']);
export type OwnConsentAudience = typeof OwnConsentAudienceSchema.Type;

export type OwnConsentCredentialAcquisition = (
  scope: OperationalScope,
  audience: OwnConsentAudience,
) => Effect.Effect<
  { readonly authorization: Redacted.Redacted; readonly baseUrl: string; readonly compositionRevision: string },
  OwnConsentAuthorityError
>;

export type CurrentPersonParty = Extract<PersonPartyEvidenceResponse, { readonly _tag: 'CURRENT_PERSON' }>;

export class OwnConsentAuthority extends Context.Service<
  OwnConsentAuthority,
  {
    /** The requester's own binding to the profile while it holds `retail.consent.manage`. */
    readonly observeBinding: (
      scope: OperationalScope,
      retailProfileId: string,
    ) => Effect.Effect<ConsentBinding, OwnConsentAuthorityError>;
    readonly observeParty: (
      scope: OperationalScope,
      partyRef: ConsentBinding['partyRef'],
    ) => Effect.Effect<CurrentPersonParty, OwnConsentAuthorityError>;
  }
>()('@app/privacy/integrations/commerce-customer-context/own-consent-authority.service/OwnConsentAuthority') {}

const withCause = <Failure extends object>(failure: Failure, cause: unknown): Failure =>
  cause === undefined ? failure : Object.defineProperty(failure, 'cause', { value: Redacted.make(cause) });

const denied = (cause?: unknown): OwnConsentAuthorityError =>
  withCause(
    new OwnConsentDenied({
      code: 'privacy_own_consent_denied',
      reason: 'The current owner does not allow this requester to manage that Consent',
    }),
    cause,
  );
const unavailable = (cause?: unknown): OwnConsentAuthorityError =>
  withCause(
    new OwnConsentUnavailable({
      code: 'privacy_own_consent_unavailable',
      reason: 'Current authority over the customer Consent cannot be verified',
    }),
    cause,
  );

/**
 * A fresh delegated credential for the requester. Shell's refusal of a fact, such as an ended session, is a denial;
 * anything unreadable or unconfigured is unavailability.
 */
export const delegatedOwnConsentCredentials =
  (crypto: SecureRandom.SecureRandom['Service']): OwnConsentCredentialAcquisition =>
  (scope, audience) =>
    acquireDelegatedGatewayContext(
      {
        audience,
        legalEntityScope: 'subject',
        requestCorrelation: scope.correlationId,
        subject: { _tag: 'Assertion', scope },
      },
      crypto,
    ).pipe(
      Effect.map((issued) => ({
        authorization: Redacted.make(issued.authorization),
        baseUrl: issued.apiBaseUrl,
        compositionRevision: issued.compositionRevision,
      })),
      Effect.mapError((failure) =>
        Match.value(failure).pipe(Match.tag('GatewayForbiddenProblem', denied), Match.orElse(unavailable)),
      ),
    );

const makeOwnConsentAuthority = (acquire: OwnConsentCredentialAcquisition) =>
  OwnConsentAuthority.of({
    observeBinding: (scope, retailProfileId) =>
      observeConsentBinding(
        {
          acquire: (requester) => acquire(requester, 'commerce-customer-context'),
          failures: { conflict: denied, denied, unavailable },
          scope,
        },
        undefined,
        retailProfileId,
      ),
    observeParty: Effect.fn('OwnConsentAuthority.observeParty')(function* observeParty(scope, partyRef) {
      const transport = yield* acquire(scope, 'party-registry');
      const evidence = yield* executePersonPartyEvidenceWithAuthorization(
        { partyRef },
        Redacted.value(transport.authorization),
        scope.correlationId,
        { baseUrl: transport.baseUrl, compositionRevision: transport.compositionRevision },
      ).pipe(
        Effect.mapError((failure) =>
          Match.value(failure).pipe(
            Match.tag('PersonPartyEvidenceForbiddenProblem', denied),
            Match.orElse(unavailable),
          ),
        ),
      );
      if (!Schema.is(PersonPartyEvidenceResponseSchema.members[1])(evidence)) {
        return yield* denied();
      }
      return evidence.partyRef.tenantId === scope.tenantId && evidence.partyRef.resourceId === partyRef.resourceId
        ? evidence
        : yield* unavailable();
    }),
  });

/** The authority over one credential source. */
export const OwnConsentAuthorityOver = (acquire: OwnConsentCredentialAcquisition) =>
  Layer.succeed(OwnConsentAuthority, makeOwnConsentAuthority(acquire));

export const OwnConsentAuthorityLive = Layer.unwrap(
  SecureRandom.SecureRandom.pipe(
    Effect.map((crypto) => OwnConsentAuthorityOver(delegatedOwnConsentCredentials(crypto))),
  ),
);
