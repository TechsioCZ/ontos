import { PrivacyDispatchLivenessSource } from './privacy-dispatch-liveness.ts';
import { sealSelectedWorkloadDecision } from './workload-admission.ts';
import { Effect, Layer, Option, Semaphore } from 'effect';

import type { AccessActor } from '../../authorization/access-declaration.ts';
import {
  readVerifiedGatewayWorkload,
  readVerifiedGatewayActor,
  readVerifiedGatewayRouteScope,
  readVerifiedGatewayPrivacyDispatch,
  readVerifiedGatewayOrganizationGovernanceRead,
} from '../../auth/system-principal-context-provenance.ts';
import type {
  RegisteredGatewayPrivacyDispatch,
  VerifiedGatewayActor,
} from '../../auth/system-principal-context-provenance.ts';
import type { OperationalScope } from '../../operations/context.ts';
import { legalEntityObjectId, objectTypeOf } from '../compiler/object-id.ts';
import { AccessIntent } from '../decision/authority.ts';
import type { ActorContextInput, DecisionAuthorityPort } from '../decision/authority.ts';
import type { AccessDecision, AccessDecisionRequest, DecisionCapabilityPolicy } from '../decision/contract.ts';
import {
  DecisionCheck,
  decideAccess,
  decideAccessMany,
  resolveListAccess,
  resolveListAccessMany,
} from '../decision/engine.ts';
import type { ListAccessResolution } from '../decision/engine.ts';
import type { ListAccessPredicate } from '../decision/list-access.ts';
import { accessDecisionUnavailable } from '../decision/errors.ts';
import { withOptional } from '../decision/optional.ts';
import { holderSubjectOf } from '../decision/selector.ts';
import { checkedScopeAnswersUnchecked, scopeReadKey } from './checked-scope-reads.ts';
import {
  AccessScopeIdSchema,
  AgentIdSchema,
  CapabilityKeySchema,
  LegalEntityIdSchema,
  PrincipalIdSchema,
  TenantIdSchema,
} from '../ids.ts';
import type { AccessScopeId, LegalEntityId, PrincipalId } from '../ids.ts';
import type { ActorContext, DecisionReason, Holder } from '../model.ts';
import { AccessPrincipalKindSource, isWorkloadPrincipalKind, resolveGateActor } from './actor.ts';
import type { GateActor, GateAgentConnection } from './actor.ts';
import { capabilityPolicyOf, gateScopeKeyOf, gateScopeOf } from './capability.ts';
import type { GateScope } from './capability.ts';
import type {
  AccessDecisionPorts,
  AccessDecisionService,
  GateCarrier,
  GateInput,
  GateMode,
  ListGateInput,
  SelectableLegalEntitiesInput,
} from './contract.ts';
import { AccessDecisionGate } from './contract.ts';
import { AccessWorkloadBindingSource } from './workload-port.ts';
import { companyOwnershipRefusalOf } from './company-ownership.ts';
import { ALLOW_ACTOR_IDENTITY, seamAdmission, seamDenial, seamRefusal, seamUnavailable } from './decisions.ts';
import type { AccessDecisionDelegation, AccessDecisionLogEntry } from './decision-log.ts';
import { AccessDecisionLog, shouldRecordDecision, shouldRecordDelegatedDecision } from './decision-log.ts';
import { AccessDecisionLogBatch } from './decision-log-batch.ts';
import { LegalEntityCandidates } from './legal-entities.ts';
import { unitListAccessOf } from './list-many.ts';
import type { ListManyInput, UnitListAccess } from './list-many.ts';
import { openSharedCheckSnapshot } from './shared-check-snapshot.ts';
import type { AccessWorkloadBindings, WorkloadAuthority } from './workload-port.ts';

export type { AccessDecisionPorts } from './contract.ts';

const SELECT_PERMISSION = 'select';
const IDENTITY_UNAVAILABLE = 'unavailable.intent';
const EVIDENCE_UNAVAILABLE = 'unavailable.evidence';
const DEFAULT_MODE = 'run';
const INSUFFICIENT_GRANT = 'deny.insufficient_grant';
const DECLARATION_MISSING = 'deny.declaration_missing';
const WORKLOAD_FORBIDDEN = 'deny.workload_forbidden';
const WORKLOAD_UNBOUND = 'deny.workload_unbound';
const WORKLOAD_ONLY = 'deny.workload_only';
const AGENT_FORBIDDEN = 'deny.agent_forbidden';
const ACTOR_FORBIDDEN = 'deny.actor_forbidden';
const ACTOR_UNBOUND = 'deny.actor_unbound';
const ACTOR_SUBJECT_INVALID = 'deny.actor_subject_invalid';

/**
 * The evidence capability of an `identity` admission whose carrier declares no `accessDeclaration`
 * (D5, D6). Such a carrier has no capability of its own, so its evidence row names this one.
 */
const IDENTITY_CAPABILITY: DecisionCapabilityPolicy = {
  capabilityKey: CapabilityKeySchema.make('core.access.actor-identity'),
  kind: 'action',
  modes: ['run'],
  risk: 'routine',
  selectors: [],
};

/** The capability a delegated decision is evidenced under: the declaration's own, or the identity one. */
const evidenceCapabilityOf = (declaration: GateCarrier['accessDeclaration']): DecisionCapabilityPolicy =>
  declaration === undefined ? IDENTITY_CAPABILITY : capabilityPolicyOf(declaration);

/** The calling module of a verified delegated call, as the evidence row names it (D6). */
const delegationOf = (calledBy: VerifiedGatewayActor): AccessDecisionDelegation => ({
  appId: calledBy.appId,
  principalId: calledBy.principalId,
});

/**
 * D6 steps 1-2, decided before anything about the subject is read: the carrier must declare `accessActor`,
 * and the calling module must be one of its callers.
 */
const delegatedCarrierOf = (
  carrier: GateCarrier,
  calledBy: VerifiedGatewayActor,
): { readonly declared: AccessActor } | { readonly refusal: AccessDecision } => {
  const declared = carrier.accessActor;
  if (declared === undefined) {
    return { refusal: seamRefusal(ACTOR_FORBIDDEN) };
  }
  return declared.callers.some((caller) => caller === calledBy.appId)
    ? { declared }
    : { refusal: seamRefusal(ACTOR_UNBOUND) };
};

/**
 * The refusal of a trusted workload that reached a declaration carrier. An `admin` declaration is
 * structural admission for people only (O81): a workload or agent is refused exactly as an agent is
 * anywhere else, `deny.agent_forbidden`, so the admin path never widens to a machine. Every other
 * declaration keeps the O71 vocabulary, `deny.workload_forbidden`.
 */
const workloadOnDeclarationCode = (declaration: GateInput['carrier']['accessDeclaration']): string =>
  declaration?.kind === 'admin' ? AGENT_FORBIDDEN : WORKLOAD_FORBIDDEN;

/**
 * A composition that bound no workload registry admits no workload: the gate answers UNAVAILABLE
 * instead of inventing a binding, which is the same fail-closed answer an unreadable registry gives
 * (O48, O73).
 */
const FAIL_CLOSED_WORKLOADS: AccessWorkloadBindings = {
  readWorkloadAuthority: () => Effect.fail(accessDecisionUnavailable('This composition bound no workload registry')),
};
const ALLOW_WORKLOAD = 'allow.workload';

/**
 * The subject an evidence row names: a refused subject may have no kind, so only its principal is carried, and the
 * agent connection when the subject is an agent acting through one.
 */
type EvidenceSubject = Pick<GateActor, 'agentConnection' | 'principalId'>;

/**
 * The engine's actor of a request: a person, or an agent together with the operator, connection and consent revision
 * its credential carries. The engine decides the agent on both sides and refuses a connection that is not live (D13).
 */
const actorContextOf = (actor: EvidenceSubject): ActorContext =>
  actor.agentConnection === undefined
    ? { _tag: 'Principal', principalId: actor.principalId }
    : {
        _tag: 'Agent',
        agentId: AgentIdSchema.make(actor.principalId),
        connectionId: actor.agentConnection.connectionId,
        consentRevision: actor.agentConnection.consentRevision,
        principalId: actor.agentConnection.operatorPrincipalId,
      };

/** No registered workloads: the set a person or an agent always has, and a denied workload gets. */
const NO_WORKLOADS: ReadonlySet<string> = new Set();
/** No registered company: a workload with this set acts in no company, only in the tenant context (D6). */
const NO_COMPANIES: ReadonlySet<LegalEntityId> = new Set();

/**
 * One registry read as a batch carries it: the workload's keys and registered companies, read together in one
 * consistent read, or the fact that the registry could not be read — never "no keys" or "no company" (O48).
 */
const workloadGroupOf = (read: Option.Option<WorkloadAuthority>) =>
  Option.isNone(read)
    ? { workloadCompanyIds: NO_COMPANIES, workloadKeys: NO_WORKLOADS, workloadRegistryUnavailable: true }
    : {
        workloadCompanyIds: read.value.activeCompanyIds,
        workloadKeys: read.value.workloadKeys,
        workloadRegistryUnavailable: false,
      };

/**
 * The registry question of one actor in one scope. The scope is the trusted request scope, so the
 * reader answers only this tenant's rows and never a tenant named in a command (O66).
 */
const workloadQueryOf = (scope: OperationalScope, actor: GateActor) => ({
  principalId: actor.principalId,
  scope,
  tenantId: TenantIdSchema.make(scope.tenantId),
});

/**
 * Whether a workload actor may run this carrier: the registry must hold an active binding for one of
 * the carrier's declared keys (O73). A missing intersection is a denial, never a missing grant.
 */
const admitsWorkload = (
  declared: NonNullable<GateInput['carrier']['accessWorkload']>,
  bound: ReadonlySet<string>,
): boolean => declared.workloads.some((key) => bound.has(key));

/**
 * Whether a workload subject may stand for a module call (D6 step 3, workload subject): the carrier's
 * `accessActor` names the workload keys allowed as subject, and the registry holds an active binding for one
 * of them in this scope. A carrier that names none admits no workload subject.
 */
const admitsSubjectWorkload = (declared: AccessActor, bound: ReadonlySet<string>): boolean =>
  declared.subjectWorkloads?.some((key) => bound.has(key)) === true;

/** Whether this caller may bring a workload subject at all: `subjectWorkloadCallers` absent means every caller. */
const callerMayBringWorkload = (declared: AccessActor, calledBy: VerifiedGatewayActor): boolean =>
  declared.subjectWorkloadCallers === undefined ||
  declared.subjectWorkloadCallers.some((caller) => caller === calledBy.appId);

const admittedWorkloadDecision = (
  input: Pick<GateInput, 'carrier' | 'scope'>,
  declaredKeys: readonly string[],
  boundKeys: ReadonlySet<string>,
  code: string = ALLOW_WORKLOAD,
): AccessDecision =>
  sealSelectedWorkloadDecision(
    seamAdmission(code),
    input,
    declaredKeys.filter((key) => boundKeys.has(key)),
  );

const denialOf = (reasons: readonly DecisionReason[]): AccessDecision => {
  const [first, ...rest] = reasons;
  return seamDenial(first ?? { code: INSUFFICIENT_GRANT }, ...rest);
};

/**
 * The company refusal of one admitted workload (D6): a workload acts only in the companies its owner registered
 * for one of its active bindings, so a request that names another company is refused exactly as a workload whose
 * binding names no key is (O73). The rule is the same on both paths — a direct call, and a module call made for the
 * workload as its subject — so a calling module never moves a workload into a company it is not registered for.
 * Company authority is never an absence: a workload with no active registration acts in no company, and revoking
 * a registration or the binding that carries it can only remove a company, never widen the workload.
 */
const workloadCompanyRefusalOf = (
  scope: OperationalScope,
  companyIds: ReadonlySet<LegalEntityId>,
): AccessDecision | undefined =>
  scope.legalEntityId !== undefined && !companyIds.has(LegalEntityIdSchema.make(scope.legalEntityId))
    ? denialOf([{ code: WORKLOAD_UNBOUND }])
    : undefined;

/**
 * The refusal of a workload subject of a module call on an `admin` declaration. The direct path refuses a
 * machine there (O81), so the delegated path does too, whatever the registry holds: a carrier's
 * `subjectWorkloads` never turns structural administration into something a machine runs.
 */
const workloadSubjectOnAdmin = (declaration: GateInput['carrier']['accessDeclaration']): AccessDecision | undefined =>
  declaration?.kind === 'admin' ? denialOf([{ code: AGENT_FORBIDDEN }]) : undefined;

