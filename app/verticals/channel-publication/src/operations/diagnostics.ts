import type { ScopedTransactionExecutor } from '@app/core-runtime';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';

import type {
  ItemExplanationRequestContract,
  ListTargetsRequestContract,
  OperationOutcomeRequestContract,
  ProblemGroupsRequestContract,
} from '../../shared/diagnostic-contracts.ts';
import { operationOutcome } from './outcome-read.ts';
import { itemExplanation, problemGroups } from './problem-reads.ts';
import { statusSummary } from './status-reads.ts';
import { listTargets, targetDetail } from './target-reads.ts';

/* The six diagnostic Reads bound to one transaction (#1742, #1743). */

/** `listAccess` is the row filter Core resolved for a list Read; only `listTargets` lists rows of its own. */
export const diagnosticsOver = (
  transaction: ScopedTransactionExecutor,
  principalId: string,
  listAccess?: ListAccessPredicate,
) => ({
  itemExplanation: (request: typeof ItemExplanationRequestContract.Type) => itemExplanation(transaction, request),
  listTargets: (request: typeof ListTargetsRequestContract.Type) => listTargets(transaction, request, listAccess),
  operationOutcome: (request: typeof OperationOutcomeRequestContract.Type) =>
    operationOutcome(transaction, request, principalId),
  problemGroups: (request: typeof ProblemGroupsRequestContract.Type) => problemGroups(transaction, request),
  statusSummary: (targetId: string) => statusSummary(transaction, targetId, principalId),
  targetDetail: (targetId: string) => targetDetail(transaction, targetId),
});
