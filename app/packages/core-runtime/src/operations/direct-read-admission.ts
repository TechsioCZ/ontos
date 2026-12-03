import { Context } from 'effect';
import type { Effect, Option } from 'effect';

import type { AccessDecision } from '../access/decision/contract.ts';
import type { GateCarrier } from '../access/enforcement/contract.ts';
import type { CoreTransaction } from '../db/types.ts';
import type { VerticalRuntimeRegistration } from '../modules/runtime-registration.ts';
import type { AnyReadRegistration } from '../reads/definition.ts';
import type { ReadPermissionDenied, ReadPermissionUnavailable } from '../reads/errors.ts';
import type { OperationalScope, ResolveOperationalScopeInput } from './context.ts';
import type { OperationContextError } from './errors.ts';

export interface DirectWorkloadReadRequest {
  readonly owner: VerticalRuntimeRegistration;
  readonly registration: AnyReadRegistration;
  readonly request: ResolveOperationalScopeInput;
}

export interface DirectWorkloadReadAdmission {
  readonly carrier: GateCarrier;
  readonly decidedAt: Date;
  readonly decision: AccessDecision;
  readonly scope: OperationalScope;
}

export type DirectReadAdmission = (
  input: DirectWorkloadReadRequest,
  transaction: CoreTransaction | undefined,
) => Effect.Effect<
  Option.Option<DirectWorkloadReadAdmission>,
  OperationContextError | ReadPermissionDenied | ReadPermissionUnavailable
>;

export interface OperationalScopeResolverService {
  readonly resolve: (input: ResolveOperationalScopeInput) => Effect.Effect<OperationalScope, OperationContextError>;
}

export class OperationalScopeResolver extends Context.Service<
  OperationalScopeResolver,
  OperationalScopeResolverService
>()('@app/core-runtime/operations/direct-read-admission/OperationalScopeResolver') {}