/** The same carrier and mode checks precede the registry read in single and batched module calls. */
const delegatedWorkloadCarrierOf = (
  input: Pick<GateInput, 'carrier' | 'mode'>,
  calledBy: VerifiedGatewayActor,
): { readonly declared: AccessActor } | { readonly refusal: AccessDecision } => {
  const onAdmin = workloadSubjectOnAdmin(input.carrier.accessDeclaration);
  if (onAdmin !== undefined) {
    return { refusal: onAdmin };
  }
  const carrier = delegatedCarrierOf(input.carrier, calledBy);
  if ('refusal' in carrier) {
    return carrier;
  }
  if (carrier.declared.subject === 'workload' && (input.mode ?? DEFAULT_MODE) !== DEFAULT_MODE) {
    return { refusal: seamRefusal('deny.mode_unsupported') };
  }
  return carrier.declared.subjectWorkloads === undefined || !callerMayBringWorkload(carrier.declared, calledBy)
    ? { refusal: seamRefusal(ACTOR_SUBJECT_INVALID) }
    : carrier;
};

/** The scope query names the holders whose membership it proves, in the one context this request resolved (O66). */
const scopeQueryOf = (
  scope: OperationalScope,
  legalEntityId: LegalEntityId | undefined,
  holders: readonly Holder[],
  checkedCompany?: LegalEntityId,
) => {
  const base = withOptional(
    { holders, tenantId: TenantIdSchema.make(scope.tenantId) },
    'checkedCompany',
    checkedCompany,
  );
  return legalEntityId === undefined ? base : { ...base, legalEntityId };
};

/**
 * A person's scope read proves the person's own membership. An agent's proves the operator's and the agent's own: the
 * engine decides an agent on both sides, so both stand in the scope (D6, guarantee 4).
 */
const memberHoldersOf = (actor: EvidenceSubject): readonly Holder[] =>
  actor.agentConnection === undefined
    ? [{ _tag: 'Principal', principalId: actor.principalId }]
    : [
        { _tag: 'Principal', principalId: actor.agentConnection.operatorPrincipalId },
        { _tag: 'Agent', agentId: AgentIdSchema.make(actor.principalId) },
      ];

/** The engine's actor input: a verified human in the scope this request resolved. */
const actorInputOf = (
  scope: OperationalScope,
  legalEntityId: LegalEntityId | undefined,
  actor: GateActor,
): ActorContextInput => {
  const base = { actor: actorContextOf(actor), tenantId: TenantIdSchema.make(scope.tenantId) };
  return legalEntityId === undefined ? base : { ...base, legalEntityId };
};

/**
 * A delegated call the seam decided with its subject and scope known: a refusal, or an identity admission.
 * Its evidence row names the subject and the calling module (D6 step 5).
 */
interface DelegatedAnswer {
  readonly actor: EvidenceSubject;
  readonly decision: AccessDecision;
  readonly delegation: AccessDecisionDelegation;
  /** An identity admission lists the whole scope, because the owner filters by the subject it acts for (D6). */
  readonly identityAdmitted?: true;
  readonly scopeId: AccessScopeId;
}

/** One seam answer before the engine: the actor, its scope and the carrier are all checkable here. */
interface GatePreamble {
  readonly actor?: GateActor | undefined;
  /** A delegated call the seam decided with its subject and scope known; its evidence row still follows (D6). */
  readonly answer?: DelegatedAnswer | undefined;
  readonly decision?: AccessDecision | undefined;
  /** The verified calling module of a delegated call; its subject is `actor` (D6). */
  readonly delegation?: AccessDecisionDelegation | undefined;
  readonly legalEntityId?: LegalEntityId | undefined;
  readonly scopeId?: AccessScopeId | undefined;
  /** The actor is an admitted workload: its carrier declared `accessWorkload` and Core bound it (O73). */
  readonly workloadAdmitted?: true | undefined;
}

/**
 * A workload admitted on a workload-only carrier reaches the whole scope: it holds no v2 cell, so
 * there is no predicate to build and the owner reads every row of the scope. This is the explicit
 * all-in-scope predicate a row-scoped list read requires, never an absent one (O25, O73).
 */
const ALL_IN_SCOPE: ListAccessPredicate = Object.freeze({ groups: Object.freeze([]) });

/**
 * How many intent reads the units of one `listMany` may run at once. Every unit's list evaluation must
 * be running for the shared engine snapshot to be taken, so the bound is on the reads, not the units:
 * a unit waiting for the snapshot holds no read.
 */
const LIST_MANY_READ_CONCURRENCY = 8;

/** The intent port of one scope with every read bounded by the batch's read permits. */
const boundedAuthority = (authority: DecisionAuthorityPort, reads: Semaphore.Semaphore): DecisionAuthorityPort => {
  const bounded = reads.withPermits(1);
  const { readConfigureBases } = authority;
  return withOptional(
    {
      readCells: (query: Parameters<DecisionAuthorityPort['readCells']>[0]) => bounded(authority.readCells(query)),
      readCompanyOwnership: (query: Parameters<DecisionAuthorityPort['readCompanyOwnership']>[0]) =>
        bounded(authority.readCompanyOwnership(query)),
      readConnection: (query: Parameters<DecisionAuthorityPort['readConnection']>[0]) =>
        bounded(authority.readConnection(query)),
      readScope: (query: Parameters<DecisionAuthorityPort['readScope']>[0]) => bounded(authority.readScope(query)),
      readTeamIds: (query: Parameters<DecisionAuthorityPort['readTeamIds']>[0]) =>
        bounded(authority.readTeamIds(query)),
    },
    'readConfigureBases',
    readConfigureBases === undefined
      ? undefined
      : (query: Parameters<NonNullable<DecisionAuthorityPort['readConfigureBases']>>[0]) =>
          bounded(readConfigureBases(query)),
  );
};

/** The gate question of one list unit: a list names no mode, target, amount or asker of its own. */
const listGateOf = (unit: ListGateInput): GateInput => ({
  carrier: unit.carrier,
  legalEntityScope: unit.legalEntityScope,
  now: unit.now,
  scope: unit.scope,
});

/**
 * A seam answer as `list` returns it: an admission the seam took (a bound workload, an identity
 * admission) lists the whole scope, every other seam answer lists nothing (O25, O73, D6).
 */
const seamListingOf = (decision: AccessDecision): ListAccessResolution =>
  decision.outcome === 'ALLOWED' ? { decision, predicate: ALL_IN_SCOPE } : { decision };

/**
 * The identity of one trusted request scope for batching. The intent port and the row-level scope
 * are properties of the scope itself (O66), so one batch never mixes two of them in one read; the
 * per-call correlation and trace ids are not part of it, because they do not reach the intent.
 */
const scopeKeyOf = (scope: OperationalScope): string => {
  const calledBy = readVerifiedGatewayActor(scope);
  return [
    scope.tenantId,
    scope.principalId,
    scope.legalEntityId ?? '',
    scope.authMethod,
    scope.authBindingId ?? '',
    scope.authContextRef ?? '',
    scope.impersonatedByPrincipalId ?? '',
    scope.authenticationNamespaceId ?? '',
    scope.trustedStorefrontId ?? '',
    // A batch never mixes two calling modules: each one is admitted by its own carriers (D6), and
    // each evidence row names the service principal that actually called.
    calledBy?.appId ?? '',
    calledBy?.principalId ?? '',
  ].join('\u0000');
};

/** One batched request that reached the engine, with everything its evidence row needs afterwards. */
interface BatchedGate {
  readonly actor: GateActor;
  readonly capability: DecisionCapabilityPolicy;
  readonly delegation?: AccessDecisionDelegation | undefined;
  readonly gate: GateInput;
  readonly index: number;
  readonly legalEntityId?: LegalEntityId | undefined;
  readonly mode: GateMode;
  readonly scopeId: AccessScopeId;
}

/** A refusal the seam took for a known subject: only its evidence row is still owed (D6 step 5). */
interface EvidencedGate extends Omit<BatchedGate, 'actor'> {
  readonly actor: EvidenceSubject;
}

/** One batch: the inputs of one trusted request scope, in the order they were asked. */
interface GateGroup {
  /** Built once, before any decision is taken, and only read afterwards. */
  readonly indexes: number[];
  readonly scope: OperationalScope;
}

/** One batch per trusted request scope (O66): a batch never mixes two intent scopes in one read. */
const gateGroupsOf = (input: readonly GateInput[]): readonly GateGroup[] => {
  const groups = new Map<string, GateGroup>();
  for (const [index, one] of input.entries()) {
    const key = scopeKeyOf(one.scope);
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, { indexes: [index], scope: one.scope });
    } else {
      existing.indexes.push(index);
    }
  }
  return [...groups.values()];
};

/** The seam's answer for one batch's subject: the actor, or the delegated subject refusal. */
interface GroupGate {
  readonly actor?: GateActor | undefined;
  readonly calledBy?: VerifiedGatewayActor | undefined;
  /**
   * A workload's request names a company the tenant does not own (or ownership is unreadable): read once for the
   * group, beside its keys, and answered by every workload-marked entry of it (O66, O88). The companies the workload
   * is registered for are carried separately, in `workloadCompanyIds`.
   */
  readonly companyOwnershipRefusal?: AccessDecision | undefined;
  readonly decision?: AccessDecision | undefined;
  readonly refusalScopeId?: AccessScopeId | undefined;
  readonly subjectDecision?: AccessDecision | undefined;
  readonly subjectEvidence?: EvidenceSubject | undefined;
  /** The registered companies of this workload, read with its keys once for the whole batch (D6). */
  readonly workloadCompanyIds?: ReadonlySet<LegalEntityId> | undefined;
  readonly workloadKeys?: ReadonlySet<string> | undefined;
  readonly workloadRegistryUnavailable?: boolean | undefined;
}

/** One entry before the engine: a refusal the seam already answers, or the request it must plan. */
interface GatePrepared {
  readonly decision?: AccessDecision;
  readonly entry?: BatchedGate;
  /** A delegated decision the seam took without the engine: its evidence row still follows (D6). */
  readonly evidenced?: EvidencedGate;
}

/** The subject of one batch whose calls are delegated: the admitted person or workload, or why it is neither. */
interface DelegatedGroup {
  readonly actor?: GateActor | undefined;
  readonly calledBy: VerifiedGatewayActor;
  /** A workload subject's request names a company the tenant does not own; read once for the group (O66, O88). */
  readonly companyOwnershipRefusal?: AccessDecision | undefined;
  /** The subject's tenant scope, read once for the group when one of its refusals is evidenced there. */
  readonly refusalScopeId?: AccessScopeId | undefined;
  readonly subjectDecision?: AccessDecision | undefined;
  /** The subject a group-wide refusal is evidenced under: an agent or kindless principal is still named (D6). */
  readonly subjectEvidence?: EvidenceSubject | undefined;
  /** The registered companies of a workload subject, read with its keys once for the group (D6). */
  readonly workloadCompanyIds?: ReadonlySet<LegalEntityId> | undefined;
  /** The active workload keys of a workload subject, read once for the group when an entry names some. */
  readonly workloadKeys?: ReadonlySet<string> | undefined;
  readonly workloadRegistryUnavailable?: boolean | undefined;
}

/**
 * The same workload subject rule as the single call: never an `admin` declaration (O81), then its carrier's
 * callers and named keys, a readable registry and one active binding, then the company it is registered
 * for (D6), with no membership read and no v2 evidence row (O29, O73).
 */
const delegatedWorkloadDecision = (gate: GateInput, group: DelegatedGroup, scope: OperationalScope): AccessDecision => {
  const workloadCarrier = delegatedWorkloadCarrierOf(gate, group.calledBy);
  if ('refusal' in workloadCarrier) {
    return workloadCarrier.refusal;
  }
  if (group.workloadRegistryUnavailable === true) {
    return seamUnavailable(IDENTITY_UNAVAILABLE);
  }
  // A company the tenant does not own is refused before the binding is consulted (O88), then the keys admit the
  // subject (O73), and last the workload's own registration decides whether it may act in this company (D6). An
  // admission is sealed with the workload keys that admitted it.
  if (group.companyOwnershipRefusal !== undefined) {
    return group.companyOwnershipRefusal;
  }
  const workloadKeys = group.workloadKeys ?? NO_WORKLOADS;
  if (!admitsSubjectWorkload(workloadCarrier.declared, workloadKeys)) {
    return seamRefusal(ACTOR_SUBJECT_INVALID);
  }
  return (
    workloadCompanyRefusalOf(scope, group.workloadCompanyIds ?? NO_COMPANIES) ??
    admittedWorkloadDecision(
      gate,
      workloadCarrier.declared.subjectWorkloads ?? [],
      workloadKeys,
      workloadCarrier.declared.subject === 'workload' ? ALLOW_WORKLOAD : ALLOW_ACTOR_IDENTITY,
    )
  );
};

