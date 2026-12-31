import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { symmyOwnerOperationRequirementKey } from '../../shared/domain/symmy-owner-operation-requirements.ts';
import type { SymmyEffectAdapterInput } from './symmy-effect-adapters.service.ts';
import { symmyJobWorkerDelegationFailure, symmyJobWorkerUnavailable } from './symmy-job-worker-error.ts';

/** Delegated calls present this module's own credential. */
export const OWN_APP_ID = 'symmy-integration';
const commerce = 'commerce.customer-context';
const party = 'party.registry';
const pricing = 'commerce.pricing';
const tax = 'commerce.tax';

interface RegisteredSubjectContext {
  declarationKey: string;
  expectedPrincipalId?: string;
  legalEntityId?: string;
  operationRequirementKey: string;
}
/** Where an owner call comes from: the delivery of a job, or a synchronous admission. */
export type OwnerCaller =
  | Pick<
      Extract<SymmyEffectAdapterInput, { readonly context: OutboxWorkerHandlerContext }>,
      'admission' | 'context' | 'legalEntityId'
    >
  | Pick<Extract<SymmyEffectAdapterInput, { readonly admission: object }>, 'admission' | 'context' | 'legalEntityId'>;
const audiences = new Map([
  ['commerce.catalog', 'catalog'],
  ['commerce.inventory', 'inventory'],
  [party, 'party-registry'],
  [pricing, 'pricing'],
  [tax, 'tax'],
]);
const ownerAudience = (moduleId: string) => audiences.get(moduleId) ?? 'commerce-customer-context';

/** The delegated credential of one owner call, for the operation its declaration and requirement name. */
export const delegatedOwnerContext = Effect.fn('SymmyOwnerCalls.delegatedContext')(function* delegatedOwnerContext(
  crypto: SecureRandom.SecureRandom['Service'],
  input: OwnerCaller,
  operation: { readonly declarationKey: string; readonly entrypointKey: string; readonly moduleId: string },
  expectedPrincipalId?: string,
) {
  const { legalEntityId } = input;
  if ((operation.moduleId === commerce || operation.moduleId === pricing) && legalEntityId === undefined) {
    return yield* symmyJobWorkerUnavailable();
  }
  const requestCorrelation = yield* crypto.uuidV4();
  const common: RegisteredSubjectContext = {
    declarationKey: operation.declarationKey,
    operationRequirementKey: symmyOwnerOperationRequirementKey(
      input.context === undefined ? 'admission' : 'worker',
      operation.entrypointKey,
    ),
  };
  if (legalEntityId !== undefined) {
    common.legalEntityId = legalEntityId;
  }
  if (expectedPrincipalId !== undefined) {
    common.expectedPrincipalId = expectedPrincipalId;
  }
  const subject =
    input.context === undefined
      ? { ...input.admission, ...common, _tag: 'RegisteredAdmission' as const }
      : { ...common, _tag: 'RegisteredWorkload' as const, context: input.context };
  const granted = yield* acquireDelegatedGatewayContext(
    {
      audience: ownerAudience(operation.moduleId),
      callingAppId: OWN_APP_ID,
      legalEntityScope: legalEntityId === undefined ? 'tenant' : 'subject',
      requestCorrelation,
      subject,
    },
    crypto,
  ).pipe(Effect.catch(symmyJobWorkerDelegationFailure));
  const { machineContext } = granted;
  if (machineContext === undefined) {
    return yield* symmyJobWorkerUnavailable();
  }
  return { granted, machineContext, requestCorrelation };
});
