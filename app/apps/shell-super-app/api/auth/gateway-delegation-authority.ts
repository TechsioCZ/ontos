import { Effect, Predicate, Schema } from 'effect';

import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import type { ShellInstalledCatalog } from '../modules/installed-module-catalog.ts';
import { delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import type { GatewayDelegationError } from './gateway-delegation-errors.ts';
import { GatewayDelegationExchangeLedger } from './gateway-delegation-exchanges.service.ts';
import type { GatewayDelegationExchangeInput } from './gateway-delegation-exchanges.service.ts';

/*
 * The Shell delegation authority: the only source of a delegated mint. One delegated request loads
 * the approved catalog once, decides its delegation under it and mints under that same catalog,
 * bound to the running Shell's exchange ledger. The gateway issuer signs a delegated assertion only
 * for a genuine, untaken mint of this authority; no caller chooses the admission a mint signs under
 * or replaces its reservation.
 */

/** The audiences (app id to build marker) and the revision of one approved Application Composition. */
export interface GatewayIssuerAdmissionFields {
  readonly audiences: ReadonlyMap<string, string>;
  readonly revision: string;
}

export const admissionFieldsOf = ({
  composition,
  contracts,
}: Pick<ShellInstalledCatalog, 'composition' | 'contracts'>): GatewayIssuerAdmissionFields => ({
  audiences: new Map([
    [composition.shell.deployment.appId, composition.shell.deployment.buildMarker],
    ...contracts.map(({ deployment }) => [deployment.appId, deployment.buildMarker] as const),
  ]),
  revision: composition.revision,
});

/**
 * The API base of each module release at the backend the approved composition places it on
 * (`<backend origin>/<appId>-api`): a delegated mint answers a module caller, which calls that release directly, not
 * through the Shell's module-API relay.
 */
export const ownerApiBaseUrlsOf = ({ composition }: Pick<ShellInstalledCatalog, 'composition'>) =>
  new Map(
    composition.modules.map(({ backend, deployment }) => [
      deployment.appId,
      new URL(`/${deployment.appId}-api`, backend.baseUrl).toString(),
    ]),
  );

/** What one delegated mint signs under and reserves. */
interface DelegatedMintState<ReservationError> {
  readonly admission: GatewayIssuerAdmissionFields;
  readonly ownerApiBaseUrls: ReadonlyMap<string, string>;
  readonly reserve: Effect.Effect<void, ReservationError>;
}

const delegationAuthorityKey = Object.freeze({ kind: 'gateway_delegation_authority' });

/**
 * One request-bound delegated mint, opaque to every caller: the signer admission of the approved
 * catalog the Shell delegation authority loaded itself, and the one reservation of the exchange in
 * the running Shell's exchange ledger. Only `loadGatewayDelegationAuthority` creates one, and one
 * issuance takes it: it signs under its admission and takes its reservation exactly once, after
 * every pre-sign step (claims, source validity, configuration, key and signing inputs) succeeded
 * and immediately before signing. A failure before it reserves nothing, and nothing releases the
 * slot once it was taken.
 */
class GatewayDelegatedMintValue<ReservationError> {
  readonly #state: DelegatedMintState<ReservationError> | undefined;
  #taken = false;
  constructor(key: typeof delegationAuthorityKey, state: DelegatedMintState<ReservationError>) {
    this.#state = key === delegationAuthorityKey ? Object.freeze({ ...state }) : undefined;
    Object.freeze(this);
  }
  static take<ReservationError>(
    mint: GatewayDelegatedMintValue<ReservationError>,
  ): DelegatedMintState<ReservationError> | undefined {
    if (!(#state in mint) || mint.#taken) {
      return undefined;
    }
    mint.#taken = true;
    return mint.#state;
  }
}
export type GatewayDelegatedMint<ReservationError> = GatewayDelegatedMintValue<ReservationError>;
const delegatedMintSchema = Schema.instanceOf(GatewayDelegatedMintValue);

/** The state of a genuine, untaken mint, taken for one issuance; anything else is no mint. */
export const takeDelegatedMint = <ReservationError>(
  mint: GatewayDelegatedMint<ReservationError>,
): DelegatedMintState<ReservationError> | undefined =>
  Schema.is(delegatedMintSchema)(mint) ? GatewayDelegatedMintValue.take(mint) : undefined;

/** The request-local authority of one delegated mint: the approved catalog and the mints bound to it. */
export interface GatewayDelegationAuthority {
  /** The approved catalog the delegation is decided under, loaded once for the request. */
  readonly installed: ShellInstalledCatalog;
  /** A mint signed under that catalog, reserving this exchange in the Shell's exchange ledger. */
  readonly mint: (reservation: GatewayDelegationExchangeInput) => GatewayDelegatedMint<GatewayDelegationError>;
}

/**
 * The Shell delegation authority of one request: it loads the approved catalog once and binds every
 * mint to it and to the running Shell's exchange ledger. A caller can neither choose the admission a
 * mint signs under nor replace its reservation.
 */
export const loadGatewayDelegationAuthority = Effect.gen(function* loadGatewayDelegationAuthority() {
  const installed = yield* (yield* ShellInstalledModuleCatalog).load.pipe(Effect.mapError(delegationUnavailable));
  const ledger = yield* GatewayDelegationExchangeLedger;
  const admission = admissionFieldsOf(installed);
  const ownerApiBaseUrls = ownerApiBaseUrlsOf(installed);
  const authority: GatewayDelegationAuthority = {
    installed,
    mint: (reservation) =>
      new GatewayDelegatedMintValue(delegationAuthorityKey, {
        admission,
        ownerApiBaseUrls,
        // Deferred: the issuer runs it, once, immediately before signing; creating the mint reserves nothing.
        reserve: Effect.suspend(() => ledger.reserve(reservation)).pipe(
          Effect.mapError((cause) =>
            Predicate.isTagged(cause, 'GatewayDelegationExchangeReplay')
              ? delegationForbidden(cause)
              : delegationUnavailable(cause),
          ),
        ),
      }),
  };
  return authority;
});