/** One delegated entry of a batch, decided exactly as `preambleOf` decides a single delegated request. */
const prepareDelegatedEntry = (params: {
  readonly gate: GateInput;
  readonly group: DelegatedGroup;
  readonly index: number;
  readonly preambles: ReadonlyMap<string, GatePreamble>;
  readonly scope: OperationalScope;
}): GatePrepared => {
  const { refusalScopeId } = params.group;
  /** A refusal evidenced in the subject's tenant scope, exactly as `delegatedPreambleOf` records it. */
  const refusedInTenant = (decision: AccessDecision, subject: EvidenceSubject | undefined): GatePrepared =>
    subject === undefined || refusalScopeId === undefined
      ? { decision }
      : {
          decision,
          evidenced: {
            actor: subject,
            capability: evidenceCapabilityOf(params.gate.carrier.accessDeclaration),
            delegation: delegationOf(params.group.calledBy),
            gate: params.gate,
            index: params.index,
            mode: params.gate.mode ?? DEFAULT_MODE,
            scopeId: refusalScopeId,
          },
        };
  if (params.group.subjectDecision !== undefined) {
    return refusedInTenant(params.group.subjectDecision, params.group.subjectEvidence);
  }
  const { actor } = params.group;
  if (actor === undefined) {
    return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
  }
  const gateScope = gateScopeOf(params.gate.legalEntityScope, params.scope);
  if (gateScope.refusal !== undefined) {
    // A workload subject leaves no v2 evidence row (O29, O73); a person's refused company is evidenced in the tenant.
    const decision = denialOf([gateScope.refusal]);
    return isWorkloadPrincipalKind(actor.kind) ? { decision } : refusedInTenant(decision, actor);
  }
  if (isWorkloadPrincipalKind(actor.kind)) {
    return { decision: delegatedWorkloadDecision(params.gate, params.group, params.scope) };
  }
  const preamble = params.preambles.get(gateScopeKeyOf(gateScope));
  if (preamble?.decision !== undefined) {
    return { decision: preamble.decision };
  }
  if (preamble?.scopeId === undefined) {
    return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
  }
  const { accessDeclaration } = params.gate.carrier;
  const entry: BatchedGate = {
    actor,
    capability: evidenceCapabilityOf(accessDeclaration),
    delegation: delegationOf(params.group.calledBy),
    gate: params.gate,
    index: params.index,
    legalEntityId: gateScope.legalEntityId,
    mode: params.gate.mode ?? DEFAULT_MODE,
    scopeId: preamble.scopeId,
  };
  // The subject and its scope are known, so every answer from here on leaves its row (D6 step 5).
  const carrier = delegatedCarrierOf(params.gate.carrier, params.group.calledBy);
  if ('refusal' in carrier) {
    return { decision: carrier.refusal, evidenced: entry };
  }
  if (carrier.declared.subject === 'workload') {
    return { decision: seamRefusal(WORKLOAD_ONLY), evidenced: entry };
  }
  if (accessDeclaration === undefined && carrier.declared.subject === 'rights') {
    return { decision: seamRefusal(DECLARATION_MISSING), evidenced: entry };
  }
  if (carrier.declared.subject === 'identity') {
    return { decision: seamAdmission(ALLOW_ACTOR_IDENTITY), evidenced: entry };
  }
  return { entry };
};

/**
 * The seam half of one batched entry. Every rule here is a rule `decide` applies to a single request: the carrier,
 * the workload classification, the entrypoint's own scope, then the scope read of that scope. The ORDER is not the
 * single path's. A batch reads the workload registry and the company's ownership once for the whole group, before any
 * entry is judged, so an entry refused by more than one rule can name a different one than `decide` would: a request
 * naming another tenant's company while the registry is unreadable answers `unavailable.identity` here, where a
 * single `decide` answers `deny.scope_mismatch` (it refuses on the scope before it reads the registry). Both refuse,
 * and every path fails closed; only which rule is reported differs.
 */
const prepareEntry = (params: {
  readonly actor: GateActor;
  /** The workload names a company the tenant does not own, read once for the batch (O66, O88). */
  readonly companyOwnershipRefusal: AccessDecision | undefined;
  readonly gate: GateInput;
  readonly index: number;
  readonly preambles: ReadonlyMap<string, GatePreamble>;
  readonly scope: OperationalScope;
  /** The registered companies of this actor, read with its keys once for the whole batch (D6). */
  readonly workloadCompanyIds: ReadonlySet<LegalEntityId>;
  /** The active workload keys of this actor in this scope, read once for the whole batch (O73). */
  readonly workloadKeys: ReadonlySet<string>;
  /** The registry could not be read; only a workload-marked entry is then UNAVAILABLE (O48, O73). */
  readonly workloadRegistryUnavailable: boolean;
}): GatePrepared => {
  const { accessDeclaration, accessWorkload } = params.gate.carrier;
  if (isWorkloadPrincipalKind(params.actor.kind)) {
    // The workload path admits only a carrier that declares it, and only when the registry holds an
    // active binding for one of its keys; a declaration never admits a workload (O67-Q4, O73).
    if (accessWorkload === undefined) {
      // A declaration-only entry refuses a workload by its carrier alone, so an unreadable registry
      // never turns it into 503 where a single `decide` answers the same refusal (R5a-5). An `admin`
      // declaration is structural admission for people only, so a workload is refused as an agent (O81).
      return { decision: denialOf([{ code: workloadOnDeclarationCode(accessDeclaration) }]) };
    }
    if (params.workloadRegistryUnavailable) {
      return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
    }
    if (!admitsWorkload(accessWorkload, params.workloadKeys)) {
      return { decision: denialOf([{ code: WORKLOAD_UNBOUND }]) };
    }
    // A company the tenant does not own is refused first (O88); then the workload's own registration decides
    // whether it may act in the company this entry names (D6).
    if (params.companyOwnershipRefusal !== undefined) {
      return { decision: params.companyOwnershipRefusal };
    }
    const companyRefusal = workloadCompanyRefusalOf(params.scope, params.workloadCompanyIds);
    return companyRefusal === undefined
      ? { decision: admittedWorkloadDecision(params.gate, accessWorkload.workloads, params.workloadKeys) }
      : { decision: companyRefusal };
  }
  if (accessDeclaration === undefined) {
    // A human or agent reached a workload carrier: a v2 decision never admits one (O59, O67-Q4).
    return { decision: seamRefusal(WORKLOAD_ONLY) };
  }
  const gateScope = gateScopeOf(params.gate.legalEntityScope, params.scope);
  if (gateScope.refusal !== undefined) {
    return { decision: denialOf([gateScope.refusal]) };
  }
  const preamble = params.preambles.get(gateScopeKeyOf(gateScope));
  if (preamble?.decision !== undefined) {
    return { decision: preamble.decision };
  }
  if (preamble?.scopeId === undefined) {
    return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
  }
  return {
    entry: {
      actor: params.actor,
      capability: capabilityPolicyOf(accessDeclaration),
      gate: params.gate,
      index: params.index,
      legalEntityId: gateScope.legalEntityId,
      mode: params.gate.mode ?? DEFAULT_MODE,
      scopeId: preamble.scopeId,
    },
  };
};

/** What one decision's evidence row is built from. */
interface EvidenceParams {
  readonly actor: EvidenceSubject;
  readonly capability: ReturnType<typeof capabilityPolicyOf>;
  readonly decision: AccessDecision;
  /** The calling module of a delegated request; its evidence is always recorded (D6). */
  readonly delegation?: AccessDecisionDelegation | undefined;
  readonly entry: {
    readonly mode: AccessDecisionRequest['mode'];
    readonly onBehalfOfPrincipalId?: PrincipalId;
    readonly scope: OperationalScope;
    readonly scopeId: AccessScopeId;
    readonly target?: GateInput['target'];
  };
  readonly now: Date;
}

/** The evidence row one decision must leave behind, or none when the decision needs no row. */
const evidenceEntryOf = (params: EvidenceParams): AccessDecisionLogEntry | undefined => {
  const { actor, capability, decision, delegation, entry, now } = params;
  const evidence =
    delegation === undefined ? shouldRecordDecision(decision, capability) : shouldRecordDelegatedDecision(decision);
  if (!evidence) {
    return undefined;
  }
  return withOptional(
    withOptional(
      withOptional(
        withOptional(
          {
            actor: actorContextOf(actor),
            capability,
            decidedAt: now,
            mode: entry.mode,
            outcome: decision.outcome,
            reasons: decision.reasons,
            scope: entry.scope,
            scopeId: entry.scopeId,
          },
          'admissionDeadline',
          decision.admissionDeadline,
        ),
        'delegation',
        delegation,
      ),
      'onBehalfOfPrincipalId',
      entry.onBehalfOfPrincipalId,
    ),
    'target',
    entry.target?.recordKey,
  );
};

/** The evidence of one batched request; a refusal decided before the engine writes none. */
const evidenceOfOne = (params: {
  readonly answers: ReadonlyMap<number, AccessDecision>;
  readonly index: number;
  readonly one: GateInput;
  readonly reached: ReadonlyMap<number, EvidencedGate>;
}): { readonly decision: AccessDecision; readonly evidence?: EvidenceParams } => {
  const decision = params.answers.get(params.index) ?? seamUnavailable(IDENTITY_UNAVAILABLE);
  const entry = params.reached.get(params.index);
  return entry === undefined
    ? { decision }
    : {
        decision,
        evidence: {
          actor: entry.actor,
          capability: entry.capability,
          decision,
          delegation: entry.delegation,
          entry: withOptional(
            withOptional(
              { mode: entry.mode, scope: params.one.scope, scopeId: entry.scopeId },
              'onBehalfOfPrincipalId',
              params.one.onBehalfOfPrincipalId,
            ),
            'target',
            params.one.target,
          ),
          now: params.one.now,
        },
      };
};

/**
 * What one LIST of a batch answers once its evidence row (if it owes one) is kept: `keep` builds the answer from the
 * decision the row was kept for, exactly as `list` does after `recordDecision`.
 */
interface SettledList {
  readonly answered: { readonly decision: AccessDecision; readonly evidence?: EvidenceParams };
  readonly keep: (recorded: AccessDecision) => ListAccessResolution;
}

/** One LIST of a batch that reaches the engine, with everything its evidence row needs afterwards. */
interface EngineList {
  readonly actor: GateActor;
  readonly capability: DecisionCapabilityPolicy;
  readonly delegation?: AccessDecisionDelegation | undefined;
  readonly index: number;
  readonly legalEntityId?: LegalEntityId | undefined;
  readonly one: ListGateInput;
  readonly scopeId: AccessScopeId;
}

/** The engine's answers to one request scope's LISTs, each with the evidence row `list` writes for it. */
const engineListsSettled = (
  entries: readonly EngineList[],
  listings: readonly ListAccessResolution[],
): readonly (readonly [number, SettledList])[] =>
  entries.map((entry, position) => {
    const listing = listings[position] ?? { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
    return [
      entry.index,
      {
        answered: {
          decision: listing.decision,
          evidence: {
            actor: entry.actor,
            capability: entry.capability,
            decision: listing.decision,
            delegation: entry.delegation,
            entry: { mode: DEFAULT_MODE, scope: entry.one.scope, scopeId: entry.scopeId },
            now: entry.one.now,
          },
        },
        keep: (recorded: AccessDecision) => (recorded === listing.decision ? listing : { decision: recorded }),
      },
    ] as const;
  });

/**
 * One instance per process, built once from its ports: every call carries its own trusted
 * `OperationalScope` (O66), and no method asks the caller for a collaborator.
 */
type ExactGatewayCarrierInput = Pick<GateInput, 'carrier' | 'legalEntityScope' | 'scope'>;
const privacyDispatchCarrierMatches = (input: ExactGatewayCarrierInput): boolean => {
  const privacy = readVerifiedGatewayPrivacyDispatch(input.scope);
  if (privacy === undefined) {
    return true;
  }
  const operation = privacy.target;
  return (
    input.scope.tenantId === privacy.tenantId &&
    input.scope.principalId === privacy.principalId &&
    input.scope.legalEntityId === privacy.governanceLegalEntityId &&
    input.carrier.accessDeclaration?.key === operation.declarationKey &&
    input.carrier.entrypoint?.entrypointKey === operation.entrypointKey &&
    input.carrier.schemaVersion === operation.schemaVersion &&
    input.legalEntityScope === operation.legalEntityScope
  );
};

const organizationGovernanceCarrierMatches = (input: ExactGatewayCarrierInput): boolean => {
  const read = readVerifiedGatewayOrganizationGovernanceRead(input.scope);
  if (read === undefined) {
    return true;
  }
  const operation = read.target;
  return (
    input.scope.tenantId === read.tenantId &&
    input.scope.principalId === read.principalId &&
    input.scope.legalEntityId === read.governanceLegalEntityId &&
    input.carrier.accessDeclaration?.key === operation.declarationKey &&
    input.carrier.entrypoint?.entrypointKey === operation.entrypointKey &&
    input.carrier.schemaVersion === operation.schemaVersion &&
    input.legalEntityScope === operation.legalEntityScope
  );
};
const hasFiniteGatewayReadOrDispatch = (scope: OperationalScope): boolean =>
  readVerifiedGatewayPrivacyDispatch(scope) !== undefined ||
  readVerifiedGatewayOrganizationGovernanceRead(scope) !== undefined;

const finiteWorkloadCarrierMatches = (input: ExactGatewayCarrierInput): boolean => {
  const workload = readVerifiedGatewayWorkload(input.scope);
  if (workload === undefined) {
    return true;
  }
  return (
    (workload.organizationProcessingRead !== undefined) === (input.carrier.accessWorkload?.requestPurpose !== undefined)
  );
};

const registeredRouteCarrierMatches = (input: ExactGatewayCarrierInput): boolean => {
  const routeScope = readVerifiedGatewayRouteScope(input.scope);
  if (
    routeScope?.nativeReadReceiver !== undefined &&
    (input.carrier.accessDeclaration?.kind !== 'read' ||
      input.carrier.accessWorkload?.workloads.some((key) => key === routeScope.nativeReadReceiver?.workloadKey) !==
        true)
  ) {
    return false;
  }
  if (
    routeScope !== undefined &&
    (routeScope.tenantId !== input.scope.tenantId ||
      routeScope.principalId !== input.scope.principalId ||
      routeScope.legalEntityId !== input.scope.legalEntityId ||
      !routeScope.operations.some(
        (operation) =>
          operation.entrypointKey === input.carrier.entrypoint?.entrypointKey &&
          operation.schemaVersion === input.carrier.schemaVersion,
      ))
  ) {
    return false;
  }
  return true;
};

const registeredWorkloadCarrierMatches = (input: ExactGatewayCarrierInput): boolean => {
  if (
    !privacyDispatchCarrierMatches(input) ||
    !organizationGovernanceCarrierMatches(input) ||
    !finiteWorkloadCarrierMatches(input) ||
    !registeredRouteCarrierMatches(input)
  ) {
    return false;
  }
  const workload = readVerifiedGatewayWorkload(input.scope);
  return (
    workload === undefined ||
    (input.carrier.accessDeclaration?.key === workload.declarationKey &&
      input.carrier.entrypoint?.entrypointKey === workload.entrypointKey &&
      input.carrier.schemaVersion === workload.schemaVersion &&
      input.legalEntityScope === workload.legalEntityScope &&
      input.scope.legalEntityId === workload.legalEntityId &&
      input.carrier.accessWorkload?.workloads.some((key) => key === workload.workloadKey) === true)
  );
};

/** One read answered once per distinct key; the first caller's answer (or failure) is every later caller's. */
const sharedPerKey = <Key, A, E>(keyOf: (key: Key) => string, read: (key: Key) => Effect.Effect<A, E>) => {
  const answered = new Map<string, Effect.Effect<A, E>>();
  return (key: Key): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      const id = keyOf(key);
      const known = answered.get(id);
      if (known !== undefined) {
        return known;
      }
      return Effect.cached(read(key)).pipe(
        Effect.flatMap((once) => {
          answered.set(id, once);
          return once;
        }),
      );
    });
};

