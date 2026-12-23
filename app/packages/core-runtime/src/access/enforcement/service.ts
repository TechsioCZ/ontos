import { PrivacyDispatchLivenessSource } from './privacy-dispatch-liveness.ts';
import { sealSelectedWorkloadDecision } from './workload-admission.ts';
import { Effect, Layer, Option } from 'effect';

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
import type { ActorContextInput } from '../decision/authority.ts';
import type { AccessDecision, AccessDecisionRequest, DecisionCapabilityPolicy } from '../decision/contract.ts';
import {
  DecisionCheck,
  checkAsOf,
  decideAccess,
  decideAccessMany,
  resolveListAccess,
  resolveListAccessMany,
} from '../decision/engine.ts';
import type { ListAccessResolution } from '../decision/engine.ts';
import type { ListAccessPredicate } from '../decision/list-access.ts';
import { accessDecisionUnavailable } from '../decision/errors.ts';
import { withOptional } from '../decision/optional.ts';
import {
  AccessScopeIdSchema,
  CapabilityKeySchema,
  LegalEntityIdSchema,
  PrincipalIdSchema,
  TenantIdSchema,
} from '../ids.ts';
import type { AccessScopeId, LegalEntityId, PrincipalId } from '../ids.ts';
import type { ActorContext, DecisionReason, Holder } from '../model.ts';
import { AccessPrincipalKindSource, gateActorOfKind, isWorkloadPrincipalKind, resolveGateActor } from './actor.ts';
import type { GateActor, GateActorResolution } from './actor.ts';
import { capabilityPolicyOf, gateScopeOf } from './capability.ts';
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
import { ALLOW_ACTOR_IDENTITY, seamAdmission, seamDenial, seamRefusal, seamUnavailable } from './decisions.ts';
import type { AccessDecisionDelegation, AccessDecisionLogEntry } from './decision-log.ts';
import { AccessDecisionLog, shouldRecordDecision, shouldRecordDelegatedDecision } from './decision-log.ts';
import { LegalEntityCandidates } from './legal-entities.ts';
import { unitListAccessOf } from './list-many.ts';
import type { ListManyInput, UnitListAccess } from './list-many.ts';
import { openSharedCheckSnapshot } from './shared-check-snapshot.ts';
import type { AccessWorkloadBindings } from './workload-port.ts';

export type { AccessDecisionPorts } from './contract.ts';

const HUMAN_SUBJECT = 'principal';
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
  readActiveWorkloadKeys: () => Effect.fail(accessDecisionUnavailable('This composition bound no workload registry')),
};
const ALLOW_WORKLOAD = 'allow.workload';

/** The subject an evidence row names: a refused subject may have no kind, so only its principal is carried. */
type EvidenceSubject = Pick<GateActor, 'principalId'>;

/** Everything one decision's evidence row is built from. */
interface EvidenceParams {
  readonly actor: EvidenceSubject;
  readonly capability: DecisionCapabilityPolicy;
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

/** The human actor of a request; v2 has exactly one actor kind in this wave (O46, O67-Q5). */
const actorContextOf = (actor: EvidenceSubject): ActorContext => ({
  _tag: 'Principal',
  principalId: actor.principalId,
});

const holderOf = (actor: EvidenceSubject): Holder => ({ _tag: 'Principal', principalId: actor.principalId });

/** No registered workloads: the set a person or an agent always has, and a denied workload gets. */
const NO_WORKLOADS: ReadonlySet<string> = new Set();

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
): boolean =>
  declared.workloads.some((key) => {
    // Resolution is intentionally disjoint from provider administration, even on a mis-enrolled key.
    if (
      (key === 'core.identity-resolver' && bound.has('core.identity-provider')) ||
      (key === 'core.identity-provider' && bound.has('core.identity-resolver'))
    ) {
      return false;
    }
    return bound.has(key);
  });

/**
 * Whether a workload subject may stand for a module call (D6 step 3, workload subject): the carrier's
 * `accessActor` names the workload keys allowed as subject, and the registry holds an active binding for one
 * of them in this scope. A carrier that names none admits no workload subject.
 */
