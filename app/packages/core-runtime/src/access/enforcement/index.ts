export type {
  AccessDecisionService,
  GateCarrier,
  GateInput,
  GateMode,
  GateRefusalCode,
  ListGateInput,
  SelectableLegalEntitiesInput,
} from './contract.ts';
export { AccessDecisionGate, GATE_MODES, GATE_REFUSAL_CODES } from './contract.ts';
export type {
  AccessPrincipalKind,
  AccessPrincipalKinds,
  GateActor,
  GateActorResolution,
  PrincipalKindQuery,
} from './actor.ts';
export {
  ACCESS_PRINCIPAL_KINDS,
  AccessPrincipalKindSource,
  AccessPrincipalKindSourceLive,
  WORKLOAD_PRINCIPAL_KINDS,
  isWorkloadPrincipalKind,
  makeDrizzleAccessPrincipalKinds,
  readScopedGatewayPrincipalKind,
  resolveGateActor,
} from './actor.ts';
export type { GateScope } from './capability.ts';
export type { AccessAmount } from '../decision/contract.ts';
export { accessAmountAt, capabilityPolicyOf, gateAmountOf, gateScopeOf } from './capability.ts';
export { seamDenial, seamRefusal, seamUnavailable } from './decisions.ts';
export type { AccessDecisionLogEntry, AccessDecisionLogWriter } from './decision-log.ts';
export {
  AccessDecisionLog,
  AccessDecisionLogLive,
  makeDrizzleAccessDecisionLog,
  shouldRecordDecision,
} from './decision-log.ts';
export type { AccessIntentSource } from '../decision/authority.ts';
export { AccessIntent } from '../decision/authority.ts';
export { AccessIntentLive, decisionAuthorityOf } from './intent-reader.ts';
export { DecisionCheck } from '../decision/engine.ts';
export { DecisionCheckLive } from './enforcement-live.ts';
export type { AccessLegalEntityCandidates } from './legal-entities.ts';
export type { ListAccessDimension, ListManyInput, UnitListAccess, UnitListUnsupportedDimension } from './list-many.ts';
export {
  LIST_ACCESS_DIMENSIONS,
  ListAccessDimensionSchema,
  listAccessDimensionsOf,
  unitListAccessOf,
} from './list-many.ts';
export {
  LegalEntityCandidates,
  LegalEntityCandidatesLive,
  makeDrizzleLegalEntityCandidates,
} from './legal-entities.ts';
export type { AccessDecisionPorts } from './service.ts';
export { AccessDecisionLive, makeAccessDecisionService } from './service.ts';
export type { AccessWorkloadBindings, WorkloadBindingQuery } from './workload-port.ts';
export { AccessWorkloadBindingSource } from './workload-port.ts';
export type { AccessWorkloadBinding, WorkloadBindingStatus } from '../workloads/store.ts';
export {
  AccessWorkloadBindingIdSchema,
  AccessWorkloadBindingStore,
  WORKLOAD_BINDING_STATUSES,
} from '../workloads/store.ts';
export type {
  AccessWorkloadBindingStoreService,
  RegisterWorkloadBindingInput,
  RegisterWorkloadBindingsInput,
  RevokeWorkloadBindingInput,
} from '../workloads/store.ts';
export { AccessWorkloadBindingSourceLive, makeDrizzleAccessWorkloadBindings } from '../workloads/bindings.ts';
export { AccessWorkloadBindingStoreLive, makeAccessWorkloadBindingDrizzleStore } from '../workloads/binding-store.ts';
export type { TestAccessDecision, TestAccessDecisionSpec, TestGateAnswer } from './testing.ts';
export { listManyOverList, makeTestAccessDecision } from './testing.ts';

export { readScopedSystemWorkloadEnrollment } from '../workloads/system-enrollment.ts';
export { readWorkerWorkloadPrincipalEligibility } from '../../outbox/workload-principal-eligibility.ts';
export { readActiveWorkloadBindingHolders } from '../workloads/binding-holders.ts';
export type { WorkloadBindingHolder } from '../workloads/binding-holders.ts';

export { computeActionRequestHash, computeCanonicalValueHash } from '../../actions/repository.ts';
export { readScopedOriginalActionInvocation } from '../workloads/original-action-invocation.ts';
export type { OriginalActionInvocationQuery } from '../workloads/original-action-invocation.ts';

export { readScopedAdmittedWorkload } from './workload-admission.ts';

export {
  openScopedSourceExecutionFence,
  cancelScopedSourceExecutionFence,
} from '../workloads/source-execution-fence.ts';

export { requireScopedSourceExecutionFenceOpen } from '../workloads/source-execution-fence.ts';
export {
  readScopedPreparedSourceExecutionFence,
  readScopedSourceExecutionFence,
} from '../workloads/source-execution-fence.ts';
export type { SourceExecutionFenceFact } from '../workloads/source-execution-fence.ts';
export { readScopedSourceAdmissionEnrollment } from '../workloads/source-admission-enrollment.ts';
export type { SourceAdmissionEnrollmentFact } from '../workloads/source-admission-enrollment.ts';

export { readVerifiedGatewayRecovery } from '../../auth/system-principal-context-provenance.ts';

export { withAdmissionReads } from './admission-reads.ts';

export {
  makeReleasedFieldPaths,
  governedFieldGroups,
  isPendingFieldGroup,
  hasUnrecordedSearchAliases,
  unknownReleasedFieldPaths,
} from './released-field-paths.ts';
export type { ReleasedFieldPathsService } from './released-field-paths.ts';
export { makeReleasedSearchPaths, otherReadGates } from './released-search-paths.ts';
export type {
  OtherReadGates,
  ReleasedSearchGates,
  ReleasedSearchPathsService,
  ReleasedSearchUnit,
  ReleasedSearchUnitGates,
  SearchListRead,
} from './released-search-paths.ts';
export { accessDecisionUnavailable } from '../decision/errors.ts';
