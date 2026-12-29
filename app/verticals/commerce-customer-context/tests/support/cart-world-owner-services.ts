/**
 * The services a composed world assigns a customer's portal access through (E29, #1906): the binding of a Retail
 * Portal profile and the Counterparty Commerce Access grant and revoke, each over Core's own portal writes in one scoped
 * transaction, exactly as the owner's Actions run them. The Shell app may not import a vertical's private source, so the
 * composed Cart world reaches them through this test support. Only the invitation proof sealer is a refusing double:
 * a grant or revoke never opens an invitation proof.
 */
import { PrincipalEligibility, principalEligibilityForTransaction } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { accessPortalWritesForTransaction } from '@app/core-runtime/access/portal';
import type { AccessPortalTransaction } from '@app/core-runtime/access/portal';
import { Effect, Layer } from 'effect';

import type { GrantCounterpartyAccessInput, RevokeCounterpartyAccessInput } from '../../shared/domain/access-port.ts';
import {
  CounterpartyInvitationProofSealer,
  unavailableCounterpartyInvitationProofSealer,
} from '../../shared/domain/invitation-proof-sealer.ts';
import type { RetailPortalBindingPayload } from '../../shared/actions/bind-retail-portal-profile.ts';
import { counterpartyAccessServicesForTransaction } from '../../src/access-services.ts';
import type { CounterpartyAccessScopedRoutineInvoker } from '../../src/persistence/access-persistence.ts';
import { profilePersistenceServicesForTransaction } from '../../src/persistence/profile-persistence.ts';
import type { ProfileScopedRoutineInvoker } from '../../src/persistence/profile-persistence.ts';
import { commerceAuthSha256Live } from '../../src/portal-auth/sha256.ts';

type OwnerTransaction = AccessPortalTransaction & CounterpartyAccessScopedRoutineInvoker & ProfileScopedRoutineInvoker;

/**
 * The BIND of a Retail Portal binding by the bound person itself, with the portal access it stands for committed in the
 * same transaction. The scope names the bound Principal and its verified authentication binding.
 */
export const bindRetailPortalProfileForScope = (
  transaction: OwnerTransaction,
  scope: OperationalScope & { readonly authBindingId: string; readonly legalEntityId: string },
  payload: RetailPortalBindingPayload,
  actionInvocationId: string,
) =>
  profilePersistenceServicesForTransaction(
    transaction,
    {
      authBindingId: scope.authBindingId,
      legalEntityId: scope.legalEntityId,
      principalId: scope.principalId,
      tenantId: scope.tenantId,
    },
    { portalAccess: accessPortalWritesForTransaction(transaction, scope) },
  ).bindRetailPortalProfile.bind(payload, {
    actionInvocationId,
    scope: { legalEntityId: scope.legalEntityId, tenantId: scope.tenantId },
  });

/** The REVOKE of the activation `payload` names (revision and state), which ends exactly the portal roles that activation held. */
export const revokeRetailPortalProfileBindingForScope = (
  transaction: OwnerTransaction,
  scope: OperationalScope & { readonly authBindingId: string; readonly legalEntityId: string },
  payload: RetailPortalBindingPayload,
  actionInvocationId: string,
) =>
  profilePersistenceServicesForTransaction(
    transaction,
    {
      authBindingId: scope.authBindingId,
      legalEntityId: scope.legalEntityId,
      principalId: scope.principalId,
      tenantId: scope.tenantId,
    },
    { portalAccess: accessPortalWritesForTransaction(transaction, scope) },
  ).revokeRetailPortalProfileBinding.revoke(payload, {
    actionInvocationId,
    scope: { legalEntityId: scope.legalEntityId, tenantId: scope.tenantId },
  });

const counterpartyAccessOf = (transaction: OwnerTransaction, scope: OperationalScope) =>
  Effect.gen(function* counterpartyAccess() {
    const services = yield* Layer.build(commerceAuthSha256Live);
    return yield* counterpartyAccessServicesForTransaction(transaction, scope).pipe(
      Effect.provideContext(services),
      Effect.provideService(PrincipalEligibility, principalEligibilityForTransaction(transaction)),
      Effect.provideService(CounterpartyInvitationProofSealer, unavailableCounterpartyInvitationProofSealer()),
    );
  });

/** One Counterparty Commerce Access grant of the Action `grant-counterparty-commerce-access`, with the grantee's portal roles. */
export const grantCounterpartyAccessForScope = (
  transaction: OwnerTransaction,
  scope: OperationalScope,
  input: GrantCounterpartyAccessInput,
) =>
  counterpartyAccessOf(transaction, scope).pipe(
    Effect.flatMap((port) => port.grant(input)),
    Effect.scoped,
  );

/** One revocation of the Action `revoke-counterparty-commerce-access`, which ends the portal roles that grant stood for. */
export const revokeCounterpartyAccessForScope = (
  transaction: OwnerTransaction,
  scope: OperationalScope,
  input: RevokeCounterpartyAccessInput,
) =>
  counterpartyAccessOf(transaction, scope).pipe(
    Effect.flatMap((port) => port.revoke(input)),
    Effect.scoped,
  );