const admitsSubjectWorkload = (declared: AccessActor, bound: ReadonlySet<string>): boolean =>
  declared.subjectWorkloads?.some((key) => bound.has(key)) === true;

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
 * The refusal of a workload subject of a module call on an `admin` declaration. The direct path refuses a
 * machine there (O81), so the delegated path does too, whatever the registry holds: a carrier's
 * `subjectWorkloads` never turns structural administration into something a machine runs.
 */
const workloadSubjectOnAdmin = (declaration: GateInput['carrier']['accessDeclaration']): AccessDecision | undefined =>
  declaration?.kind === 'admin' ? denialOf([{ code: AGENT_FORBIDDEN }]) : undefined;

/** The scope query names the holders whose membership it proves, in the one context this request resolved (O66). */
const scopeQueryOf = (
  scope: OperationalScope,
  legalEntityId: LegalEntityId | undefined,
  holders: readonly Holder[],
) => {
  const base = { holders, tenantId: TenantIdSchema.make(scope.tenantId) };
  return legalEntityId === undefined ? base : { ...base, legalEntityId };
};

/** A person's scope read proves the person's own membership. */
const memberHoldersOf = (actor: EvidenceSubject): readonly Holder[] => [holderOf(actor)];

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

/** The evidence row a decision must leave behind, or none when the decision is not evidence. */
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
  readonly decision?: AccessDecision | undefined;
  readonly subjectDecision?: AccessDecision | undefined;
  readonly workloadKeys?: ReadonlySet<string> | undefined;
  readonly workloadRegistryUnavailable?: boolean | undefined;
}

/** One entry before the engine: a refusal the seam already answers, or the request it must plan. */
interface GatePrepared {
  readonly decision?: AccessDecision;
  readonly entry?: BatchedGate;
  /** A delegated decision the seam took without the engine: its evidence row still follows (D6). */
  readonly evidenced?: BatchedGate;
}

/** The subject of one batch whose calls are delegated: the admitted person or workload, or why it is neither. */
interface DelegatedGroup {
  readonly actor?: GateActor | undefined;
  readonly calledBy: VerifiedGatewayActor;
  readonly subjectDecision?: AccessDecision | undefined;
  /** The active workload keys of a workload subject, read once for the group when an entry names some. */
  readonly workloadKeys?: ReadonlySet<string> | undefined;
  readonly workloadRegistryUnavailable?: boolean | undefined;
}

/**
 * The same workload subject rule as the single call: never an `admin` declaration (O81), then its carrier's
 * callers and named keys, a readable registry and one active binding, with no membership read and no v2
 * evidence row (O29, O73).
 */
const delegatedWorkloadDecision = (gate: GateInput, group: DelegatedGroup): AccessDecision => {
  const onAdmin = workloadSubjectOnAdmin(gate.carrier.accessDeclaration);
  if (onAdmin !== undefined) {
    return onAdmin;
  }
  const workloadCarrier = delegatedCarrierOf(gate.carrier, group.calledBy);
  if ('refusal' in workloadCarrier) {
    return workloadCarrier.refusal;
  }
  if (workloadCarrier.declared.subjectWorkloads === undefined) {
    return seamRefusal(ACTOR_SUBJECT_INVALID);
  }
  if (group.workloadRegistryUnavailable === true) {
    return seamUnavailable(IDENTITY_UNAVAILABLE);
  }
  return admitsSubjectWorkload(workloadCarrier.declared, group.workloadKeys ?? NO_WORKLOADS)
    ? admittedWorkloadDecision(
        gate,
        workloadCarrier.declared.subjectWorkloads,
        group.workloadKeys ?? NO_WORKLOADS,
        ALLOW_ACTOR_IDENTITY,
      )
    : seamRefusal(ACTOR_SUBJECT_INVALID);
};

/** One delegated entry of a batch, decided exactly as `preambleOf` decides a single delegated request. */
const prepareDelegatedEntry = (params: {
  readonly gate: GateInput;
  readonly group: DelegatedGroup;
  readonly index: number;
  readonly preambles: ReadonlyMap<string, GatePreamble>;
  readonly scope: OperationalScope;
}): GatePrepared => {
  if (params.group.subjectDecision !== undefined) {
    return { decision: params.group.subjectDecision };
  }
  const { actor } = params.group;
  if (actor === undefined) {
    return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
  }
  const gateScope = gateScopeOf(params.gate.legalEntityScope, params.scope);
  if (gateScope.refusal !== undefined) {
    return { decision: denialOf([gateScope.refusal]) };
  }
  if (isWorkloadPrincipalKind(actor.kind)) {
    return { decision: delegatedWorkloadDecision(params.gate, params.group) };
  }
  const preamble = params.preambles.get(gateScope.legalEntityId ?? '');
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
  if (accessDeclaration === undefined && carrier.declared.subject === 'rights') {
    return { decision: seamRefusal(DECLARATION_MISSING), evidenced: entry };
  }
  if (carrier.declared.subject === 'identity') {
    return { decision: seamAdmission(ALLOW_ACTOR_IDENTITY), evidenced: entry };
  }
  return { entry };
};

