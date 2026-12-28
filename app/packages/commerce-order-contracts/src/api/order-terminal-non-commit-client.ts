import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect, Redacted } from 'effect';
import { OrderTerminalNonCommitApi } from '../apis/order-terminal-non-commit.ts';
import type { OrderTerminalNonCommitRequest } from '../apis/order-terminal-non-commit.ts';

type AuthorizedOrderCall = readonly [
  credential: string,
  requestCorrelation: string,
  target: { readonly baseUrl: string; readonly compositionRevision: string },
];

export const executeOrderTerminalNonCommitWithAuthorization = (
  payload: OrderTerminalNonCommitRequest,
  ...[credential, requestCorrelation, target]: AuthorizedOrderCall
) =>
  makeGovernedEffectBffClient(
    {
      api: OrderTerminalNonCommitApi,
      credential: Redacted.make(credential),
      defaultApiPrefix: '/commerce-order-api',
      requestCorrelation,
    },
    target,
  ).pipe(Effect.flatMap((client) => client.orderCommitmentState.execute({ payload })));