type ScopeRead = DecisionAuthorityPort['readScope'];

/** Scope reads answered once per distinct question; a resolved checked read answers the unchecked one. */
const companyCheckedScopeReads = (read: ScopeRead): ScopeRead =>
  checkedScopeAnswersUnchecked(
    sharedPerKey((query: Parameters<ScopeRead>[0]) => scopeReadKey(query, query.checkedCompany ?? ''), read),
  );

/**
 * The same ports, reading each acting principal's kind and each gate scope once: what the LISTs of one `listMany` call
 * ask about one subject in one request scope at one instant. Built per call and dropped with it, never shared. A read
 * through a caller's transaction (a joined port, or a kind read naming the transaction) is never shared at all.
 */
const sharedPreambleReads = (ports: AccessDecisionPorts): AccessDecisionPorts => {
  const readKind = sharedPerKey(
    (query: Parameters<AccessDecisionPorts['principalKinds']['readKind']>[0]) =>
      [query.tenantId, query.principalId, scopeKeyOf(query.scope)].join('\u0000'),
    (query) => ports.principalKinds.readKind(query),
  );
  const authorities = new Map<string, ReturnType<AccessDecisionPorts['authorityFor']>>();
  return {
    ...ports,
    authorityFor: (scope) => {
      const key = scopeKeyOf(scope);
      const known = authorities.get(key);
      if (known !== undefined) {
        return known;
      }
      const port = ports.authorityFor(scope);
      if (port.readsThroughCallerTransaction === true) {
        // A read through a caller's transaction is that caller's own, never shared.
        authorities.set(key, port);
        return port;
      }
      const shared = {
        ...port,
        readCompanyOwnership: sharedPerKey(
          (query: Parameters<typeof port.readCompanyOwnership>[0]) =>
            [query.tenantId, query.legalEntityId].join('\u0000'),
          (query) => port.readCompanyOwnership(query),
        ),
        readScope: companyCheckedScopeReads(port.readScope),
      };
      authorities.set(key, shared);
      return shared;
    },
    principalKinds: {
      ...ports.principalKinds,
      // A read through a caller's transaction is that caller's own, never shared.
      readKind: (query, transaction) =>
        transaction === undefined ? readKind(query) : ports.principalKinds.readKind(query, transaction),
    },
  };
};

