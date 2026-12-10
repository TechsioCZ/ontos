import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { JWK, KeyObject } from 'jose';

import type { CoreDatabaseExecutor } from '../../../../packages/core-runtime/src/db/types.ts';
import {
  DELEGATED_GATEWAY_ASSERTION_VERSION,
  EXTERNAL_GATEWAY_ASSERTION_VERSION,
  GATEWAY_ASSERTION_TTL_SECONDS,
} from '../../../../packages/shared-contracts/src/gateway-context.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import {
  enrollmentApplicationCompositionSnapshot,
  enrollmentApplicationCompositionVerificationLayer,
} from './enrollment-application-composition.ts';

/**
 * A portal gateway issuer for acceptance suites: an Ed25519 key pair, the verification material the
 * deployed verifier reads as configuration, and the namespace-carrying assertion a portal session
 * presents. The assertion lifetime is the real one, and its instant is read from the deployment's
 * own PostgreSQL clock: virtual time would place every assertion outside its own validity window,
 * and the database is the clock both sides of this acceptance already trust.
 */
export interface AcceptanceGatewayIssuer {
  readonly issuer: string;
  readonly keyId: string;
  readonly privateKey: CryptoKey | KeyObject;
  readonly publicJwk: JWK;
  /** The verification material, shaped for the deployed verifier's configuration keys. */
  readonly verificationLive: Layer.Layer<never>;
}

export const makeAcceptanceGatewayIssuer = Effect.fnUntraced(function* makeAcceptanceGatewayIssuer(
  issuer: string,
  keyId: string,
  /** The approved composition the deployed verifier reads; this module's own enrollment composition by default. */
  composition?: ActiveApplicationCompositionSnapshot,
) {
  const snapshot = composition ?? (yield* enrollmentApplicationCompositionSnapshot);
  const pair = yield* Effect.promise(async () => await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }));
  const exported = yield* Effect.promise(async () => await exportJWK(pair.publicKey));
  const publicJwk: JWK = { ...exported, alg: 'EdDSA', kid: keyId, use: 'sig' };
  return {
    issuer,
    keyId,
    privateKey: pair.privateKey,
    publicJwk,
    verificationLive: enrollmentApplicationCompositionVerificationLayer(snapshot, {
      ONTOS_GATEWAY_ISSUER: issuer,
      ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
    }),
  } satisfies AcceptanceGatewayIssuer;
});

/** Fresh suite-owned delegated issuers: one Ed25519 key pair and verifier configuration per call. */
export class AcceptanceGatewayIssuers extends Context.Service<
  AcceptanceGatewayIssuers,
  { readonly make: typeof makeAcceptanceGatewayIssuer }
>()('@app/commerce-customer-context/tests/support/AcceptanceGatewayIssuers') {}

export const AcceptanceGatewayIssuersLive = Layer.succeed(AcceptanceGatewayIssuers, {
  make: makeAcceptanceGatewayIssuer,
});

export interface AcceptanceGatewayPrincipal {
  readonly authBindingId: string;
  readonly authContextRef: string;
  readonly authenticationNamespaceId: string;
  /** A portal session, or the managed key of a Storefront client a module relays. */
  readonly authMethod: 'api_key' | 'session';
  /** Omitted for a caller whose operation forbids a Legal Entity in its operational scope. */
  readonly legalEntityId?: string | undefined;
  readonly principalId: string;
  readonly tenantId: string;
}

interface EpochRow extends Record<string, unknown> {
  readonly epoch: string;
}

/** The calling module a delegated assertion names: the module whose own server code acts for the subject. */
export interface AcceptanceGatewayActor {
  readonly appId: string;
  readonly buildMarker: string;
  readonly principalId: string;
}

/**
 * Mints one fresh, single-use gateway assertion for the given audience: version 2 for a principal acting for
 * itself, or version 3 when a calling module acts for that principal, as the Shell signs a module call.
 */
export const issueAcceptanceGatewayAssertion = Effect.fnUntraced(function* issueAcceptanceGatewayAssertion(
  executor: Pick<CoreDatabaseExecutor, 'execute'>,
  gateway: AcceptanceGatewayIssuer,
  audience: string,
  principal: AcceptanceGatewayPrincipal,
  actor?: AcceptanceGatewayActor,
  /** The release and receiving build, when the receiver is not this module's own enrollment composition. */
  release?: { readonly compositionRevision: string; readonly targetBuildMarker: string },
) {
  const epochRows = yield* executor.execute<EpochRow>(
    sql`select floor(extract(epoch from statement_timestamp()))::bigint::text as epoch`,
    'objects',
  );
  const [epochRow] = epochRows;
  if (epochRow === undefined) {
    return yield* Effect.die('The acceptance gateway could not read the deployment clock');
  }
  const issuedAt = Math.trunc(Number(epochRow.epoch));
  const { compositionRevision, targetBuildMarker } = release ?? {
    compositionRevision: (yield* enrollmentApplicationCompositionSnapshot).composition.revision,
    targetBuildMarker: ultramodernApiMarker.buildMarker,
  };
  return yield* Effect.promise(
    async () =>
      await new SignJWT(
        actor === undefined
          ? {
              compositionRevision,
              principal,
              targetBuildMarker,
              ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
            }
          : {
              act: actor,
              compositionRevision,
              principal,
              targetBuildMarker,
              ver: DELEGATED_GATEWAY_ASSERTION_VERSION,
            },
      )
        .setProtectedHeader({ alg: 'EdDSA', kid: gateway.keyId, typ: 'JWT' })
        .setAudience(audience)
        .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
        .setIssuedAt(issuedAt)
        .setIssuer(gateway.issuer)
        .setJti(randomUUID())
        .setSubject(principal.principalId)
        .sign(gateway.privateKey),
  );
});
