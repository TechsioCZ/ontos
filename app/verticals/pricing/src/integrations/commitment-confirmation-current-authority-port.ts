import type {
  OperationContextUnavailable,
  OperationalScope,
  ReadOwnerTransaction,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import { Context } from 'effect';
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
      transaction: ScopedTransactionExecutor | ReadOwnerTransaction,
      scope: OperationalScope,
      compositionRevision: string,
    ) => Effect.Effect<PricingCommitmentCurrentResolver, OperationContextUnavailable>;
    readonly issue: (
      input: Parameters<PricingCurrentBackedConfirmationIssuanceService['issue']>[0],
      ports: Context.Context<PricingCurrentIssuance>,
    ) => ReturnType<PricingCurrentBackedConfirmationIssuanceService['issue']>;
  }
>()(
  '@app/pricing/integrations/commitment-confirmation-current-authority-port/PricingCommitmentConfirmationCurrentAuthority',
) {}
