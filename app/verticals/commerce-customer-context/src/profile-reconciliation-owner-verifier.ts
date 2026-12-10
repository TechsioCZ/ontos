import { Effect } from 'effect';

import type {
  ProfileReconciliationOwnerVerification,
  ProfileReconciliationOwnerVerificationRequest,
} from '../shared/actions/resolve-profile-reconciliation.ts';
import type { ReconciliationOwner } from '../shared/domain/profile-contracts.ts';
import type { ProfileReconciliationOwnerVerificationFailure } from './profile-reconciliation-owner-verifier-error.ts';

export { ProfileReconciliationOwnerVerificationFailure } from './profile-reconciliation-owner-verifier-error.ts';

export interface ProfileReconciliationOwnerVerificationContext {
  readonly actionInvocationId: string;
  readonly actorPrincipalId: string;
  readonly legalEntityId: string;
  readonly tenantId: string;
}

export interface ProfileReconciliationOwnerEvidenceVerifier {
  readonly owner: ReconciliationOwner;
  readonly verify: (
    request: ProfileReconciliationOwnerVerificationRequest,
    context: ProfileReconciliationOwnerVerificationContext,
  ) => Effect.Effect<ProfileReconciliationOwnerVerification, ProfileReconciliationOwnerVerificationFailure>;
}

export interface ProfileReconciliationOwnerVerifierService {
  readonly verify: ProfileReconciliationOwnerEvidenceVerifier['verify'];
}

export const profileReconciliationOwnerVerifierUnavailable = Object.freeze({
  verify: (request: ProfileReconciliationOwnerVerificationRequest) =>
    Effect.succeed({
      _tag: 'UNAVAILABLE' as const,
      owner: request.desiredOutcome.owner,
      reason: 'Profile reconciliation owner verification is not configured',
    }),
}) satisfies ProfileReconciliationOwnerVerifierService;
