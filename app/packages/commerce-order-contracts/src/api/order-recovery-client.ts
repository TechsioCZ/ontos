import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { Effect } from 'effect';
import type { Schema, Redacted } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { orderRecoveryRequest, SubmissionOutcomeSchema } from '../apis/order-terminal-non-commit.ts';

/** Use the Cart-owned selector schema shared with Order without importing the Cart deployment. */
export const makeOrderRecoveryClient = <A, I>(selector: Schema.Codec<A, I>) => {
  const api = HttpApi.make('OrderCommitmentStateApi').add(
    HttpApiGroup.make('orderCommitmentState').add(
      HttpApiEndpoint.post('execute', '/reads/order-commitment-state', {
        payload: orderRecoveryRequest(selector),
        success: SubmissionOutcomeSchema,
      }),
    ),
  );
  return (
    recovery: A,
    credential: Redacted.Redacted,
    requestCorrelation: string,
    target: { readonly baseUrl: URL; readonly compositionRevision: string },
  ) =>
    makeGovernedEffectBffClient(
      { api, credential, defaultApiPrefix: '/commerce-order-api', requestCorrelation },
      target,
    ).pipe(Effect.flatMap((client) => client.orderCommitmentState.execute({ payload: { recovery } })));
};
