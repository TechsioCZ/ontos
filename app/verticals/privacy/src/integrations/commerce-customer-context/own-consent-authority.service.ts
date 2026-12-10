import type { OperationalScope } from '@app/core-runtime';
import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Context, Effect, Layer, Match, Redacted } from 'effect';
import { SecureRandom, WebCrypto } from 'effect/crypto';
import { Hex } from 'effect/encoding';

import { OwnConsentRefused } from '../../../shared/domain/own-consent-refused.ts';
import { observeConsentBinding } from './commerce-customer-context-consent-binding.ts';
import type { ConsentBinding } from './commerce-customer-context-consent-binding.ts';

/*
 * What Privacy asks Customer Context before it serves or changes a signed-in storefront customer's own Consent (#332):
 * the customer's own Active binding to the profile while it holds `retail.consent.manage`, and the profile's Party.
 * Each observation is one fresh delegated call as the customer (ADR-0035, pair privacy → commerce-customer-context).
 */

export type OwnConsentCredentialAcquisition = (
  scope: OperationalScope,
) => Effect.Effect<
  { readonly authorization: Redacted.Redacted; readonly baseUrl: string; readonly compositionRevision: string },
  OwnConsentRefused
>;

export class OwnConsentAuthority extends Context.Service<
  OwnConsentAuthority,
  {
    /** A stable opaque digest: the scope reference of a Consent the customer has not decided yet. */
    readonly digest: (text: string) => Effect.Effect<string, OwnConsentRefused>;
    /** The requester's own binding to the profile while it holds `retail.consent.manage`, with the profile's Party. */
    readonly observeBinding: (
      scope: OperationalScope,
      retailProfileId: string,
    ) => Effect.Effect<ConsentBinding, OwnConsentRefused>;
  }
>()('@app/privacy/integrations/commerce-customer-context/own-consent-authority.service/OwnConsentAuthority') {}

/** One evidence reference naming the exact binding, at its exact revision, an own change was authorized under. */
export const ownBindingEvidenceRef = (binding: Pick<ConsentBinding, 'bindingRef' | 'bindingRevision'>): string =>
  `retail-portal-binding:${binding.bindingRef.resourceId}@${String(binding.bindingRevision)}`;

const withCause = (failure: OwnConsentRefused, cause: unknown): OwnConsentRefused =>
  cause === undefined ? failure : Object.defineProperty(failure, 'cause', { value: Redacted.make(cause) });

export const ownConsentDenied = (cause?: unknown): OwnConsentRefused =>
  withCause(
    new OwnConsentRefused({
      code: 'privacy_own_consent_denied',
      reason: 'The current owner does not allow this requester to manage that Consent',
    }),
    cause,
  );

export const ownConsentUnavailable = (cause?: unknown): OwnConsentRefused =>
  withCause(
    new OwnConsentRefused({
      code: 'privacy_own_consent_unavailable',
      reason: 'Current authority over the customer Consent cannot be verified',
    }),
    cause,
  );

/** No host provider means no own Consent is served or changed. */
export const ownConsentAuthorityUnavailable = OwnConsentAuthority.of({
  digest: () => Effect.fail(ownConsentUnavailable()),
  observeBinding: () => Effect.fail(ownConsentUnavailable()),
});

/**
 * A fresh delegated credential for the requester. Shell's refusal of a fact, such as an ended session, is a denial;
 * anything unreadable or unconfigured is unavailability.
 */
export const delegatedOwnConsentCredentials =
  (crypto: SecureRandom.SecureRandom['Service']): OwnConsentCredentialAcquisition =>
  (scope) =>
    acquireDelegatedGatewayContext(
      {
        audience: 'commerce-customer-context',
        callingAppId: 'privacy',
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
        Match.value(failure).pipe(
          Match.tag('GatewayForbiddenProblem', ownConsentDenied),
          Match.orElse(ownConsentUnavailable),
        ),
      ),
    );

const makeOwnConsentAuthority = (
  acquire: OwnConsentCredentialAcquisition,
  crypto: Pick<typeof globalThis.crypto, 'subtle'>,
) =>
  OwnConsentAuthority.of({
    digest: (text) =>
      sha256Bytes(crypto, new TextEncoder().encode(text), '5 seconds').pipe(
        Effect.map(Hex.encode),
        Effect.mapError(ownConsentUnavailable),
      ),
    observeBinding: (scope, retailProfileId) =>
      observeConsentBinding(
        {
          acquire,
          failures: {
            conflict: () => ownConsentDenied(),
            denied: () => ownConsentDenied(),
            unavailable: ownConsentUnavailable,
          },
          scope,
        },
        undefined,
        retailProfileId,
      ),
  });

/** The authority over one credential source; tests pass their own. */
export const OwnConsentAuthorityOver = (acquire: OwnConsentCredentialAcquisition) =>
  Layer.effect(
    OwnConsentAuthority,
    WebCrypto.WebCrypto.pipe(Effect.map((crypto) => makeOwnConsentAuthority(acquire, crypto))),
  );

export const OwnConsentAuthorityLive = Layer.unwrap(
  SecureRandom.SecureRandom.pipe(
    Effect.map((crypto) => OwnConsentAuthorityOver(delegatedOwnConsentCredentials(crypto))),
  ),
);
