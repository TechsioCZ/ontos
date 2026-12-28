import type { OperationContextUnavailable } from '@app/core-runtime';
import { Context } from 'effect';
import type { FreshCurrentOwners } from '../actions/manage-quotation.action.ts';
import type { Effect } from 'effect';
import type { PricingCurrentBackedConfirmationIssuanceService } from '../services/current-backed-confirmation-issuance.service.ts';
import type {
  PricingCommitmentCurrentResolver,
  PricingCurrentIssuance,
} from './commitment-confirmation-current-authority.ts';

export class PricingCommitmentConfirmationCurrentAuthority extends Context.Service<
  PricingCommitmentConfirmationCurrentAuthority,
  {
    readonly forScope: (
      owners: FreshCurrentOwners,
    ) => Effect.Effect<PricingCommitmentCurrentResolver, OperationContextUnavailable>;
    readonly issue: (
      input: Parameters<PricingCurrentBackedConfirmationIssuanceService['issue']>[0],
      ports: Context.Context<PricingCurrentIssuance>,
    ) => ReturnType<PricingCurrentBackedConfirmationIssuanceService['issue']>;
  }
>()(
  '@app/pricing/integrations/commitment-confirmation-current-authority-port/PricingCommitmentConfirmationCurrentAuthority',
) {}