export const makeAccessDecisionService = (
  ports: AccessDecisionPorts,
  /** The ports of one `listMany` call already share its preamble reads. */
  preambleReadsShared = false,
): AccessDecisionService => {
  const resolveGateScope = Effect.fn('AccessDecisionGate.resolveScope')(function* resolveGateScopeEffect(
    scope: OperationalScope,
    legalEntityId: LegalEntityId | undefined,
    holders: readonly Holder[],
    checkedCompany?: LegalEntityId,
  ) {
    // A tenant-context request that names a company resolves only when the company is the asked tenant's own: the same
    // scope read answers it, so the check costs no statement and no transaction of its own (O66, O88).
    const read = yield* Effect.option(
      ports
        .authorityFor(scope)
        .readScope(
          scopeQueryOf(scope, legalEntityId, holders, legalEntityId === undefined ? checkedCompany : undefined),
        ),
    );
    if (Option.isNone(read)) {
      return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
    }
    const resolved = Option.getOrUndefined(read.value);
    return resolved === undefined
      ? { decision: seamRefusal('deny.scope_mismatch') }
      : { scopeId: AccessScopeIdSchema.make(resolved.scopeId) };
  });

  /**
   * The tenant scope a refusal's evidence row is written in. It only names the row's scope: when the subject
   * holds no resolvable tenant scope, or the read is unavailable, the refusal stands and writes no row.
   */
  const refusalScopeOf = (scope: OperationalScope, holders: readonly Holder[]) =>
    resolveGateScope(scope, undefined, holders).pipe(Effect.map((read) => read.scopeId));

  /**
   * A workload subject of a module call is decided exactly as a direct workload call is: by its registered binding,
   * never by a membership or a v2 grant, and it leaves no v2 evidence row, because a workload is never a v2 subject
   * (O29, O73). Every company check still holds — a company carrier never runs without one, never in another tenant's
   * company (O88), and a workload acts only in a company its owner registered it for, whichever company the calling
   * module names (D6) — and an `admin` declaration refuses a machine here exactly as the direct path does (O81).
   */
  const delegatedWorkloadSubjectOf = Effect.fn('AccessDecisionGate.delegatedWorkloadSubject')(
    function* delegatedWorkloadSubjectEffect(
      input: Pick<GateInput, 'carrier' | 'mode' | 'scope'>,
      calledBy: VerifiedGatewayActor,
      actor: GateActor,
      gateScope: GateScope,
    ) {
      if (gateScope.refusal !== undefined) {
        return { decision: denialOf([gateScope.refusal]) };
      }
      const carrier = delegatedWorkloadCarrierOf(input, calledBy);
      if ('refusal' in carrier) {
        return { decision: carrier.refusal };
      }
      // A company the tenant does not own is refused whatever the binding or the registration say (O88).
      const ownership = yield* companyOwnershipRefusalOf(ports.authorityFor(input.scope), input.scope);
      if (ownership !== undefined) {
        return { decision: ownership };
      }
      // The keys and the registered companies are one consistent read, made on every decision and never cached:
      // a binding or registration revoked at any moment either admits nothing or names no company (D6, O73).
      const authority = yield* Effect.option(
        (ports.workloadBindings ?? FAIL_CLOSED_WORKLOADS).readWorkloadAuthority(workloadQueryOf(input.scope, actor)),
      );
      if (Option.isNone(authority)) {
        return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
      }
      if (!admitsSubjectWorkload(carrier.declared, authority.value.workloadKeys)) {
        return { decision: seamRefusal(ACTOR_SUBJECT_INVALID) };
      }
      // The calling module chose the company; the workload's own registration decides whether it may act there.
      const companyRefusal = workloadCompanyRefusalOf(input.scope, authority.value.activeCompanyIds);
      return companyRefusal === undefined
        ? {
            decision: admittedWorkloadDecision(
              input,
              carrier.declared.subjectWorkloads ?? [],
              authority.value.workloadKeys,
              carrier.declared.subject === 'workload' ? ALLOW_WORKLOAD : ALLOW_ACTOR_IDENTITY,
            ),
            workloadAdmitted: true as const,
          }
        : { decision: companyRefusal };
    },
  );

  /**
   * A call made by a verified calling module (D6). The subject and its scope are resolved first, so the
   * carrier's refusals are decided for a known subject and leave an evidence row (D6 step 5). Then the
   * carrier's `subject` says whether the subject's rights are decided (`rights`) or the subject is
   * admitted on its identity alone (`identity`).
   */
  const delegatedPreambleOf = Effect.fn('AccessDecisionGate.delegatedPreamble')(function* delegatedPreambleEffect(
    input: {
      readonly carrier: GateInput['carrier'];
      readonly legalEntityScope: GateInput['legalEntityScope'];
      readonly mode?: GateMode;
      readonly scope: OperationalScope;
    },
    calledBy: VerifiedGatewayActor,
  ) {
    const delegation = delegationOf(calledBy);
    const subject = yield* resolveGateActor(ports.principalKinds, input.scope, { admitWorkloads: true });
    if (subject.unavailable === true) {
      return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
    }
    const { actor } = subject;
    if (actor === undefined) {
      // An agent, or a principal with no kind, is never the subject of a module call. Its refusal is evidence
      // naming the delegate (D6 step 5), recorded under the subject's principal when its tenant scope resolves.
      const principalId = PrincipalIdSchema.make(input.scope.principalId);
      const decision = seamRefusal(ACTOR_SUBJECT_INVALID);
      const scopeId = yield* refusalScopeOf(input.scope, memberHoldersOf({ principalId }));
      return scopeId === undefined
        ? { decision }
        : { answer: { actor: { principalId }, decision, delegation, scopeId } };
    }
    const gateScope = gateScopeOf(input.legalEntityScope, input.scope);
    if (isWorkloadPrincipalKind(actor.kind)) {
      return yield* delegatedWorkloadSubjectOf(input, calledBy, actor, gateScope);
    }
    if (gateScope.refusal !== undefined) {
      // A refused company is evidenced in the tenant scope, the one scope a company-less request is decided in.
      const decision = denialOf([gateScope.refusal]);
      const scopeId = yield* refusalScopeOf(input.scope, memberHoldersOf(actor));
      return scopeId === undefined ? { decision } : { answer: { actor, decision, delegation, scopeId } };
    }
    const resolved = yield* resolveGateScope(
      input.scope,
      gateScope.legalEntityId,
      memberHoldersOf(actor),
      gateScope.checkedCompany,
    );
    if (resolved.decision !== undefined) {
      return { decision: resolved.decision };
    }
    const { scopeId } = resolved;
    if (scopeId === undefined) {
      return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
    }
    const carrier = delegatedCarrierOf(input.carrier, calledBy);
    if ('refusal' in carrier) {
      return { answer: { actor, decision: carrier.refusal, delegation, scopeId } };
    }
    if (carrier.declared.subject === 'workload') {
      return { answer: { actor, decision: seamRefusal(WORKLOAD_ONLY), delegation, scopeId } };
    }
    if (input.carrier.accessDeclaration === undefined && carrier.declared.subject === 'rights') {
      return { answer: { actor, decision: seamRefusal(DECLARATION_MISSING), delegation, scopeId } };
    }
    if (carrier.declared.subject === 'identity') {
      return {
        answer: {
          actor,
          decision: seamAdmission(ALLOW_ACTOR_IDENTITY),
          delegation,
          identityAdmitted: true as const,
          scopeId,
        },
      };
    }
    return { actor, delegation, legalEntityId: gateScope.legalEntityId, scopeId };
  });

  const preambleOf = Effect.fn('AccessDecisionGate.preamble')(function* preambleEffect(input: {
    readonly carrier: GateInput['carrier'];
    readonly legalEntityScope: GateInput['legalEntityScope'];
    readonly mode?: GateMode;
    readonly scope: OperationalScope;
  }) {
    if (!registeredWorkloadCarrierMatches(input)) {
      return { decision: seamRefusal(WORKLOAD_UNBOUND) };
    }
    const calledBy = readVerifiedGatewayActor(input.scope);
    if (calledBy !== undefined) {
      return yield* delegatedPreambleOf(input, calledBy);
    }
    const { accessDeclaration, accessWorkload } = input.carrier;
    if (accessDeclaration === undefined && accessWorkload === undefined) {
      // A protected entrypoint without any carrier never becomes an implicit allow (O62).
      return { decision: seamRefusal(DECLARATION_MISSING) };
    }
    const actorResolution = yield* resolveGateActor(ports.principalKinds, input.scope, {
      // A carrier is under enforcement here, so the seam resolves the actor's real kind and decides
      // the path itself: a workload is refused on a declaration carrier with the code that carrier
      // deserves (an `admin` declaration refuses it as an agent, O81), never before the seam sees it.
      admitWorkloads: true,
    });
    if (actorResolution.unavailable === true) {
      return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
    }
    if (actorResolution.refusal !== undefined) {
      return { decision: denialOf(actorResolution.refusal) };
    }
    const { actor } = actorResolution;
    if (actor === undefined) {
      return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
    }
    if (actorResolution.workload === true) {
      // A trusted workload is admitted by the owner of the capability it runs, never by a v2 grant
      // (O29, O59): the dual carrier routes by actor kind, so this branch is the workload path
      // (O67-Q4). The kind is not enough: Core must hold an active binding for one of the carrier's
      // declared workload keys, otherwise the workload is refused and never granted (O73).
      if (accessWorkload === undefined) {
        // An `admin` declaration admits people only (O81); every other declaration keeps O71's code.
        return { decision: denialOf([{ code: workloadOnDeclarationCode(accessDeclaration) }]) };
      }
      // The keys and the registered companies are one consistent read, made on every decision from the caller's own
      // transaction when it has one (O75): a revoked registration ends the company of an already-prepared Action
      // exactly as a revoked binding ends its key (D6).
      const authority = yield* Effect.option(
        (ports.workloadBindings ?? FAIL_CLOSED_WORKLOADS).readWorkloadAuthority(workloadQueryOf(input.scope, actor)),
      );
      if (Option.isNone(authority)) {
        return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
      }
      if (!admitsWorkload(accessWorkload, authority.value.workloadKeys)) {
        return { decision: denialOf([{ code: WORKLOAD_UNBOUND }]) };
      }
      // A workload never acts in another tenant's company, whatever its binding or its registration say.
      const ownership = yield* companyOwnershipRefusalOf(ports.authorityFor(input.scope), input.scope);
      if (ownership !== undefined) {
        return { decision: ownership };
      }
      // The registered companies came with the keys in the one read above, so a registration revoked at any
      // moment ends the company of an already-prepared Action exactly as a revoked binding ends its key (D6).
      const companyRefusal = workloadCompanyRefusalOf(input.scope, authority.value.activeCompanyIds);
      return companyRefusal === undefined
        ? {
            decision: admittedWorkloadDecision(input, accessWorkload.workloads, authority.value.workloadKeys),
            workloadAdmitted: true as const,
          }
        : { decision: companyRefusal };
    }
    if (accessDeclaration === undefined) {
      // A human or agent reached a workload carrier: a v2 decision never admits one (O59, O67-Q4).
      return { decision: seamRefusal(WORKLOAD_ONLY) };
    }
    const gateScope = gateScopeOf(input.legalEntityScope, input.scope);
    if (gateScope.refusal !== undefined) {
      return { decision: denialOf([gateScope.refusal]) };
    }
    const resolved = yield* resolveGateScope(
      input.scope,
      gateScope.legalEntityId,
      memberHoldersOf(actor),
      gateScope.checkedCompany,
    );
    if (resolved.decision !== undefined) {
      return { decision: resolved.decision };
    }
    return resolved.scopeId === undefined
      ? { decision: seamUnavailable(IDENTITY_UNAVAILABLE) }
      : { actor, legalEntityId: gateScope.legalEntityId, scopeId: resolved.scopeId };
  });

  /**
   * Records the evidence this decision must leave behind. A decision that cannot be recorded is not
   * taken: the caller gets a retryable UNAVAILABLE instead of an unrecorded sensitive act.
   */
  const recordDecision = Effect.fn('AccessDecisionGate.recordDecision')(function* recordDecisionEffect(
    params: EvidenceParams,
  ) {
    const entry = evidenceEntryOf(params);
    if (entry === undefined) {
      return params.decision;
    }
    const recorded = yield* Effect.option(ports.decisionLog.record(entry));
    return Option.isNone(recorded) ? seamUnavailable(EVIDENCE_UNAVAILABLE) : params.decision;
  });

  /**
   * One protected request: the carrier, the acting principal, the scope, then the one decision
   * function. Every seam refusal happens before the engine is asked and names its own reason.
   */
  const decidePrivacyDispatchTarget = Effect.fn('AccessDecisionGate.privacyDispatchTarget')(
    function* decidePrivacyDispatchTarget(
      input: GateInput,
      actor: GateActor,
      capability: DecisionCapabilityPolicy,
      access: NonNullable<RegisteredGatewayPrivacyDispatch['authority']>['targetAccess'],
    ) {
      if (access === 'tenant-unrestricted-list') {
        const listing = yield* resolveListAccess(ports.authorityFor(input.scope), ports.check, {
          actor: actorInputOf(input.scope, undefined, actor),
          capability,
          mode: 'run',
          now: input.now,
        });
        return listing.decision.outcome === 'ALLOWED' && listing.predicate?.groups.length !== 0
          ? seamRefusal(INSUFFICIENT_GRANT)
          : listing.decision;
      }
      if (access === 'tenant-scope') {
        return yield* decideAccess(ports.authorityFor(input.scope), ports.check, {
          actor: actorInputOf(input.scope, undefined, actor),
          now: input.now,
          request: { capability, mode: 'run' },
        });
      }
      return seamAdmission(ALLOW_ACTOR_IDENTITY);
    },
  );

  const decidePrivacyDispatchAuthority = Effect.fn('AccessDecisionGate.privacyDispatchAuthority')(
    function* decidePrivacyDispatchAuthority(
      input: GateInput,
      dispatch: NonNullable<ReturnType<typeof readVerifiedGatewayPrivacyDispatch>>,
      actor: GateActor,
      calledBy: VerifiedGatewayActor,
    ) {
      if (!registeredWorkloadCarrierMatches(input) || (input.mode !== undefined && input.mode !== 'run')) {
        return seamRefusal(ACTOR_SUBJECT_INVALID);
      }
      const carrier = delegatedCarrierOf(input.carrier, calledBy);
      if ('refusal' in carrier) {
        return carrier.refusal;
      }
      const liveness = ports.privacyDispatchLiveness;
      if (liveness === undefined) {
        return seamUnavailable(IDENTITY_UNAVAILABLE);
      }
      const current = yield* Effect.option(liveness.read(input.scope, dispatch));
      if (Option.isNone(current)) {
        return seamUnavailable(IDENTITY_UNAVAILABLE);
      }
      if (!current.value) {
        return seamRefusal(ACTOR_SUBJECT_INVALID);
      }
      // Recheck the same native Gov authority as the original dispatch, never a new Tenant Privacy grant.
      const governance = yield* decideAccess(ports.authorityFor(input.scope), ports.check, {
        actor: actorInputOf(input.scope, LegalEntityIdSchema.make(dispatch.governanceLegalEntityId), actor),
        now: input.now,
        request: {
          capability: {
            capabilityKey: CapabilityKeySchema.make(dispatch.authority.originCapabilityKey),
            kind: 'action',
            modes: ['run', 'propose', 'approve'],
            risk: 'critical',
            selectors: [],
          },
          mode: 'run',
        },
      });
      if (governance.outcome !== 'ALLOWED') {
        return governance;
      }
      const declaration = input.carrier.accessDeclaration;
      if (declaration === undefined) {
        return seamRefusal(DECLARATION_MISSING);
      }
      return yield* decidePrivacyDispatchTarget(
        input,
        actor,
        capabilityPolicyOf(declaration),
        dispatch.authority.targetAccess,
      );
    },
  );

  const decidePrivacyDispatch = Effect.fn('AccessDecisionGate.privacyDispatch')(function* decidePrivacyDispatch(
    input: GateInput,
  ) {
    const dispatch = readVerifiedGatewayPrivacyDispatch(input.scope);
    const calledBy = readVerifiedGatewayActor(input.scope);
    if (dispatch === undefined || calledBy === undefined) {
      return seamRefusal(ACTOR_SUBJECT_INVALID);
    }
    const subject = yield* resolveGateActor(ports.principalKinds, input.scope, { admitWorkloads: true });
    if (subject.unavailable === true) {
      return seamUnavailable(IDENTITY_UNAVAILABLE);
    }
    const { actor } = subject;
    if (actor === undefined || actor.kind !== 'human') {
      return seamRefusal(ACTOR_SUBJECT_INVALID);
    }
    const gateScope = gateScopeOf(input.legalEntityScope, input.scope);
    const resolved = yield* resolveGateScope(input.scope, gateScope.legalEntityId, memberHoldersOf(actor));
    if (resolved.scopeId === undefined) {
      return resolved.decision ?? seamUnavailable(IDENTITY_UNAVAILABLE);
    }
    const decision =
      gateScope.refusal === undefined
        ? yield* decidePrivacyDispatchAuthority(input, dispatch, actor, calledBy)
        : denialOf([gateScope.refusal]);
    return yield* recordDecision({
      actor,
      capability: evidenceCapabilityOf(input.carrier.accessDeclaration),
      decision,
      delegation: delegationOf(calledBy),
      entry: withOptional(
        withOptional(
          { mode: input.mode ?? 'run', scope: input.scope, scopeId: resolved.scopeId },
          'target',
          input.target,
        ),
        'onBehalfOfPrincipalId',
        input.onBehalfOfPrincipalId,
      ),
      now: input.now,
    });
  });

  const decideOrganizationGovernanceAuthority = Effect.fn('AccessDecisionGate.organizationGovernanceAuthority')(
    function* decideOrganizationGovernanceAuthority(
      input: GateInput,
      actor: GateActor,
      calledBy: VerifiedGatewayActor,
    ) {
      const read = readVerifiedGatewayOrganizationGovernanceRead(input.scope);
      if (
        read === undefined ||
        !organizationGovernanceCarrierMatches(input) ||
        (input.mode !== undefined && input.mode !== 'run')
      ) {
        return seamRefusal(ACTOR_SUBJECT_INVALID);
      }
      const delegated = delegatedCarrierOf(input.carrier, calledBy);
      if ('refusal' in delegated) {
        return delegated.refusal;
      }
      const declaration = input.carrier.accessDeclaration;
      if (declaration === undefined) {
        return seamRefusal(DECLARATION_MISSING);
      }
      return yield* decideAccess(ports.authorityFor(input.scope), ports.check, {
        actor: actorInputOf(input.scope, LegalEntityIdSchema.make(read.governanceLegalEntityId), actor),
        now: input.now,
        request: { capability: capabilityPolicyOf(declaration), mode: 'run' },
      });
    },
  );

  const decideOrganizationGovernanceRead = Effect.fn('AccessDecisionGate.organizationGovernanceRead')(
    function* decideOrganizationGovernanceRead(input: GateInput) {
      const calledBy = readVerifiedGatewayActor(input.scope);
      if (calledBy === undefined) {
        return seamRefusal(ACTOR_SUBJECT_INVALID);
      }
      const subject = yield* resolveGateActor(ports.principalKinds, input.scope, { admitWorkloads: true });
      if (subject.unavailable === true) {
        return seamUnavailable(IDENTITY_UNAVAILABLE);
      }
      const { actor } = subject;
      if (actor === undefined || actor.kind !== 'human') {
        return seamRefusal(ACTOR_SUBJECT_INVALID);
      }
      const gateScope = gateScopeOf(input.legalEntityScope, input.scope);
      const resolved = yield* resolveGateScope(input.scope, gateScope.legalEntityId, memberHoldersOf(actor));
      if (resolved.scopeId === undefined) {
        return resolved.decision ?? seamUnavailable(IDENTITY_UNAVAILABLE);
      }
      const decision =
        gateScope.refusal === undefined
          ? yield* decideOrganizationGovernanceAuthority(input, actor, calledBy)
          : denialOf([gateScope.refusal]);
      return yield* recordDecision({
        actor,
        capability: evidenceCapabilityOf(input.carrier.accessDeclaration),
        decision,
        delegation: delegationOf(calledBy),
        entry: withOptional(
          withOptional(
            { mode: input.mode ?? 'run', scope: input.scope, scopeId: resolved.scopeId },
            'target',
            input.target,
          ),
          'onBehalfOfPrincipalId',
          input.onBehalfOfPrincipalId,
        ),
        now: input.now,
      });
    },
  );

  const decide = Effect.fn('AccessDecisionGate.decide')(function* decideGate(input: GateInput) {
    if (readVerifiedGatewayOrganizationGovernanceRead(input.scope) !== undefined) {
      return yield* decideOrganizationGovernanceRead(input);
    }
    if (readVerifiedGatewayPrivacyDispatch(input.scope) !== undefined) {
      return yield* decidePrivacyDispatch(input);
    }
    const preamble: GatePreamble = yield* preambleOf(input);
    const declaration = input.carrier.accessDeclaration;
    const mode = input.mode ?? DEFAULT_MODE;
    if (preamble.answer !== undefined) {
      // A delegated answer the seam already took, a refusal or an identity admission, is evidence too: its
      // row names the subject and the calling module (D6 step 5).
      const { answer } = preamble;
      return yield* recordDecision({
        actor: answer.actor,
        capability: evidenceCapabilityOf(declaration),
        decision: answer.decision,
        delegation: answer.delegation,
        entry: withOptional(
          withOptional(
            { mode, scope: input.scope, scopeId: answer.scopeId },
            'onBehalfOfPrincipalId',
            input.onBehalfOfPrincipalId,
          ),
          'target',
          input.target,
        ),
        now: input.now,
      });
    }
    if (preamble.decision !== undefined || declaration === undefined) {
      return preamble.decision ?? seamRefusal(DECLARATION_MISSING);
    }
    const { actor, legalEntityId, scopeId } = preamble;
    if (actor === undefined || scopeId === undefined) {
      return seamUnavailable(IDENTITY_UNAVAILABLE);
    }
    const capability = capabilityPolicyOf(declaration);
    const request: AccessDecisionRequest = withOptional(
      withOptional(
        withOptional(withOptional({ capability, mode }, 'amount', input.amount), 'target', input.target),
        'parentRead',
        input.parentRead,
      ),
      'mode',
      mode,
    );
    const decision = yield* decideAccess(ports.authorityFor(input.scope), ports.check, {
      actor: actorInputOf(input.scope, legalEntityId, actor),
      now: input.now,
      request,
    });
    return yield* recordDecision({
      actor,
      capability,
      decision,
      delegation: preamble.delegation,
      entry: withOptional(
        withOptional({ mode, scope: input.scope, scopeId }, 'onBehalfOfPrincipalId', input.onBehalfOfPrincipalId),
        'target',
        input.target,
      ),
      now: input.now,
    });
  });

  /** A list, search or history page: the same authority question, answered as an owner predicate. */
  const list = Effect.fn('AccessDecisionGate.list')(function* listGate(input: ListGateInput) {
    if (hasFiniteGatewayReadOrDispatch(input.scope)) {
      const decision = yield* decide(input);
      return decision.outcome === 'ALLOWED' ? { decision, predicate: ALL_IN_SCOPE } : { decision };
    }
    const preamble: GatePreamble = yield* preambleOf(input);
    const declaration = input.carrier.accessDeclaration;
    if (preamble.workloadAdmitted === true) {
      // A bound workload on a workload-only list read sees the whole scope: it holds no v2 cell, so
      // the answer carries the explicit all-in-scope predicate a row-scoped read requires (O25, O73).
      return { decision: preamble.decision ?? seamAdmission(ALLOW_WORKLOAD), predicate: ALL_IN_SCOPE };
    }
    if (preamble.answer !== undefined) {
      // A delegated answer the seam already took is recorded as its own answer. An identity admission lists the
      // whole scope: the owner filters by the subject it acts for (D6).
      const { answer } = preamble;
      const decision = yield* recordDecision({
        actor: answer.actor,
        capability: evidenceCapabilityOf(declaration),
        decision: answer.decision,
        delegation: answer.delegation,
        entry: { mode: DEFAULT_MODE, scope: input.scope, scopeId: answer.scopeId },
        now: input.now,
      });
      return answer.identityAdmitted === true && decision === answer.decision
        ? { decision, predicate: ALL_IN_SCOPE }
        : { decision };
    }
    if (preamble.decision !== undefined || declaration === undefined) {
      return { decision: preamble.decision ?? seamRefusal(DECLARATION_MISSING) };
    }
    const { actor, legalEntityId, scopeId } = preamble;
    if (actor === undefined || scopeId === undefined) {
      return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
    }
    const capability = capabilityPolicyOf(declaration);
    const listing: ListAccessResolution = yield* resolveListAccess(ports.authorityFor(input.scope), ports.check, {
      actor: actorInputOf(input.scope, legalEntityId, actor),
      capability,
      mode: DEFAULT_MODE,
      now: input.now,
    });
    const decision = yield* recordDecision({
      actor,
      capability,
      decision: listing.decision,
      delegation: preamble.delegation,
      entry: { mode: DEFAULT_MODE, scope: input.scope, scopeId },
      now: input.now,
    });
    return decision === listing.decision ? listing : { decision };
  });

  /**
   * The companies a workload may select (D6, O73): a workload holds no v2 tuple and selects no company by kind, so it
   * selects only the companies registered for its active bindings, intersected with the tenant's own companies, and
   * none while it holds no active binding. The rule is the same standalone and as the subject of a module call, so the
   * company list the Shell resolves while issuing a module call never offers a company the decision would refuse.
   */
  const selectableWorkloadCompanies = Effect.fn('AccessDecisionGate.selectableWorkloadCompanies')(
    function* selectableWorkloadCompaniesEffect(scope: SelectableLegalEntitiesInput['scope'], actor: GateActor) {
      const authority = yield* Effect.option(
        (ports.workloadBindings ?? FAIL_CLOSED_WORKLOADS).readWorkloadAuthority(workloadQueryOf(scope, actor)),
      );
      if (Option.isNone(authority)) {
        return yield* accessDecisionUnavailable('The workload registry could not be read');
      }
      if (authority.value.workloadKeys.size === 0 || authority.value.activeCompanyIds.size === 0) {
        return [];
      }
      const companies = yield* Effect.option(ports.legalEntities.listCandidateIds(scope));
      if (Option.isNone(companies)) {
        return yield* accessDecisionUnavailable('The companies of this tenant could not be read');
      }
      return companies.value.filter((legalEntityId) => authority.value.activeCompanyIds.has(legalEntityId));
    },
  );

  /**
   * The companies this agent's connection may answer for: the row as it stands now (active, of this agent and this
   * operator, unexpired, at the carried consent) AND the one company whose scope the consent was granted in, exactly
   * as the decision path requires it (guarantee 3, O51(5)). A connection answers for at most that one company, so a
   * consent granted in one company can never widen a company list.
   */
  const agentConnectionCompanies = Effect.fn('AccessDecisionGate.agentConnectionCompanies')(
    function* agentConnectionCompaniesEffect(
      input: SelectableLegalEntitiesInput,
      actor: GateActor,
      connection: GateAgentConnection,
      candidates: readonly LegalEntityId[],
    ) {
      const authority = ports.authorityFor(input.scope);
      const read = yield* Effect.option(
        authority.readConnection({
          connectionId: connection.connectionId,
          tenantId: TenantIdSchema.make(input.scope.tenantId),
        }),
      );
      if (Option.isNone(read)) {
        return yield* accessDecisionUnavailable('The agent connection could not be read');
      }
      const row = Option.getOrUndefined(read.value);
      if (
        row === undefined ||
        row.status !== 'active' ||
        row.agentId !== input.scope.principalId ||
        row.principalId !== connection.operatorPrincipalId ||
        row.consentRevision !== connection.consentRevision ||
        row.deadline <= input.now
      ) {
        return [];
      }
      const holders = memberHoldersOf(actor);
      // The scope rows are read one company at a time and the search stops at the consent's own company: a connection
      // belongs to exactly one scope, so there is nothing to find after it.
      const isConsentedCompany = Effect.fn('AccessDecisionGate.isConsentedCompany')(function* isConsentedCompanyEffect(
        legalEntityId: LegalEntityId,
      ) {
        const scopeRead = yield* Effect.option(
          authority.readScope({ holders, legalEntityId, tenantId: TenantIdSchema.make(input.scope.tenantId) }),
        );
        if (Option.isNone(scopeRead)) {
          return yield* accessDecisionUnavailable('A company scope of this tenant could not be read');
        }
        return Option.exists(scopeRead.value, (resolved) => resolved.scopeId === row.scopeId);
      });
      const consented = yield* Effect.findFirst(candidates, isConsentedCompany);
      return Option.match(consented, { onNone: () => [], onSome: (legalEntityId) => [legalEntityId] });
    },
  );

  /**
   * The companies whose context this actor may select, proved in one engine snapshot (O28). A workload selects
   * exactly its registered companies on both of its paths (D6): a storefront API key reaches the one company the
   * operator declared, never the tenant's whole company list and never a company through a bare principal kind.
   * An agent selects only the one company its live connection was consented in (guarantee 3, O51(5)).
   */
  const selectableLegalEntities = Effect.fn('AccessDecisionGate.selectableLegalEntities')(
    function* selectableLegalEntitiesGate(input: SelectableLegalEntitiesInput) {
      // A workload selects a company through its registered binding, on its own request or as the subject of a
      // verified module call (D6); an unbound workload selects none (O73).
      const actorResolution = yield* resolveGateActor(ports.principalKinds, input.scope, { admitWorkloads: true });
      if (actorResolution.unavailable === true) {
        return yield* accessDecisionUnavailable('The acting principal could not be read');
      }
      const { actor } = actorResolution;
      if (actorResolution.refusal !== undefined || actor === undefined) {
        // A refusal names a principal kind that never selects a company: it sees none, not an error.
        return [];
      }
      if (actorResolution.workload === true) {
        return yield* selectableWorkloadCompanies(input.scope, actor);
      }
      const candidates = yield* Effect.option(ports.legalEntities.listCandidateIds(input.scope));
      if (Option.isNone(candidates)) {
        return yield* accessDecisionUnavailable('The companies of this tenant could not be read');
      }
      if (candidates.value.length === 0) {
        return candidates.value;
      }
      // An agent whose connection ended, lapsed or was consented again selects nothing on it, and one that still
      // holds answers only for the company its consent names.
      const asked =
        actor.agentConnection === undefined
          ? candidates.value
          : yield* agentConnectionCompanies(input, actor, actor.agentConnection, candidates.value);
      if (asked.length === 0) {
        return [];
      }
      // A person selects a company they may act in. An agent selects one only where the agent itself AND the operator
      // its connection names may act: the engine decides an agent on both sides, so neither stands in for the other.
      const subjects = memberHoldersOf(actor).map(holderSubjectOf);
      const answers = yield* Effect.option(
        ports.check.checkBulk(
          asked.flatMap((legalEntityId) =>
            subjects.map((subject) => ({
              permission: SELECT_PERMISSION,
              resource: {
                id: legalEntityObjectId(input.scope.tenantId, legalEntityId),
                type: objectTypeOf('legal_entity'),
              },
              subject,
            })),
          ),
        ),
      );
      if (Option.isNone(answers) || answers.value.length !== asked.length * subjects.length) {
        return yield* accessDecisionUnavailable('The authorization engine did not answer for every company');
      }
      const selectable: LegalEntityId[] = [];
      for (const [index, candidate] of asked.entries()) {
        const companyAnswers = answers.value.slice(index * subjects.length, (index + 1) * subjects.length);
        if (companyAnswers.some((answer) => answer.permissionship === 'error')) {
          return yield* accessDecisionUnavailable('The authorization engine could not answer for a company');
        }
        if (companyAnswers.every((answer) => answer.permissionship === 'has')) {
          selectable.push(candidate);
        }
      }
      return selectable;
    },
  );

  /**
   * The registry read of a batch whose subject is a workload, made once for the group: its active keys and its
   * registered companies in one consistent read, which each entry the keys admit then answers exactly as a single
   * call does (D6, O73). An unreadable read is carried as unavailable, never as "no keys" or "no company" (O48).
   */
  const delegatedWorkloadGroupOf = Effect.fn('AccessDecisionGate.delegatedWorkloadGroup')(
    function* delegatedWorkloadGroupEffect(scope: OperationalScope, actor: GateActor) {
      return workloadGroupOf(
        yield* Effect.option(
          (ports.workloadBindings ?? FAIL_CLOSED_WORKLOADS).readWorkloadAuthority(workloadQueryOf(scope, actor)),
        ),
      );
    },
  );

  /**
   * The actor gate of one group: one identity read answers every entry of the scope, so a page
   * never reads the same principal kind once per entry. The seam resolves the actor's real kind
   * whenever the group carries a carrier, and one registry read then answers every workload-marked
   * entry of the group; each entry then decides its own path and refusal code (O67-Q4, O73, O81).
   */
  const actorGateOf = Effect.fn('AccessDecisionGate.actorGate')(function* actorGateEffect(params: {
    readonly group: GateGroup;
    readonly input: readonly GateInput[];
    readonly scope: OperationalScope;
  }): Effect.fn.Return<GroupGate> {
    const calledBy = readVerifiedGatewayActor(params.scope);
    if (calledBy !== undefined) {
      // One subject for the whole batch; each entry then decides its own calling-module carrier (D6).
      const subject = yield* resolveGateActor(ports.principalKinds, params.scope, { admitWorkloads: true });
      if (subject.unavailable === true) {
        return { calledBy, subjectDecision: seamUnavailable(IDENTITY_UNAVAILABLE) };
      }
      const { actor } = subject;
      if (actor === undefined) {
        // An agent, or a principal with no kind, is never the subject of a module call. Every entry's refusal is
        // evidence naming the delegate, in the subject's tenant scope read once for the group (D6 step 5).
        const principalId = PrincipalIdSchema.make(params.scope.principalId);
        return {
          calledBy,
          refusalScopeId: yield* refusalScopeOf(params.scope, memberHoldersOf({ principalId })),
          subjectDecision: seamRefusal(ACTOR_SUBJECT_INVALID),
          subjectEvidence: { principalId },
        };
      }
      if (!isWorkloadPrincipalKind(actor.kind)) {
        // A refused company is evidenced in the tenant scope, read once for the group and only when one is refused.
        const refusesCompany = params.group.indexes.some((index) => {
          const one = params.input[index];
          return one !== undefined && gateScopeOf(one.legalEntityScope, params.scope).refusal !== undefined;
        });
        return refusesCompany
          ? { actor, calledBy, refusalScopeId: yield* refusalScopeOf(params.scope, memberHoldersOf(actor)) }
          : { actor, calledBy };
      }
      // A workload subject reads the registry once for the whole group, and only when an entry names workload keys.
      const namesWorkloads = params.group.indexes.some(
        (index) => params.input[index]?.carrier.accessActor?.subjectWorkloads !== undefined,
      );
      if (!namesWorkloads) {
        return { actor, calledBy, workloadKeys: NO_WORKLOADS, workloadRegistryUnavailable: false };
      }
      // The company's ownership is read once for the group, beside the one read that answers the subject's keys
      // and its registered companies (O66, O88, D6).
      const companyOwnershipRefusal = yield* companyOwnershipRefusalOf(ports.authorityFor(params.scope), params.scope);
      return {
        actor,
        calledBy,
        companyOwnershipRefusal,
        ...(yield* delegatedWorkloadGroupOf(params.scope, actor)),
      };
    }
    // A carrier that declares only `accessActor` never admits a module-less call, so it reads no identity (D6).
    const declared = params.group.indexes.some((index) => {
      const carrier = params.input[index]?.carrier;
      return carrier !== undefined && (carrier.accessDeclaration !== undefined || carrier.accessWorkload !== undefined);
    });
    if (!declared) {
      // Every entry is refused by its own carrier, so no identity question is asked at all.
      return {};
    }
    const hasWorkloadMarker = params.group.indexes.some(
      (index) => params.input[index]?.carrier.accessWorkload !== undefined,
    );
    const resolution = yield* resolveGateActor(ports.principalKinds, params.scope, {
      // A carrier is under enforcement, so the seam resolves the kind and decides the path itself: a
      // workload on a declaration carrier is refused with that carrier's own code (O81).
      admitWorkloads: true,
    });
    if (resolution.unavailable === true) {
      return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
    }
    if (resolution.refusal !== undefined) {
      return { decision: denialOf(resolution.refusal) };
    }
    const { actor } = resolution;
    if (actor === undefined) {
      return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
    }
    if (resolution.workload !== true || !hasWorkloadMarker) {
      // A person or agent has no registered workloads, and a group without a workload-marked entry
      // never consults the keys: the carrier routing refuses every workload entry by itself, so no
      // registry read is spent here (R5a-5).
      return {
        actor,
        workloadCompanyIds: NO_COMPANIES,
        workloadKeys: NO_WORKLOADS,
        workloadRegistryUnavailable: false,
      };
    }
    // One consistent read answers the group's keys and registered companies. An unreadable registry is UNAVAILABLE
    // for the workload-marked entries of this group only; a declaration-only entry still refuses a workload by its
    // carrier (R5a-5, O48, O73).
    const authority = yield* Effect.option(
      (ports.workloadBindings ?? FAIL_CLOSED_WORKLOADS).readWorkloadAuthority(workloadQueryOf(params.scope, actor)),
    );
    const group = workloadGroupOf(authority);
    if (group.workloadKeys.size === 0) {
      // No key of this group admits any workload, so no entry reaches the company at all (D6, O88).
      return { actor, ...group };
    }
    // The group's company is checked to be the tenant's once, beside its keys (O66, O88).
    const companyOwnershipRefusal = yield* companyOwnershipRefusalOf(ports.authorityFor(params.scope), params.scope);
    return { actor, companyOwnershipRefusal, ...group };
  });

  /** One scope read per distinct company context of a group, never one per entry (O66). */
  const scopeReadsOf = Effect.fn('AccessDecisionGate.scopeReads')(function* scopeReadsEffect(params: {
    readonly actor: GateActor | undefined;
    readonly gateScopes: readonly GateScope[];
    readonly scope: OperationalScope;
  }) {
    const { actor, scope } = params;
    // A workload holds no membership to read: its own path decides it by its binding alone (O73).
    if (actor === undefined || isWorkloadPrincipalKind(actor.kind)) {
      return new Map<string, GatePreamble>();
    }
    const holders = memberHoldersOf(actor);
    const distinct = new Map<string, GateScope>();
    for (const gateScope of params.gateScopes) {
      distinct.set(gateScopeKeyOf(gateScope), gateScope);
    }
    const entries = [...distinct.entries()];
    const reads = yield* Effect.forEach(
      entries,
      ([, gateScope]) => resolveGateScope(scope, gateScope.legalEntityId, holders, gateScope.checkedCompany),
      { concurrency: 2 },
    );
    const preambles = new Map<string, GatePreamble>();
    for (const [index, [key]] of entries.entries()) {
      const read = reads[index];
      if (read !== undefined) {
        preambles.set(key, read);
      }
    }
    return preambles;
  });

  /** One group's seam answers: the actor, the scope reads, then each entry's own refusal or batch. */
  const prepareGroup = Effect.fn('AccessDecisionGate.prepareGroup')(function* prepareGroupEffect(params: {
    readonly group: GateGroup;
    readonly input: readonly GateInput[];
  }) {
    const { group, input } = params;
    const { scope } = group;
    const gate = yield* actorGateOf({ group, input, scope });
    const gateScopes = group.indexes.flatMap((index) => {
      const one = input[index];
      if (one === undefined) {
        return [];
      }
      if (gate.calledBy !== undefined) {
        return [gateScopeOf(one.legalEntityScope, scope)];
      }
      return one.carrier.accessDeclaration === undefined ? [] : [gateScopeOf(one.legalEntityScope, scope)];
    });
    const preambles = yield* scopeReadsOf({ actor: gate.actor, gateScopes, scope });
    const prepared = group.indexes.map((index): GatePrepared => {
      const one = input[index];
      if (one === undefined) {
        return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
      }
      if (!registeredWorkloadCarrierMatches(one)) {
        return { decision: seamRefusal(WORKLOAD_UNBOUND) };
      }
      if (gate.calledBy !== undefined) {
        return prepareDelegatedEntry({
          gate: one,
          group: {
            actor: gate.actor,
            calledBy: gate.calledBy,
            companyOwnershipRefusal: gate.companyOwnershipRefusal,
            refusalScopeId: gate.refusalScopeId,
            subjectDecision: gate.subjectDecision,
            subjectEvidence: gate.subjectEvidence,
            workloadCompanyIds: gate.workloadCompanyIds,
            workloadKeys: gate.workloadKeys,
            workloadRegistryUnavailable: gate.workloadRegistryUnavailable,
          },
          index,
          preambles,
          scope,
        });
      }
      if (one.carrier.accessDeclaration === undefined && one.carrier.accessWorkload === undefined) {
        // A protected entrypoint without a non-delegated carrier never becomes an implicit allow (O62). It is
        // refused before any identity answer, exactly as `preambleOf` refuses it.
        return { decision: seamRefusal(DECLARATION_MISSING) };
      }
      return gate.actor === undefined
        ? { decision: gate.decision ?? seamUnavailable(IDENTITY_UNAVAILABLE) }
        : prepareEntry({
            actor: gate.actor,
            companyOwnershipRefusal: gate.companyOwnershipRefusal,
            gate: one,
            index,
            preambles,
            scope,
            workloadCompanyIds: gate.workloadCompanyIds ?? NO_COMPANIES,
            workloadKeys: gate.workloadKeys ?? NO_WORKLOADS,
            workloadRegistryUnavailable: gate.workloadRegistryUnavailable ?? false,
          });
    });
    const entries = prepared.flatMap(({ entry }) => (entry === undefined ? [] : [entry]));
    const evidence = prepared.flatMap(({ evidenced }) => (evidenced === undefined ? [] : [evidenced]));
    const decisions = new Map<number, AccessDecision>();
    for (const [position, item] of prepared.entries()) {
      const index = group.indexes[position];
      if (index !== undefined && item.decision !== undefined) {
        decisions.set(index, item.decision);
      }
    }
    return entries.length === 0 ? { decisions, evidence } : { batch: { entries, scope }, decisions, evidence };
  });

  /**
   * Every evidence row of one batch: through the batch writer, one transaction per request scope, when the
   * composition provides one; otherwise each row through the single writer. A decision whose row was not kept is not
   * taken: every decision of a scope whose rows failed becomes a retryable UNAVAILABLE, exactly as a failed single row.
   */
  const recordBatchEvidence = Effect.fn('AccessDecisionGate.recordBatchEvidence')(function* recordBatchEvidence(
    answered: readonly { readonly decision: AccessDecision; readonly evidence?: EvidenceParams }[],
  ) {
    const batchWriter = ports.decisionLogBatch;
    if (batchWriter === undefined) {
      return yield* Effect.forEach(
        answered,
        ({ decision, evidence }) => (evidence === undefined ? Effect.succeed(decision) : recordDecision(evidence)),
        { concurrency: 1 },
      );
    }
    const entries = answered.map(({ evidence }) => (evidence === undefined ? undefined : evidenceEntryOf(evidence)));
    const scopes = [...new Set(entries.flatMap((entry) => (entry === undefined ? [] : [entry.scope])))];
    // One write per request scope, one after another: each is one transaction on the shared pool.
    const written = yield* Effect.forEach(
      scopes,
      (scope) =>
        Effect.option(
          batchWriter.recordAll(entries.filter((entry): entry is AccessDecisionLogEntry => entry?.scope === scope)),
        ).pipe(Effect.map((outcome) => ({ kept: Option.isSome(outcome), scope }))),
      { concurrency: 1 },
    );
    const unrecorded = new Set(written.flatMap(({ kept, scope }) => (kept ? [] : [scope])));
    return answered.map(({ decision }, index) => {
      const entry = entries[index];
      return entry !== undefined && unrecorded.has(entry.scope) ? seamUnavailable(EVIDENCE_UNAVAILABLE) : decision;
    });
  });

  /**
   * Many protected requests, one answer each: navigation and search providers ask this once per
   * page. The actor, the scope and the intent are resolved once per distinct scope, and every
   * request's items travel in ONE engine snapshot (CUTOVER-PLAN §5.3 risk 6).
   */
  const decideManyBatch = Effect.fn('AccessDecisionGate.decideMany')(function* decideManyGate(
    input: readonly GateInput[],
  ) {
    const groups = gateGroupsOf(input);
    // Each group reads identity and scope through the pool: two at a time, never more of a small shared pool.
    const prepared = yield* Effect.forEach(groups, (group) => prepareGroup({ group, input }), { concurrency: 2 });
    const batches = prepared.flatMap(({ batch }) => (batch === undefined ? [] : [batch]));
    const decided = yield* decideAccessMany(
      ports.check,
      batches.map(({ entries, scope }) => ({
        authority: ports.authorityFor(scope),
        inputs: entries.map(({ actor, capability, gate, legalEntityId, mode }) => ({
          actor: actorInputOf(scope, legalEntityId, actor),
          now: gate.now,
          request: withOptional(
            withOptional(withOptional({ capability, mode }, 'amount', gate.amount), 'target', gate.target),
            'parentRead',
            gate.parentRead,
          ),
        })),
      })),
    );
    const answers = new Map<number, AccessDecision>(prepared.flatMap(({ decisions }) => [...decisions.entries()]));
    const reached = new Map<number, EvidencedGate>([
      ...batches.flatMap(({ entries }) => entries.map((entry) => [entry.index, entry] as const)),
      ...prepared.flatMap(({ evidence }) => evidence.map((entry) => [entry.index, entry] as const)),
    ]);
    for (const [groupIndex, batch] of batches.entries()) {
      const groupAnswers = decided[groupIndex] ?? [];
      for (const [entryIndex, entry] of batch.entries.entries()) {
        const decision = groupAnswers[entryIndex];
        if (decision !== undefined) {
          answers.set(entry.index, decision);
        }
      }
    }
    return yield* recordBatchEvidence(input.map((one, index) => evidenceOfOne({ answers, index, one, reached })));
  });

  const decideMany: AccessDecisionService['decideMany'] = (input) => {
    if (!input.some((one) => hasFiniteGatewayReadOrDispatch(one.scope))) {
      return decideManyBatch(input);
    }
    const ordinary = input.filter((one) => !hasFiniteGatewayReadOrDispatch(one.scope));
    return Effect.gen(function* decideMixedPrivacyDispatchBatch() {
      const [ordinaryAnswers, privacyAnswers] = yield* Effect.all(
        [
          decideManyBatch(ordinary),
          Effect.forEach(
            input.filter((one) => hasFiniteGatewayReadOrDispatch(one.scope)),
            (one) => decide(one),
            { concurrency: 4 },
          ),
        ],
        { concurrency: 2 },
      );
      let ordinaryIndex = 0;
      let privacyIndex = 0;
      return input.map((one) => {
        if (!hasFiniteGatewayReadOrDispatch(one.scope)) {
          const answer = ordinaryAnswers[ordinaryIndex];
          ordinaryIndex += 1;
          return answer ?? seamUnavailable(IDENTITY_UNAVAILABLE);
        }
        const answer = privacyAnswers[privacyIndex];
        privacyIndex += 1;
        return answer ?? seamUnavailable(IDENTITY_UNAVAILABLE);
      });
    });
  };
  /**
   * Many LISTs, one answer each, each exactly as `list` answers it alone: its own preamble (workload, delegated and
   * identity admissions unchanged), then every LIST that reaches the engine answered with the others of its request
   * scope from one cell read and one engine snapshot, and every evidence row written by request scope.
   */
  const listManyOwn = Effect.fn('AccessDecisionGate.listResolutions')(function* listResolutionsGate(
    input: readonly ListGateInput[],
  ) {
    const preambles: readonly GatePreamble[] = yield* Effect.forEach(input, (one) => preambleOf(one), {
      concurrency: 1,
    });
    const settled = new Map<number, SettledList>();
    const engine: EngineList[] = [];
    for (const [index, one] of input.entries()) {
      const preamble = preambles[index] ?? { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
      const declaration = one.carrier.accessDeclaration;
      if (preamble.workloadAdmitted === true) {
        const decision = preamble.decision ?? seamAdmission(ALLOW_WORKLOAD);
        settled.set(index, { answered: { decision }, keep: () => ({ decision, predicate: ALL_IN_SCOPE }) });
      } else if (preamble.answer !== undefined) {
        const { answer } = preamble;
        settled.set(index, {
          answered: {
            decision: answer.decision,
            evidence: {
              actor: answer.actor,
              capability: evidenceCapabilityOf(declaration),
              decision: answer.decision,
              delegation: answer.delegation,
              entry: { mode: DEFAULT_MODE, scope: one.scope, scopeId: answer.scopeId },
              now: one.now,
            },
          },
          keep: (recorded) =>
            answer.identityAdmitted === true && recorded === answer.decision
              ? { decision: recorded, predicate: ALL_IN_SCOPE }
              : { decision: recorded },
        });
      } else if (preamble.decision !== undefined || declaration === undefined) {
        const decision = preamble.decision ?? seamRefusal(DECLARATION_MISSING);
        settled.set(index, { answered: { decision }, keep: () => ({ decision }) });
      } else if (preamble.actor === undefined || preamble.scopeId === undefined) {
        const decision = seamUnavailable(IDENTITY_UNAVAILABLE);
        settled.set(index, { answered: { decision }, keep: () => ({ decision }) });
      } else {
        engine.push(
          withOptional(
            withOptional(
              {
                actor: preamble.actor,
                capability: capabilityPolicyOf(declaration),
                index,
                one,
                scopeId: preamble.scopeId,
              },
              'legalEntityId',
              preamble.legalEntityId,
            ),
            'delegation',
            preamble.delegation,
          ),
        );
      }
    }
    // One engine call per request scope (O66): a call never mixes two intent scopes in one read.
    const byScope = new Map<string, EngineList[]>();
    for (const entry of engine) {
      const key = scopeKeyOf(entry.one.scope);
      byScope.set(key, [...(byScope.get(key) ?? []), entry]);
    }
    const answeredByScope = yield* Effect.forEach(
      [...byScope.values()],
      (entries) => {
        const [first] = entries;
        if (first === undefined) {
          return Effect.succeed([]);
        }
        const { scope } = first.one;
        return resolveListAccessMany(
          ports.authorityFor(scope),
          ports.check,
          entries.map(({ actor, capability, legalEntityId, one }) => ({
            actor: actorInputOf(scope, legalEntityId, actor),
            capability,
            mode: DEFAULT_MODE,
            now: one.now,
          })),
        ).pipe(Effect.map((listings) => engineListsSettled(entries, listings)));
      },
      // One request scope after another, each one engine call over the shared pool.
      { concurrency: 1 },
    );
    for (const [index, settledEntry] of answeredByScope.flat()) {
      settled.set(index, settledEntry);
    }
    const ordered = input.map((_, index) => settled.get(index));
    const recorded = yield* recordBatchEvidence(
      ordered.map((one) => one?.answered ?? { decision: seamUnavailable(IDENTITY_UNAVAILABLE) }),
    );
    return ordered.map((one, index): ListAccessResolution => {
      const decision = recorded[index] ?? seamUnavailable(IDENTITY_UNAVAILABLE);
      return one === undefined ? { decision } : one.keep(decision);
    });
  });

  // Every LIST of one call asks the same subject's kind and scope at one instant: those reads are taken once per call.
  // A finite gateway read or Privacy dispatch has its own exact decision: a page holding one answers every LIST through
  // `list`, one at a time, exactly as `decideMany` hands those to `decide`.
  const listResolutions = (input: readonly ListGateInput[]): Effect.Effect<readonly ListAccessResolution[]> => {
    if (input.some((one) => hasFiniteGatewayReadOrDispatch(one.scope))) {
      return Effect.forEach(input, (one) => list(one), { concurrency: 1 });
    }
    return preambleReadsShared
      ? listManyOwn(input)
      : Effect.suspend(() => makeAccessDecisionService(sharedPreambleReads(ports), true).listResolutions(input));
  };

  /** The evidence row of one listed unit, exactly as `list` writes it; an unrecorded answer is no listing. */
  const recordListing = (params: {
    readonly entry: BatchedGate | EvidencedGate | undefined;
    readonly listing: ListAccessResolution;
    readonly unit: GateInput;
  }): Effect.Effect<ListAccessResolution> => {
    const { entry, listing, unit } = params;
    if (entry === undefined) {
      return Effect.succeed(listing);
    }
    return recordDecision({
      actor: entry.actor,
      capability: entry.capability,
      decision: listing.decision,
      delegation: entry.delegation,
      entry: { mode: DEFAULT_MODE, scope: unit.scope, scopeId: entry.scopeId },
      now: unit.now,
    }).pipe(Effect.map((decision) => (decision === listing.decision ? listing : { decision })));
  };

  /**
   * Many list units of ordinary request scopes. The seam half is the batched one `decideMany` uses
   * (one actor read per scope, one scope read per company context), the engine half is the engine's
   * own list path per unit over one shared engine snapshot, and the evidence rows follow in input
   * order under the batch-seam rule: a delegated subject that is an agent or has no kind
   * (`deny.actor_subject_invalid`) and a company-required unit without a selected company
   * (`deny.scope_mismatch`) leave no row where `list` writes one in the tenant scope; every other
   * answer is evidenced exactly as `list` evidences it, and an unrecordable one is UNAVAILABLE.
   */
  const listManyBatch = Effect.fn('AccessDecisionGate.listMany')(function* listManyGate(input: readonly GateInput[]) {
    const groups = gateGroupsOf(input);
    const prepared = yield* Effect.forEach(groups, (group) => prepareGroup({ group, input }), { concurrency: 4 });
    const units = prepared.flatMap(({ batch }) =>
      batch === undefined ? [] : batch.entries.map((entry) => ({ entry, scope: batch.scope })),
    );
    const snapshot = yield* openSharedCheckSnapshot(ports.check, units.length);
    const reads = yield* Semaphore.make(LIST_MANY_READ_CONCURRENCY);
    // Every unit runs at once on purpose: the shared snapshot is taken once every unit has asked or
    // finished, so a bound below the unit count would hold the snapshot forever. The intent reads,
    // the only remote work before the snapshot, are bounded by the read permits instead.
    const engineListings = yield* Effect.forEach(
      units,
      ({ entry, scope }, participant) =>
        resolveListAccess(boundedAuthority(ports.authorityFor(scope), reads), snapshot.portOf(participant), {
          actor: actorInputOf(scope, entry.legalEntityId, entry.actor),
          capability: entry.capability,
          mode: DEFAULT_MODE,
          now: entry.gate.now,
        }).pipe(Effect.ensuring(snapshot.finish(participant))),
      { concurrency: Math.max(units.length, 1) },
    );
    const listings = new Map<number, ListAccessResolution>(
      prepared.flatMap(({ decisions }) =>
        [...decisions.entries()].map(([index, decision]) => [index, seamListingOf(decision)] as const),
      ),
    );
    for (const [participant, { entry }] of units.entries()) {
      const listing = engineListings[participant];
      if (listing !== undefined) {
        listings.set(entry.index, listing);
      }
    }
    const reached = new Map<number, BatchedGate | EvidencedGate>([
      ...units.map(({ entry }) => [entry.index, entry] as const),
      ...prepared.flatMap(({ evidence }) => evidence.map((entry) => [entry.index, entry] as const)),
    ]);
    return yield* Effect.forEach(
      input,
      (unit, index) =>
        recordListing({
          entry: reached.get(index),
          listing: listings.get(index) ?? { decision: seamUnavailable(IDENTITY_UNAVAILABLE) },
          unit,
        }),
      { concurrency: 1 },
    );
  });

  /**
   * Many list units, one answer each in input order. A unit of a finite gateway read or dispatch scope
   * is answered by `list` itself, as `decideMany` answers it by `decide`; every other unit joins the
   * batch. Each answer is then classified against the dimensions its unit projects.
   */
  const listMany = Effect.fn('AccessDecisionGate.listManyUnits')(function* listManyUnits(
    input: readonly ListManyInput[],
  ) {
    const gates = input.map(listGateOf);
    const finite = gates.map((gate) => hasFiniteGatewayReadOrDispatch(gate.scope));
    const ordinary = gates.filter((_gate, index) => finite[index] !== true);
    const [ordinaryListings, finiteListings] = yield* Effect.all(
      [
        ordinary.length === 0 ? Effect.succeed([]) : listManyBatch(ordinary),
        Effect.forEach(
          gates.filter((_gate, index) => finite[index] === true),
          (gate) => list(gate),
          { concurrency: 4 },
        ),
      ],
      { concurrency: 2 },
    );
    const ordinaryQueue = [...ordinaryListings];
    const finiteQueue = [...finiteListings];
    return input.map((unit, index): UnitListAccess => {
      const listing = (finite[index] === true ? finiteQueue : ordinaryQueue).shift() ?? {
        decision: seamUnavailable(IDENTITY_UNAVAILABLE),
      };
      return unitListAccessOf(listing, unit.projectedDimensions);
    });
  });

  return {
    decide,
    decideMany,
    list,
    listMany,
    listResolutions,
    // The same seam over other ports (O75): a transaction-aware binding rebinds the gate to ports
    // that join the caller's transaction instead of opening a second connection.
    rebind: (nextPorts: AccessDecisionPorts) => makeAccessDecisionService(nextPorts),
    selectableLegalEntities,
  };
};

/**
 * The live seam the runtime swaps in for `ActionPermissionLive` + `ContextAccessLive`: the ports are
 * composed once here, so a caller never passes one (CUTOVER-PLAN §3.1 step 8).
 */
export const AccessDecisionLive: Layer.Layer<
  AccessDecisionGate,
  never,
  AccessDecisionLog | AccessIntent | AccessPrincipalKindSource | DecisionCheck | LegalEntityCandidates
> = Layer.effect(
  AccessDecisionGate,
  Effect.gen(function* accessDecisionLive() {
    const [intent, decisionLog, principalKinds, check, legalEntities] = yield* Effect.all(
      [AccessIntent, AccessDecisionLog, AccessPrincipalKindSource, DecisionCheck, LegalEntityCandidates] as const,
      { concurrency: 5 },
    );
    // The registry is resolved where it is provided, never required: a composition that only ever
    // decides human or agent requests is complete without one, and a workload then fails closed (O73).
    const workloadBindings = yield* Effect.serviceOption(AccessWorkloadBindingSource);
    // The batch writer is resolved where it is provided: a batch's rows then share one transaction per scope.
    const decisionLogBatch = yield* Effect.serviceOption(AccessDecisionLogBatch);
    const privacyDispatchLiveness = Option.getOrUndefined(yield* Effect.serviceOption(PrivacyDispatchLivenessSource));
    return makeAccessDecisionService(
      withOptional(
        withOptional(
          withOptional(
            {
              authorityFor: intent.authorityFor,
              check,
              decisionLog,
              legalEntities,
              principalKinds,
            },
            'privacyDispatchLiveness',
            privacyDispatchLiveness,
          ),
          'workloadBindings',
          Option.getOrUndefined(workloadBindings),
        ),
        'decisionLogBatch',
        Option.getOrUndefined(decisionLogBatch),
      ),
    );
  }),
);