/**
 * The seam half of one batched entry. Every rule is the rule `decide` applies to a single request,
 * in the same order: the carrier, the workload classification, the entrypoint's own scope, then the
 * scope read of that scope.
 */
const prepareEntry = (params: {
  readonly actor: GateActor;
  readonly gate: GateInput;
  readonly index: number;
  readonly preambles: ReadonlyMap<string, GatePreamble>;
  readonly scope: OperationalScope;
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
    return admitsWorkload(accessWorkload, params.workloadKeys)
      ? { decision: admittedWorkloadDecision(params.gate, accessWorkload.workloads, params.workloadKeys) }
      : { decision: denialOf([{ code: WORKLOAD_UNBOUND }]) };
  }
  if (accessDeclaration === undefined) {
    // A human or agent reached a workload carrier: a v2 decision never admits one (O59, O67-Q4).
    return { decision: seamRefusal(WORKLOAD_ONLY) };
  }
  const gateScope = gateScopeOf(params.gate.legalEntityScope, params.scope);
  if (gateScope.refusal !== undefined) {
    return { decision: denialOf([gateScope.refusal]) };
  }
  const preamble = params.preambles.get(gateScope.legalEntityId ?? '');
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

const registeredWorkloadCarrierMatches = (input: ExactGatewayCarrierInput): boolean => {
  if (
    !privacyDispatchCarrierMatches(input) ||
    !organizationGovernanceCarrierMatches(input) ||
    !finiteWorkloadCarrierMatches(input)
  ) {
    return false;
  }
  const routeScope = readVerifiedGatewayRouteScope(input.scope);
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

const selectionRead = <A, E>(read: Effect.Effect<A, E>, reason: string) =>
  Effect.option(read).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(accessDecisionUnavailable(reason)),
        onSome: Effect.succeed,
      }),
    ),
  );

export const makeAccessDecisionService = (ports: AccessDecisionPorts): AccessDecisionService => {
  const resolveGateScope = Effect.fn('AccessDecisionGate.resolveScope')(function* resolveGateScopeEffect(
    scope: OperationalScope,
    legalEntityId: LegalEntityId | undefined,
    holders: readonly Holder[],
  ) {
    const read = yield* Effect.option(ports.authorityFor(scope).readScope(scopeQueryOf(scope, legalEntityId, holders)));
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

  // Registered assertions have additional incarnation and delivery checks. Their
  // bindings must never be reduced to the active keys of an ordinary API principal.
  const delegatedSubjectOf = ({
    carrier,
    scope,
  }: Pick<GateInput, 'carrier' | 'scope'>): Effect.Effect<
    GateActorResolution & { readonly keys?: ReadonlySet<string> }
  > => {
    if (
      ports.delegatedSubject === undefined ||
      scope.authMethod !== 'api_key' ||
      carrier.accessActor?.subjectWorkloads === undefined ||
      readVerifiedGatewayWorkload(scope) !== undefined
    ) {
      return resolveGateActor(ports.principalKinds, scope, { admitWorkloads: true });
    }
    return ports.delegatedSubject(scope).pipe(
      Effect.option,
      Effect.map(
        Option.match({
          onNone: () => ({ unavailable: true as const }),
          onSome: ({ keys, kind }) => ({ ...gateActorOfKind(scope, kind, { admitWorkloads: true }), keys }),
        }),
      ),
    );
  };

  const subjectKeys = (scope: OperationalScope, actor: GateActor, keys: ReadonlySet<string> | undefined) =>
    keys === undefined
      ? Effect.option(
          (ports.workloadBindings ?? FAIL_CLOSED_WORKLOADS).readActiveWorkloadKeys(workloadQueryOf(scope, actor)),
        )
      : Effect.succeed(Option.some(keys));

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
      readonly scope: OperationalScope;
    },
    calledBy: VerifiedGatewayActor,
  ) {
    const delegation = delegationOf(calledBy);
    const subject = yield* delegatedSubjectOf(input);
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
      // A workload subject is decided exactly as a direct workload call is: by its registered binding, never by a
      // membership or a v2 grant, and it leaves no v2 evidence row, because a workload is never a v2 subject (O29,
      // O73). The company check still holds, so a company carrier never runs without one, and an `admin`
      // declaration refuses a machine here exactly as the direct path does (O81).
      if (gateScope.refusal !== undefined) {
        return { decision: denialOf([gateScope.refusal]) };
      }
      const onAdmin = workloadSubjectOnAdmin(input.carrier.accessDeclaration);
      if (onAdmin !== undefined) {
        return { decision: onAdmin };
      }
      const carrier = delegatedCarrierOf(input.carrier, calledBy);
      if ('refusal' in carrier) {
        return { decision: carrier.refusal };
      }
      if (carrier.declared.subjectWorkloads === undefined) {
        return { decision: seamRefusal(ACTOR_SUBJECT_INVALID) };
      }
      const bound = yield* subjectKeys(input.scope, actor, subject.keys);
      if (Option.isNone(bound)) {
        return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
      }
      return admitsSubjectWorkload(carrier.declared, bound.value)
        ? {
            decision: admittedWorkloadDecision(
              input,
              carrier.declared.subjectWorkloads,
              bound.value,
              ALLOW_ACTOR_IDENTITY,
            ),
            workloadAdmitted: true as const,
          }
        : { decision: seamRefusal(ACTOR_SUBJECT_INVALID) };
    }
    if (gateScope.refusal !== undefined) {
      // A refused company is evidenced in the tenant scope, the one scope a company-less request is decided in.
      const decision = denialOf([gateScope.refusal]);
      const scopeId = yield* refusalScopeOf(input.scope, memberHoldersOf(actor));
      return scopeId === undefined ? { decision } : { answer: { actor, decision, delegation, scopeId } };
    }
    const resolved = yield* resolveGateScope(input.scope, gateScope.legalEntityId, memberHoldersOf(actor));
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
      const bound = yield* Effect.option(
        (ports.workloadBindings ?? FAIL_CLOSED_WORKLOADS).readActiveWorkloadKeys(workloadQueryOf(input.scope, actor)),
      );
      if (Option.isNone(bound)) {
        return { decision: seamUnavailable(IDENTITY_UNAVAILABLE) };
      }
      return admitsWorkload(accessWorkload, bound.value)
        ? {
            decision: admittedWorkloadDecision(input, accessWorkload.workloads, bound.value),
            workloadAdmitted: true as const,
          }
        : { decision: denialOf([{ code: WORKLOAD_UNBOUND }]) };
    }
    if (accessDeclaration === undefined) {
      // A human or agent reached a workload carrier: a v2 decision never admits one (O59, O67-Q4).
      return { decision: seamRefusal(WORKLOAD_ONLY) };
    }
    const gateScope = gateScopeOf(input.legalEntityScope, input.scope);
    if (gateScope.refusal !== undefined) {
      return { decision: denialOf([gateScope.refusal]) };
    }
    const resolved = yield* resolveGateScope(input.scope, gateScope.legalEntityId, memberHoldersOf(actor));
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
   * The evidence of many decisions, each row exactly as `recordDecision` writes it, written together: one
   * `recordAll` per request scope object, so a batch leaves one scope installation and one multi-row insert per
   * scope instead of one transaction per row. A decision whose rows were not kept is UNAVAILABLE, as one row's
   * would be; a decision that leaves no row is answered as it is.
   */
  const recordDecisions = Effect.fn('AccessDecisionGate.recordDecisions')(function* recordDecisionsEffect(
    decided: readonly { readonly decision: AccessDecision; readonly evidence?: EvidenceParams | undefined }[],
  ) {
    const byScope = new Map<OperationalScope, { readonly at: number[]; readonly entries: AccessDecisionLogEntry[] }>();
    for (const [index, { evidence }] of decided.entries()) {
      const entry = evidence === undefined ? undefined : evidenceEntryOf(evidence);
      if (entry !== undefined) {
        const group = byScope.get(entry.scope) ?? { at: [], entries: [] };
        group.at.push(index);
        group.entries.push(entry);
        byScope.set(entry.scope, group);
      }
    }
    // One write per request scope, one after another: a joined writer shares the caller's one connection.
    const written = yield* Effect.forEach(
      [...byScope.values()],
      ({ at, entries }) =>
        ports.decisionLog.recordAll(entries).pipe(
          Effect.option,
          Effect.map((recorded) => (Option.isNone(recorded) ? at : [])),
        ),
      { concurrency: 1 },
    );
    const unrecorded = new Set(written.flat());
    return decided.map(({ decision }, index) =>
      unrecorded.has(index) ? seamUnavailable(EVIDENCE_UNAVAILABLE) : decision,
    );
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

  const companySelectionFacts = (scope: OperationalScope) => {
    // Shell and the receiving owner each ask afresh. Never use an ordinary active binding
    // for a registered assertion: that path must check the specific incarnations and delivery.
    const { selection } = ports.legalEntities;
    return selection !== undefined &&
      selection.principalKinds === ports.principalKinds &&
      selection.workloadBindings === ports.workloadBindings &&
      scope.authMethod === 'api_key' &&
      readVerifiedGatewayActor(scope) !== undefined &&
      readVerifiedGatewayWorkload(scope) === undefined
      ? selectionRead(selection.read(scope), 'Company selection facts could not be read')
      : Effect.undefined;
  };

  /** The companies whose context this actor may select, proved in one engine snapshot (O28). */
  const selectableLegalEntities = Effect.fn('AccessDecisionGate.selectableLegalEntities')(
    function* selectableLegalEntitiesGate(input: SelectableLegalEntitiesInput) {
      // A workload selects a company through its registered binding, on its own request or as the subject of a
      // verified module call (D6); an unbound workload selects none (O73).
      const facts = yield* companySelectionFacts(input.scope);
      const actorResolution =
        facts === undefined
          ? yield* resolveGateActor(ports.principalKinds, input.scope, { admitWorkloads: true })
          : gateActorOfKind(input.scope, facts.kind, { admitWorkloads: true });
      if (actorResolution.unavailable === true) {
        return yield* accessDecisionUnavailable('The acting principal could not be read');
      }
      const { actor } = actorResolution;
      if (actorResolution.refusal !== undefined || actor === undefined) {
        // A refusal names a principal kind that never selects a company: it sees none, not an error.
        return [];
      }
      if (actorResolution.workload === true) {
        // A workload holds no v2 tuple. Its registered binding is tenant-wide, so it may act in every company of the
        // tenant it is bound in, and in none while it holds no active binding (O73).
        const bound =
          facts?.bound ??
          (yield* selectionRead(
            (ports.workloadBindings ?? FAIL_CLOSED_WORKLOADS).readActiveWorkloadKeys(
              workloadQueryOf(input.scope, actor),
            ),
            'The workload registry could not be read',
          )).size > 0;
        if (!bound) {
          return [];
        }
      }
      const candidates =
        facts ??
        (yield* selectionRead(
          ports.legalEntities.listCandidateIds(input.scope),
          'The companies of this tenant could not be read',
        ));
      const { legalEntityIds } = candidates;
      if (legalEntityIds.length === 0 || actorResolution.workload === true) {
        return legalEntityIds;
      }
      const answers = yield* Effect.option(
        checkAsOf(ports.check, candidates.projectionToken).checkBulk(
          legalEntityIds.map((legalEntityId) => ({
            permission: SELECT_PERMISSION,
            resource: {
              id: legalEntityObjectId(input.scope.tenantId, legalEntityId),
              type: objectTypeOf('legal_entity'),
            },
            subject: { id: actor.principalId, type: HUMAN_SUBJECT },
          })),
        ),
      );
      if (Option.isNone(answers) || answers.value.length !== legalEntityIds.length) {
        return yield* accessDecisionUnavailable('The authorization engine did not answer for every company');
      }
      const selectable: LegalEntityId[] = [];
      for (const [index, candidate] of legalEntityIds.entries()) {
        const answer = answers.value[index];
        if (answer === undefined || answer.permissionship === 'error') {
          return yield* accessDecisionUnavailable('The authorization engine could not answer for a company');
        }
        if (answer.permissionship === 'has') {
          selectable.push(candidate);
        }
      }
      return selectable;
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
        return { calledBy, subjectDecision: seamRefusal(ACTOR_SUBJECT_INVALID) };
      }
      if (!isWorkloadPrincipalKind(actor.kind)) {
        return { actor, calledBy };
      }
      // A workload subject reads the registry once for the whole group, and only when an entry names workload keys.
      const namesWorkloads = params.group.indexes.some(
        (index) => params.input[index]?.carrier.accessActor?.subjectWorkloads !== undefined,
      );
      if (!namesWorkloads) {
        return { actor, calledBy, workloadKeys: NO_WORKLOADS, workloadRegistryUnavailable: false };
      }
      const bound = yield* Effect.option(
        (ports.workloadBindings ?? FAIL_CLOSED_WORKLOADS).readActiveWorkloadKeys(workloadQueryOf(params.scope, actor)),
      );
      return Option.isNone(bound)
        ? { actor, calledBy, workloadKeys: NO_WORKLOADS, workloadRegistryUnavailable: true }
        : { actor, calledBy, workloadKeys: bound.value, workloadRegistryUnavailable: false };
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
      return { actor, workloadKeys: NO_WORKLOADS, workloadRegistryUnavailable: false };
    }
    const bound = yield* Effect.option(
      (ports.workloadBindings ?? FAIL_CLOSED_WORKLOADS).readActiveWorkloadKeys(workloadQueryOf(params.scope, actor)),
    );
    // An unreadable registry is UNAVAILABLE for the workload-marked entries of this group only; a
    // declaration-only entry still refuses a workload by its carrier (R5a-5, O48, O73).
    return Option.isNone(bound)
      ? { actor, workloadKeys: NO_WORKLOADS, workloadRegistryUnavailable: true }
      : { actor, workloadKeys: bound.value, workloadRegistryUnavailable: false };
  });

  /** One scope read per distinct company context of a group, never one per entry (O66). */
  const scopeReadsOf = Effect.fn('AccessDecisionGate.scopeReads')(function* scopeReadsEffect(params: {
    readonly actor: GateActor | undefined;
    readonly gateScopes: readonly (LegalEntityId | undefined)[];
    readonly scope: OperationalScope;
  }) {
    const { actor, scope } = params;
    // A workload holds no membership to read: its own path decides it by its binding alone (O73).
    if (actor === undefined || isWorkloadPrincipalKind(actor.kind)) {
      return new Map<string, GatePreamble>();
    }
    const holders = memberHoldersOf(actor);
    const distinct = new Map<string, LegalEntityId | undefined>();
    for (const legalEntityId of params.gateScopes) {
      distinct.set(legalEntityId ?? '', legalEntityId);
    }
    const entries = [...distinct.entries()];
    const reads = yield* Effect.forEach(
      entries,
      ([, legalEntityId]) => resolveGateScope(scope, legalEntityId, holders),
      { concurrency: 4 },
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
        return [gateScopeOf(one.legalEntityScope, scope).legalEntityId];
      }
      return one.carrier.accessDeclaration === undefined
        ? []
        : [gateScopeOf(one.legalEntityScope, scope).legalEntityId];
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
            subjectDecision: gate.subjectDecision,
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
            gate: one,
            index,
            preambles,
            scope,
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

  /** The evidence row of one batched request; a refusal decided before the engine writes none. */
  const recordOne = (params: {
    readonly answers: ReadonlyMap<number, AccessDecision>;
    readonly index: number;
    readonly one: GateInput;
    readonly reached: ReadonlyMap<number, BatchedGate>;
  }): Effect.Effect<AccessDecision> => {
    const decision = params.answers.get(params.index) ?? seamUnavailable(IDENTITY_UNAVAILABLE);
    const entry = params.reached.get(params.index);
    return entry === undefined
      ? Effect.succeed(decision)
      : recordDecision({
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
        });
  };

  /**
   * Many protected requests, one answer each: navigation and search providers ask this once per
   * page. The actor, the scope and the intent are resolved once per distinct scope, and every
   * request's items travel in ONE engine snapshot (CUTOVER-PLAN §5.3 risk 6).
   */
  const decideManyBatch = Effect.fn('AccessDecisionGate.decideMany')(function* decideManyGate(
    input: readonly GateInput[],
  ) {
    const groups = gateGroupsOf(input);
    const prepared = yield* Effect.forEach(groups, (group) => prepareGroup({ group, input }), { concurrency: 4 });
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
    const reached = new Map<number, BatchedGate>([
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
    return yield* Effect.forEach(input, (_one, index) => recordOne({ answers, index, one: _one, reached }), {
      concurrency: 1,
    });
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
   * Many list units of ordinary request scopes. The seam half is the batched one `decideMany` uses
   * (one actor read per scope, one scope read per company context); the engine half answers every unit
   * of one request scope in one `resolveListAccessMany` (one cell read and one engine call, over one
   * engine snapshot shared by every scope); and the evidence rows follow in input order, written in one
   * `recordAll` per request scope, under the batch-seam rule: a delegated subject that is an agent or has
   * no kind (`deny.actor_subject_invalid`) and a company-required unit without a selected company
   * (`deny.scope_mismatch`) leave no row where `list` writes one in the tenant scope; every other answer
   * is evidenced exactly as `list` evidences it, and an unrecordable one is UNAVAILABLE.
   */
  const listManyBatch = Effect.fn('AccessDecisionGate.listMany')(function* listManyGate(input: readonly GateInput[]) {
    const groups = gateGroupsOf(input);
    const prepared = yield* Effect.forEach(groups, (group) => prepareGroup({ group, input }), { concurrency: 4 });
    const batches = prepared.flatMap(({ batch }) => (batch === undefined ? [] : [batch]));
    // The shared snapshot is taken once every scope has asked or finished, so all scopes run at once on purpose:
    // a bound below the scope count would hold the snapshot forever.
    const snapshot = yield* openSharedCheckSnapshot(ports.check, batches.length);
    const resolved = yield* Effect.forEach(
      batches,
      ({ entries, scope }, participant) =>
        resolveListAccessMany(
          ports.authorityFor(scope),
          snapshot.portOf(participant),
          entries.map(({ actor, capability, gate, legalEntityId }) => ({
            actor: actorInputOf(scope, legalEntityId, actor),
            capability,
            mode: DEFAULT_MODE,
            now: gate.now,
          })),
        ).pipe(Effect.ensuring(snapshot.finish(participant))),
      { concurrency: Math.max(batches.length, 1) },
    );
    const listings = new Map<number, ListAccessResolution>(
      prepared.flatMap(({ decisions }) =>
        [...decisions.entries()].map(([index, decision]) => [index, seamListingOf(decision)] as const),
      ),
    );
    for (const [batchIndex, { entries }] of batches.entries()) {
      for (const [entryIndex, entry] of entries.entries()) {
        const listing = resolved[batchIndex]?.[entryIndex];
        if (listing !== undefined) {
          listings.set(entry.index, listing);
        }
      }
    }
    const reached = new Map<number, BatchedGate>([
      ...batches.flatMap(({ entries }) => entries.map((entry) => [entry.index, entry] as const)),
      ...prepared.flatMap(({ evidence }) => evidence.map((entry) => [entry.index, entry] as const)),
    ]);
    const listed = input.map(
      (_unit, index): ListAccessResolution =>
        listings.get(index) ?? { decision: seamUnavailable(IDENTITY_UNAVAILABLE) },
    );
    const recorded = yield* recordDecisions(
      listed.map(({ decision }, index) => {
        const entry = reached.get(index);
        const unit = input[index];
        return entry === undefined || unit === undefined
          ? { decision }
          : {
              decision,
              evidence: {
                actor: entry.actor,
                capability: entry.capability,
                decision,
                delegation: entry.delegation,
                entry: { mode: DEFAULT_MODE, scope: unit.scope, scopeId: entry.scopeId },
                now: unit.now,
              },
            };
      }),
    );
    return listed.map((listing, index): ListAccessResolution => {
      const decision = recorded[index] ?? seamUnavailable(IDENTITY_UNAVAILABLE);
      return decision === listing.decision ? listing : { decision };
    });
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
    const privacyDispatchLiveness = Option.getOrUndefined(yield* Effect.serviceOption(PrivacyDispatchLivenessSource));
    return makeAccessDecisionService(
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
    );
  }),
);
