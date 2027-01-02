/**
 * The bindings one route needs, derived from the installed manifests of the active Application Composition, and their
 * check against the holders Core reports. Core is the only writer of bindings; nothing here grants one.
 *
 * Every call is matched the way the gateway admits it: the calling module's installed manifest registers it
 * (`registeredWorkloadCalls`), one of its requirements names the receiving module, operation and version as the
 * provider of the operation it serves (`conditionalProviderAllows` in the Shell's gateway policy), and the installed
 * receiver publishes it (`registeredWorkloadCallReceiverIssue`).
 *
 * The route's own calls are its executor operations, the reads the adapters make for them and the recoveries Symmy's
 * code declares of them, each found in Symmy's installed manifest in the route's admission mode: a route whose deployed
 * Symmy declares no caller for one of them is refused. The nested calls start from the requirements: every requirement
 * the owner of a reached operation declares for exactly that operation needs one call the owner registers under the
 * workload the operation is served with, to the required provider, so a requirement without its call is refused by
 * name and a route needs only what its own operations can call, at any depth. A requirement whose owner declares only
 * relayed callers is made for the requester it relays, never as a registered call, and needs none. A call the owner
 * names as an intrinsic requirement, which the gateway admits from any of its operations, is followed when it is
 * registered.
 *
 * A native read of the admission (`nativeReads`) is neither: the installed Symmy must name it by its exact requirement
 * and its owner publish it once, as a read, for the receiving workload. It adds no binding to either identity.
 *
 * The integration principal needs one published workload of every Symmy carrier and Shell read the route uses,
 * including reads relayed for that same principal.
 * For delegated calls the gateway proves the original source admission and independently selects the one active SYSTEM
 * principal holding the receiving workload. Different receivers may have different actors; a job route separately needs
 * exactly one SYSTEM principal holding the Symmy job workload.
 *
 * A binding a call runs under in the route's company serves it only through an active company registration of that
 * binding (D6): without one the receiving gate answers `deny.workload_unbound`. Whether a call runs in the company is
 * decided per operation. The integration principal's admission and synchronous receipt run in the route's company (the
 * Shell signs each into it), and its route context read and job poll run tenant-only. An owner read it makes runs in
 * the company exactly when the scope the owner publishes it under admits one: a read published `forbidden` refuses a
 * company (`operation_context_invalid`), so the Shell signs it tenant-only and it needs no registration whatever
 * company the route carries; a `required` read is signed with the route's company, and so is every `optional` read
 * the Shell makes (Party's source reads of adminCustomers). Delegated calls retain their current original source
 * admission and receiving owner binding, not an external alias of a SYSTEM-only workload. A receiving call runs in the
 * company unless it is published `forbidden` or a call before it ran without one; the job worker itself runs tenant-only.
 */
import { internalWorkloadPrincipalId } from '@app/core-runtime/auth/module-credentials';
import { OntosRegisteredWorkloadCallSchema, registeredWorkloadCallReceiverIssue } from '@app/core-runtime';
import type { OntosRegisteredWorkloadCallInput, RegisteredWorkloadCallReceiver } from '@app/core-runtime';
import type { readScopedWorkloadEnrollment, WorkloadBindingHolder } from '@app/core-runtime/access/enforcement';
import { resolveReceiverExecutorEnrollment } from '@app/core-runtime/modules/manifest';
import { Option, Result, Schema } from 'effect';

import { symmyBulkOwnerOperationOf } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import { admitSymmyJobAction } from '../actions/admit-symmy-job.action.ts';
import { admitSymmySyncAction } from '../actions/admit-symmy-sync.action.ts';
import { symmyJobStatusRead } from '../api/symmy-job-status.read.ts';
import { symmyRouteContextRead } from '../api/symmy-route-context.read.ts';
import { symmySyncAdmissionRead } from '../api/symmy-sync-admission.read.ts';
import { symmyIntegrationRegisteredWorkloadCalls } from '../registered-workload-calls.ts';
import {
  symmyCustomerExportHops,
  symmyCustomerExportOriginalWorkload,
} from '../../shared/domain/symmy-route-workload-policy.ts';
import { symmyRouteContextWorkloads } from '../../shared/domain/symmy-route-original-workloads.ts';
import type { SymmyRouteEnrollmentRefusal } from './symmy-route-enrollment-refused.ts';
import { SymmyRouteCallerSchema, symmyOperationName } from './symmy-route-enrollment.ts';
import type {
  SymmyRouteAdmissionRead,
  SymmyRouteCallRef,
  SymmyRouteInventory,
  SymmyRouteInventoryOperation,
  SymmyRouteNativeRead,
} from './symmy-route-enrollment.ts';

const SYMMY_MODULE = 'integration.symmy';
export const SYMMY_JOB_KEY = 'integration.symmy.execute-symmy-job';
const SYMMY_SYNC_ADMISSION = 'integration.symmy.admit-symmy-sync';

/** A binding one of the two route identities needs: any one of the named workloads. */
export const SymmyRequiredBindingSchema = Schema.Struct({
  /**
   * A call this binding admits runs in the route's company, so the binding must also carry an active registration for
   * that company; a tenant-only call needs none.
   */
  companyScoped: Schema.Boolean,
  identity: SymmyRouteCallerSchema,
  purpose: Schema.String,
  workloads: Schema.NonEmptyArray(Schema.String),
});
export type SymmyRequiredBinding = typeof SymmyRequiredBindingSchema.Type;

export interface SymmyNativeReadReceiverRequirement {
  readonly enrollment: Parameters<typeof readScopedWorkloadEnrollment>[1];
  readonly purpose: string;
}

export interface SymmyRouteBindingPlan {
  readonly bindings: readonly SymmyRequiredBinding[];
  /** Customer page receivers are selected by Shell, never granted to the connector or the job. */
  readonly customerReadWorkloads?: readonly string[];
  /** The modules every call and read of the route reaches, which must be active in the Tenant. */
  readonly moduleKeys: readonly string[];
  /** Current Kernel receiver facts only: never integration grants or Symmy job executor requirements. */
  readonly nativeReadReceivers?: readonly SymmyNativeReadReceiverRequirement[];
  readonly refusals: readonly SymmyRouteEnrollmentRefusal[];
}

type Call = OntosRegisteredWorkloadCallInput;
interface RequiredOperation {
  readonly entrypointKey: string;
  readonly schemaVersion: string;
}
/** A provider operation as a requirement names it: its owning module, entrypoint and version. */
interface Provider extends RequiredOperation {
  readonly moduleId: string;
}
interface OperationRequirement {
  readonly callers?: readonly { readonly kind: string }[] | undefined;
  readonly entrypointKey: string;
  readonly key: string;
  readonly provider: Provider;
}
/** The published parts of an installed module contract the derivation reads. */
export interface SymmyRouteContract extends RegisteredWorkloadCallReceiver {
  readonly deployment: RegisteredWorkloadCallReceiver['deployment'] & { readonly buildMarker?: string };
  readonly manifest: RegisteredWorkloadCallReceiver['manifest'] & {
    readonly executorEnrollments?: Parameters<
      typeof resolveReceiverExecutorEnrollment
    >[0]['manifest']['executorEnrollments'];
    readonly module: { readonly id: string };
    readonly registeredWorkloadCalls?: readonly Call[] | undefined;
    readonly requirements?:
      | {
          readonly intrinsic: readonly {
            readonly moduleId: string;
            readonly requiredOperations: readonly RequiredOperation[];
          }[];
          readonly operations: readonly OperationRequirement[];
        }
      | undefined;
  };
}
type Contract = SymmyRouteContract;

const notPublished = (detail: string): SymmyRouteEnrollmentRefusal => ({ code: 'operation_not_published', detail });
const notDeclared = (detail: string): SymmyRouteEnrollmentRefusal => ({ code: 'call_not_declared', detail });

/** Whether Symmy makes a call itself in the route's admission mode: from its job worker or its synchronous admission. */
export const symmyCallInMode =
  (admission: SymmyRouteInventory['admission']) =>
  (call: Call): boolean =>
    call.jobKey === SYMMY_JOB_KEY &&
    call.sourceWorkloadKey === undefined &&
    (admission === 'sync'
      ? call.sourceActionKey === SYMMY_SYNC_ADMISSION && call.workerKey === undefined
      : call.workerKey === SYMMY_JOB_KEY && call.sourceActionKey === undefined);

/** How many registered calls serve a requirement, of which exactly one is needed. */
const registeredCalls = (count: number, kind: string) =>
  count === 0 ? `no ${kind}call` : `${String(count)} ${kind}calls, where one is needed,`;

const sameVersion = (left: RequiredOperation, right: RequiredOperation) =>
  left.entrypointKey === right.entrypointKey && left.schemaVersion === right.schemaVersion;
const providerName = ({ moduleId, ...operation }: Provider) => `${moduleId} ${symmyOperationName(operation)}`;

/**
 * The requirements the caller declares for exactly the operation it serves, except those on a Core provider, which Core
 * runs in-process with no registered call (`isCoreOperationProvider`: a `core.` module).
 */
const operationRequirements = (caller: Contract, served: string) =>
  (caller.manifest.requirements?.operations ?? []).filter(
    ({ entrypointKey, provider }) => entrypointKey === served && !provider.moduleId.startsWith('core.'),
  );
/**
 * Whether the owner makes a requirement's call only by relaying the requester it serves: it declares a `person`
 * caller and no `registered` one, the only caller a verified workload or a recovery calls as (`selectCaller` in
 * Core), so no registered call of the route's workloads serves it. A requirement that names neither, such as one a
 * worker delivery alone calls, relays nobody and keeps its registered call.
 */
const relayedOnly = ({ callers }: OperationRequirement) =>
  callers !== undefined &&
  callers.some(({ kind }) => kind === 'person') &&
  !callers.some(({ kind }) => kind === 'registered');

/**
 * The integration subject can reach only canonical PARTY and COUNTERPARTY_PROFILE proofs. The SOURCE_ASSERTED
 * continuation to Symmy requires the registered worker witness and is followed separately by followCall.
 */
const registeredOrganizationProof = (consumer: Provider, provider: Provider) =>
  consumer.moduleId === 'privacy.core' &&
  consumer.entrypointKey === 'privacy.core.api.organization-business-applicability' &&
  consumer.schemaVersion === '1' &&
  provider.moduleId === SYMMY_MODULE &&
  provider.entrypointKey === 'integration.symmy.api.symmy-source-organization-facts' &&
  provider.schemaVersion === '1';

/** Walk each customer page operation once, including the proofs relayed by its native receivers. */
const customerReadOperations = (contracts: readonly Contract[], roots: readonly SymmyRouteAdmissionRead[]) => {
  const owners = new Map(contracts.map((contract) => [contract.manifest.module.id, contract]));
  const reached = new Map(roots.map((root) => [providerName(root), root]));
  for (const consumer of reached.values()) {
    const owner = owners.get(consumer.moduleId);
    if (owner === undefined) {
      continue;
    }
    for (const { callers, provider } of operationRequirements(owner, consumer.entrypointKey)) {
      if (
        (callers === undefined || callers.some(({ kind }) => kind === 'person')) &&
        !registeredOrganizationProof(consumer, provider)
      ) {
        const key = providerName(provider);
        if (!reached.has(key)) {
          reached.set(key, { ...provider, legalEntityScope: consumer.legalEntityScope });
        }
      }
    }
  }
  return reached.values();
};

/** The installed module of the app a call is addressed to. */
const receivingModule = (contracts: readonly Contract[], call: Call) =>
  contracts.find((contract) => contract.deployment.appId === call.audience)?.manifest.module.id;

const publishedAs =
  (operation: SymmyRouteCallRef) =>
  (candidate: { readonly entrypoint: { readonly entrypointKey: string }; readonly schemaVersion: string }) =>
    candidate.entrypoint.entrypointKey === operation.entrypointKey &&
    candidate.schemaVersion === operation.schemaVersion;

/** Admission requires an operation contract even for an Action. The v2 carrier also publishes a direct
 * Communications workload which cannot stand in for the relayed API-key subject. */
const publishedWorkloads = (contract: Contract | undefined, operation: Provider): readonly string[] => {
  const published = contract?.manifest.publicSurface.operationContracts?.find(publishedAs(operation));
  const workloads = published?.workloadCarrier?.workloads ?? [];
  return operation.moduleId === 'privacy.core' &&
    operation.entrypointKey === 'privacy.core.api.source-processing-eligibility' &&
    operation.schemaVersion === '2'
    ? workloads.filter((key) => key === 'privacy.core.source-processing-check')
    : workloads;
};

/**
 * Symmy's own operations the integration principal uses on a route of this admission kind. Symmy publishes no
 * workload carrier for its reads, so the workloads each admits come from its own descriptor, which Symmy enforces when
 * it serves the operation; the installed Symmy must still publish the operation at the descriptor's version.
 *
 * `company` is whether the Shell calls it in the route's company: the admissions and the synchronous receipt are signed
 * into the route scope with the route's company, while the route context is read before any route is known and a job
 * is polled with the tenant-only admission assertion.
 */
const symmyCarriers = (admission: SymmyRouteInventory['admission']) => [
  { company: false, descriptor: symmyRouteContextRead.descriptor, purpose: 'route context' },
  ...(admission === 'job'
    ? [
        { company: true, descriptor: admitSymmyJobAction.descriptor, purpose: 'job admission' },
        { company: false, descriptor: symmyJobStatusRead.descriptor, purpose: 'job read' },
      ]
    : []),
  ...(admission === 'sync'
    ? [
        { company: true, descriptor: admitSymmySyncAction.descriptor, purpose: 'synchronous admission' },
        { company: true, descriptor: symmySyncAdmissionRead.descriptor, purpose: 'synchronous receipt' },
      ]
    : []),
];

interface RouteCall {
  readonly call: Call;
  /** The call runs in the route's company. */
  readonly company: boolean;
  /** Selects the registered live or recovery call graph; both retain their native source-admission proof. */
  readonly live: boolean;
}
interface RouteCalls {
  readonly calls: RouteCall[];
  readonly moduleKeys: Set<string>;
  readonly refusals: SymmyRouteEnrollmentRefusal[];
  readonly visited: Set<string>;
}

/**
 * Checks one call against its installed receiver and the route's company, then follows the nested calls the receiver
 * makes while it serves the call's operation: one registered call for each requirement it declares for that operation,
 * refused by name when it registers none or several, and each call it names as an intrinsic requirement. A company
 * reaches a call unless a call before it runs without one.
 */
const followCall = (
  contracts: readonly Contract[],
  state: RouteCalls,
  input: { readonly call: Call; readonly company: boolean; readonly live: boolean },
) => {
  const { call, company, live } = input;
  const key = [call.audience, call.declarationKey, call.workloadKey, symmyOperationName(call), live, company].join('|');
  if (state.visited.has(key)) {
    return;
  }
  state.visited.add(key);
  const receiver = contracts.find((contract) => contract.deployment.appId === call.audience);
  const issue = registeredWorkloadCallReceiverIssue(call, receiver);
  if (issue !== undefined || receiver === undefined) {
    state.refusals.push(notPublished(issue ?? `${symmyOperationName(call)} has no installed receiver`));
    return;
  }
  if (call.legalEntityScope === 'required' && !company) {
    state.refusals.push({
      code: 'company_scope_required',
      detail: `${symmyOperationName(call)} is published for a company, which this route does not pass to it`,
    });
  }
  const moduleId = receiver.manifest.module.id;
  state.moduleKeys.add(moduleId);
  // The company this call runs with is the one that reaches the calls it makes in turn.
  const inCompany = company && call.legalEntityScope !== 'forbidden';
  state.calls.push({ call, company: inCompany, live });
  const nested = { company: inCompany, live };
  // The calls the gateway admits from this operation as served: the same job, workload and recovery mode.
  const served = (receiver.manifest.registeredWorkloadCalls ?? []).filter(
    (candidate) =>
      candidate.jobKey === SYMMY_JOB_KEY &&
      candidate.sourceWorkloadKey === call.workloadKey &&
      (candidate.allowRecoverySource === true) === !live &&
      candidate.workerKey === undefined &&
      candidate.sourceActionKey === undefined &&
      candidate.recoveryOf === undefined,
  );
  for (const requirement of operationRequirements(receiver, call.entrypointKey).filter(
    (candidate) => !relayedOnly(candidate),
  )) {
    const required = `The installed ${moduleId} requires ${providerName(requirement.provider)} for ${symmyOperationName(call)} (requirement ${requirement.key})`;
    const declared = served.filter((candidate) => sameVersion(candidate, requirement.provider));
    const [only] = declared;
    const reaches = only === undefined ? undefined : receivingModule(contracts, only);
    if (only === undefined || declared.length > 1) {
      state.refusals.push(
        notDeclared(
          `${required} and registers ${registeredCalls(declared.length, live ? '' : 'recovery ')} to it under ${call.workloadKey}`,
        ),
      );
    } else if (reaches !== undefined && reaches !== requirement.provider.moduleId) {
      state.refusals.push(notDeclared(`${required}, and its registered call reaches ${reaches}`));
    } else {
      followCall(contracts, state, { ...nested, call: only });
    }
  }
  for (const intrinsic of served.filter((candidate) =>
    (receiver.manifest.requirements?.intrinsic ?? []).some(
      (requirement) =>
        requirement.moduleId === receivingModule(contracts, candidate) &&
        requirement.requiredOperations.some((operation) => sameVersion(operation, candidate)),
    ),
  )) {
    followCall(contracts, state, { ...nested, call: intrinsic });
  }
};

interface RouteBindingInput {
  readonly companyScoped: boolean;
  readonly contracts: readonly Contract[];
  readonly enrolled: readonly SymmyRouteInventoryOperation[];
  readonly inventory: SymmyRouteInventory;
}
type CustomerExportHop = (typeof symmyCustomerExportHops)[number];
const isPublishedRead = Schema.is(Schema.Struct({ entrypoint: Schema.Struct({ access: Schema.Literal('read') }) }));
const exactReadPublished = (contract: Contract, operation: RequiredOperation, workloadKey: string) => {
  const reads = contract.manifest.publicSurface.operationContracts?.filter(publishedAs(operation)) ?? [];
  const [read] = reads;
  return (
    reads.length === 1 &&
    read !== undefined &&
    isPublishedRead(read) &&
    read.workloadCarrier?.workloads.includes(workloadKey) === true
  );
};
const customerExportRequirementsMatch = (consumer: Contract, hop: CustomerExportHop) => {
  const requirements = operationRequirements(consumer, hop.sourceOperation);
  const expected = symmyCustomerExportHops.filter(
    (candidate) => candidate.consumer === hop.consumer && candidate.sourceOperation === hop.sourceOperation,
  );
  const requirement = requirements.find((candidate) => candidate.key === hop.requirement);
  return (
    requirements.length === expected.length &&
    requirement !== undefined &&
    requirement.provider.moduleId === hop.destination &&
    requirement.provider.entrypointKey === hop.operation &&
    requirement.provider.schemaVersion === hop.schemaVersion
  );
};
const customerExportCallMatches = (call: Call, hop: CustomerExportHop): boolean =>
  call.audience === hop.audience &&
  call.entrypointKey === hop.operation &&
  call.declarationKey === hop.declaration &&
  call.workloadKey === hop.workload &&
  call.sourceWorkloadKey === hop.sourceWorkload &&
  call.schemaVersion === hop.schemaVersion &&
  call.legalEntityScope === 'required' &&
  call.jobKey === SYMMY_JOB_KEY &&
  call.workerKey === undefined &&
  call.sourceActionKey === undefined &&
  call.recoveryOf === undefined &&
  call.allowRecoverySource !== true &&
  call.allowHistoricalDeliveryRecovery !== true;
const customerExportInstalledCall = (contracts: readonly Contract[], hop: CustomerExportHop): Option.Option<Call> => {
  const consumer = contracts.find(
    (contract) => contract.manifest.module.id === hop.consumer && contract.deployment.appId === hop.actor,
  );
  const destination = contracts.find(
    (contract) => contract.manifest.module.id === hop.destination && contract.deployment.appId === hop.audience,
  );
  if (consumer === undefined || destination === undefined) {
    return Option.none();
  }
  const servedCalls = (consumer.manifest.registeredWorkloadCalls ?? []).filter(
    (call) => call.sourceWorkloadKey === hop.sourceWorkload,
  );
  const expectedCalls = symmyCustomerExportHops.filter((candidate) => candidate.consumer === hop.consumer);
  const calls = servedCalls.filter((call) => call.entrypointKey === hop.operation);
  const [call] = calls;
  if (
    servedCalls.length !== expectedCalls.length ||
    calls.length !== 1 ||
    call === undefined ||
    !customerExportCallMatches(call, hop) ||
    !customerExportRequirementsMatch(consumer, hop)
  ) {
    return Option.none();
  }
  if (
    !exactReadPublished(consumer, { entrypointKey: hop.sourceOperation, schemaVersion: '1' }, hop.sourceWorkload) ||
    !exactReadPublished(
      destination,
      { entrypointKey: hop.operation, schemaVersion: hop.schemaVersion },
      hop.workload,
    ) ||
    registeredWorkloadCallReceiverIssue(call, destination) !== undefined
  ) {
    return Option.none();
  }
  return Option.some(call);
};
const customerExportPageEnrolled = (input: RouteBindingInput): boolean => {
  const [page] = input.enrolled;
  const [firstHop] = symmyCustomerExportHops;
  const owner = input.contracts.find((contract) => contract.manifest.module.id === firstHop.consumer);
  return (
    input.inventory.admission === 'read' &&
    input.companyScoped &&
    input.enrolled.length === 1 &&
    page?.caller === 'integration' &&
    page.moduleId === firstHop.consumer &&
    page.entrypointKey === firstHop.sourceOperation &&
    page.schemaVersion === '1' &&
    page.legalEntityScope === 'required' &&
    owner !== undefined &&
    exactReadPublished(owner, page, firstHop.sourceWorkload)
  );
};
/** Only the finite native export graph is relevant to this purpose; Privacy and profile detail are terminal. */
const customerExportRouteCalls = (input: RouteBindingInput): RouteCalls => {
  const state: RouteCalls = { calls: [], moduleKeys: new Set(), refusals: [], visited: new Set() };
  if (!customerExportPageEnrolled(input)) {
    state.refusals.push(notPublished('Customer export requires its exact installed Commerce page Read'));
    return state;
  }
  for (const hop of symmyCustomerExportHops) {
    const call = customerExportInstalledCall(input.contracts, hop);
    if (Option.isNone(call)) {
      state.refusals.push(notDeclared(`Customer export requires the exact installed private Read ${hop.requirement}`));
      continue;
    }
    state.moduleKeys.add(hop.consumer);
    state.moduleKeys.add(hop.destination);
    state.calls.push({ call: call.value, company: input.companyScoped, live: true });
  }
  return state;
};

/**
 * The route's own calls in Symmy's installed manifest, each named by a requirement of the job worker or synchronous
 * admission it is made from on its receiving module, operation and version, followed to every nested call.
 */
const symmyRouteCalls = (input: RouteBindingInput): RouteCalls => {
  const { admission } = input.inventory;
  const state: RouteCalls = { calls: [], moduleKeys: new Set(), refusals: [], visited: new Set() };
  const symmy = input.contracts.find((contract) => contract.manifest.module.id === SYMMY_MODULE);
  if (symmy === undefined) {
    state.refusals.push(notPublished(`${SYMMY_MODULE} is not installed`));
    return state;
  }
  if (input.inventory.routeKey === 'adminCustomerExport') {
    return customerExportRouteCalls(input);
  }
  const inMode = symmyCallInMode(admission);
  const served = admission === 'sync' ? SYMMY_SYNC_ADMISSION : SYMMY_JOB_KEY;
  const declared = (symmy.manifest.registeredWorkloadCalls ?? []).filter(inMode);
  const modeCall = `${admission} `;
  const own = (reference: SymmyRouteCallRef, recoveryOf?: string) => {
    const label =
      recoveryOf === undefined
        ? symmyOperationName(reference)
        : `the recovery of ${recoveryOf} by ${symmyOperationName(reference)}`;
    const candidates = declared.filter(
      (candidate) =>
        sameVersion(candidate, reference) &&
        candidate.recoveryOf?.actionKey === recoveryOf &&
        (recoveryOf !== undefined || candidate.allowRecoverySource !== true),
    );
    const [call] = candidates;
    if (call === undefined || candidates.length > 1) {
      state.refusals.push(
        notDeclared(
          `The installed ${SYMMY_MODULE} registers ${registeredCalls(candidates.length, modeCall)} of ${label}`,
        ),
      );
      return;
    }
    // The synchronous admission passes the route's company to every call it makes (`makeSyncAdapterInput`), and the
    // gateway admits a call published without a company only without one (`receivingOperationContractAllows`).
    if (
      admission === 'sync' &&
      input.companyScoped &&
      recoveryOf === undefined &&
      call.legalEntityScope === 'forbidden'
    ) {
      state.refusals.push({
        code: 'company_scope_forbidden',
        detail: `${label} is published without a company, which the synchronous admission of this route passes to it`,
      });
      return;
    }
    // An uninstalled receiver is refused when the call is followed.
    const moduleId = receivingModule(input.contracts, call);
    if (
      moduleId !== undefined &&
      !operationRequirements(symmy, served).some(
        ({ provider }) => provider.moduleId === moduleId && sameVersion(provider, call),
      )
    ) {
      state.refusals.push(
        notDeclared(`The installed ${SYMMY_MODULE} names ${label} on ${moduleId} as no requirement of ${served}`),
      );
      return;
    }
    followCall(input.contracts, state, { call, company: input.companyScoped, live: recoveryOf === undefined });
  };
  const recoveries: readonly Call[] = symmyIntegrationRegisteredWorkloadCalls;
  for (const operation of input.enrolled.flatMap((enrolled) => (enrolled.caller === 'executor' ? [enrolled] : []))) {
    for (const reference of [operation, ...(operation.reads ?? [])]) {
      own(reference);
    }
    for (const recovery of recoveries.filter(
      (call) => inMode(call) && call.recoveryOf?.actionKey === operation.entrypointKey,
    )) {
      own(recovery, operation.entrypointKey);
    }
    // The job worker sends an operation with a bulk form in it, and recovers it by sending the pinned call again.
    const bulk = admission === 'job' ? symmyBulkOwnerOperationOf(operation.entrypointKey) : undefined;
    if (bulk !== undefined) {
      own({ entrypointKey: bulk.actionKey, schemaVersion: '1' });
    }
  }
  for (const operation of input.inventory.admissionOperations ?? []) {
    if (operation.access === 'read') {
      own(operation);
    }
  }
  return state;
};

/**
 * Why the active composition cannot serve a native read of the job admission. The single form of the check already
 * gives the executor its receiving workload, so a missing or ambiguous receiver is refused there, and none is granted.
 */
const nativeReadRefusals = (
  contracts: readonly Contract[],
  read: SymmyRouteNativeRead,
): readonly SymmyRouteEnrollmentRefusal[] => {
  const byModule = (moduleId: string) => contracts.find((contract) => contract.manifest.module.id === moduleId);
  const requirements = (byModule(SYMMY_MODULE)?.manifest.requirements?.operations ?? []).filter(
    ({ key }) => key === read.requirementKey,
  );
  const [requirement] = requirements;
  const owner = byModule(read.moduleId);
  return [
    ...(requirements.length === 1 &&
    requirement?.entrypointKey === admitSymmyJobAction.descriptor.entrypoint.entrypointKey &&
    requirement.provider.moduleId === read.moduleId &&
    sameVersion(requirement.provider, read)
      ? []
      : [
          notDeclared(
            `The installed ${SYMMY_MODULE} does not name ${providerName(read)} by exactly one requirement ${read.requirementKey}`,
          ),
        ]),
    ...(owner !== undefined && exactReadPublished(owner, read, read.workloadKey)
      ? []
      : [
          notPublished(
            `${symmyOperationName(read)} is not published by ${read.moduleId} as one read for ${read.workloadKey}`,
          ),
        ]),
  ];
};

/** The calls of every workload, named for the operator. */
const purposeOf = (workloadKey: string, calls: readonly RouteCall[]) =>
  [...new Set(calls.flatMap(({ call }) => (call.workloadKey === workloadKey ? [symmyOperationName(call)] : [])))].join(
    ', ',
  );

/** The integration's original carrier is a separate proof from every native receiving workload. */
const deriveSymmyOriginalCarrierBindings = (input: RouteBindingInput) => {
  const symmy = input.contracts.find((contract) => contract.manifest.module.id === SYMMY_MODULE);
  const bindings: SymmyRequiredBinding[] = [];
  const refusals: SymmyRouteEnrollmentRefusal[] = [];
  const contextWorkloads: ReadonlySet<string> = new Set<string>(symmyRouteContextWorkloads(input.inventory.routeKey));
  for (const { company, descriptor, purpose } of symmyCarriers(input.inventory.admission)) {
    const operation = { entrypointKey: descriptor.entrypoint.entrypointKey, schemaVersion: descriptor.schemaVersion };
    const published = [
      ...(symmy?.manifest.publicSurface.actions ?? []),
      ...(symmy?.manifest.publicSurface.operationContracts ?? []),
    ].some(publishedAs(operation));
    const [first, ...rest] = (descriptor.accessWorkload?.workloads ?? []).filter((workload) =>
      contextWorkloads.has(workload),
    );
    if (!published || first === undefined) {
      refusals.push(notPublished(`${symmyOperationName(operation)} is not published by ${SYMMY_MODULE}`));
      continue;
    }
    bindings.push({
      companyScoped: input.companyScoped && (company || first === symmyCustomerExportOriginalWorkload),
      identity: 'integration',
      purpose,
      workloads: [first, ...rest],
    });
  }
  return { bindings, refusals };
};

const customerExportKernelRequirement = (
  receiver: Contract | undefined,
  call: Call,
  purpose: string,
): Option.Option<SymmyNativeReadReceiverRequirement> => {
  const buildMarker = receiver?.deployment.buildMarker;
  const decoded = Schema.decodeUnknownResult(OntosRegisteredWorkloadCallSchema)(call);
  if (receiver === undefined || buildMarker === undefined || Result.isFailure(decoded)) {
    return Option.none();
  }
  return resolveReceiverExecutorEnrollment(
    { ...receiver, deployment: { ...receiver.deployment, buildMarker } },
    decoded.success,
    'assertion',
  ).pipe(Option.map((enrollment) => ({ enrollment, purpose })));
};

const deriveCustomerExportReadBindings = (input: RouteBindingInput): SymmyRouteBindingPlan => {
  const { bindings, refusals } = deriveSymmyOriginalCarrierBindings(input);
  const route = symmyRouteCalls(input);
  refusals.push(...route.refusals);
  const nativeReadReceivers = new Map<string, SymmyNativeReadReceiverRequirement>();
  const receivers = new Map(input.contracts.map((contract) => [contract.deployment.appId, contract]));
  for (const { call } of route.calls) {
    const requirement = customerExportKernelRequirement(
      receivers.get(call.audience),
      call,
      purposeOf(call.workloadKey, route.calls),
    );
    if (Option.isNone(requirement)) {
      refusals.push(
        notPublished(
          `Customer export has no exact receiving release and Kernel enrollment for ${symmyOperationName(call)}`,
        ),
      );
      continue;
    }
    nativeReadReceivers.set(call.workloadKey, requirement.value);
  }
  return {
    bindings,
    moduleKeys: [...new Set([SYMMY_MODULE, ...route.moduleKeys])].toSorted(),
    nativeReadReceivers: [...nativeReadReceivers.values()],
    refusals,
  };
};

const nativeReadModules = (inventory: SymmyRouteInventory) =>
  (inventory.nativeReads ?? []).map(({ moduleId }) => moduleId);

/**
 * Derives every binding the route's integration principal and executors need, with the modules the route reaches,
 * or the reasons the active composition cannot serve the route.
 */
export const deriveSymmyRouteBindings = (input: RouteBindingInput): SymmyRouteBindingPlan => {
  if (input.inventory.routeKey === 'adminCustomerExport') {
    return deriveCustomerExportReadBindings(input);
  }
  const { contracts, enrolled, inventory } = input;
  const byModule = (moduleId: string) => contracts.find((contract) => contract.manifest.module.id === moduleId);
  const moduleKeys = new Set([SYMMY_MODULE, ...nativeReadModules(inventory)]);
  const { bindings, refusals } = deriveSymmyOriginalCarrierBindings(input);
  const reads: readonly SymmyRouteAdmissionRead[] = [
    ...enrolled.flatMap((operation) => (operation.caller === 'integration' ? [operation] : [])),
    ...enrolled.flatMap((operation) => (operation.caller === 'executor' ? (operation.integrationReads ?? []) : [])),
  ];
  const customerPage = inventory.routeKey === 'adminCustomers';
  const customerReadWorkloads = new Set<string>();
  const operations = customerPage ? customerReadOperations(contracts, reads) : reads;
  for (const operation of [...operations, ...(inventory.admissionOperations ?? [])]) {
    const owner = byModule(operation.moduleId);
    // The intake handoff runs its Read as a native receiver. The connector holds the separate
    // intake workload for the subject Action, never the internal or Communications workload.
    const intake = inventory.admissionOperations?.some((candidate) => candidate === operation);
    const published = owner?.manifest.publicSurface.operationContracts?.find(publishedAs(operation));
    const [first, ...rest] =
      intake === true
        ? (published?.workloadCarrier?.workloads ?? []).filter((key) => key === 'privacy.core.source-processing-intake')
        : publishedWorkloads(owner, operation);
    if (first === undefined) {
      refusals.push(notPublished(`${symmyOperationName(operation)} is not published by ${operation.moduleId}`));
    } else {
      moduleKeys.add(operation.moduleId);
      if (customerPage) {
        customerReadWorkloads.add(first);
        continue;
      }
      // The read runs in the route's company unless its owner publishes it `forbidden`, which refuses a company, so the
      // Shell signs it tenant-only; a `required` read and every `optional` read the Shell makes carry the route's company.
      bindings.push({
        companyScoped: input.companyScoped && operation.legalEntityScope !== 'forbidden',
        identity: 'integration',
        purpose: symmyOperationName(operation),
        workloads: [first, ...rest],
      });
    }
  }
  const nativeReads = inventory.nativeReads ?? [];
  refusals.push(...nativeReads.flatMap((read) => nativeReadRefusals(contracts, read)));
  const route = symmyRouteCalls(input);
  refusals.push(...route.refusals);
  for (const moduleKey of route.moduleKeys) {
    moduleKeys.add(moduleKey);
  }
  // Delegated calls use the gateway-selected receiver SYSTEM binding, not an external integration alias.
  // The original integration still needs the route's admission carrier and every Read it calls directly above.
  for (const workloadKey of new Set(route.calls.map(({ call }) => call.workloadKey))) {
    bindings.push({
      companyScoped: route.calls.some(({ call, company }) => company && call.workloadKey === workloadKey),
      identity: 'executor',
      purpose: purposeOf(workloadKey, route.calls),
      workloads: [workloadKey],
    });
  }
  if (inventory.admission === 'job') {
    // The job worker claims and runs the job tenant-only; only its calls run in the company.
    bindings.push({
      companyScoped: false,
      identity: 'executor',
      purpose: 'Symmy job execution',
      workloads: [SYMMY_JOB_KEY],
    });
  }
  const plan = { bindings, moduleKeys: [...moduleKeys].toSorted(), refusals };
  return customerPage ? { ...plan, customerReadWorkloads: [...customerReadWorkloads] } : plan;
};

/** Match Shell's current native selection without adding an executor grant to a read-only route. */
export const checkSymmyCustomerReadReceivers = (
  workloads: readonly string[],
  holders: ReadonlyMap<string, readonly WorkloadBindingHolder[]>,
  scope: { readonly legalEntityId?: string | undefined; readonly tenantId: string },
): readonly SymmyRouteEnrollmentRefusal[] =>
  workloads.flatMap((workloadKey) => {
    const candidates = holders.get(workloadKey) ?? [];
    const systems = candidates.filter(({ kind }) => kind === 'system');
    const { legalEntityId, tenantId } = scope;
    const enrolled =
      systems.length === 1 ||
      (systems.length === 0 &&
        legalEntityId !== undefined &&
        candidates.some(
          (holder) =>
            holder.kind === 'service' &&
            holder.companyRegistration === 'binding' &&
            holder.principalId === internalWorkloadPrincipalId({ legalEntityId, tenantId, workloadKey }),
        ));
    return enrolled
      ? []
      : [
          {
            code: 'native_read_receiver_not_enrolled' as const,
            detail: `Customer read needs one current native receiver for ${workloadKey}`,
            workloads: [workloadKey],
          },
        ];
  });

/** Every workload a binding plan names, once. */
export const symmyBindingWorkloads = (bindings: readonly SymmyRequiredBinding[]) => [
  ...new Set(bindings.flatMap(({ workloads }) => workloads)),
];

/**
 * Checks each required binding by name against Core's holders: the integration principal (of kind integration, holding
 * an active, unrevoked API-key binding) holds one workload of each of its bindings, and exactly one active system
 * principal holds each receiving workload for the selected job. A receiver enrolled for a different job is not
 * eligible for the Symmy worker's calls, even if it holds the same workload.
 * A company-scoped binding of a company route also needs the registration the company gate admits it by, as Core
 * reports it for the holders read with that company: the integration principal, which calls directly, any of its active
 * bindings registered for the company; the executor, which calls as a verified gateway workload, that very binding. An
 * ambiguous executor stays ambiguous whatever either holder is registered for. Returns the refusals, each naming the
 * missing, unregistered or ambiguous binding, and the executor of each workload.
 */
export const checkSymmyRouteBindings = (input: {
  readonly bindings: readonly SymmyRequiredBinding[];
  readonly holders: ReadonlyMap<string, readonly WorkloadBindingHolder[]>;
  /** The route's company; absent for a Tenant-only route, whose calls need no registration. */
  readonly legalEntityId?: string | undefined;
  readonly principalId: string;
}) => {
  const holdersOf = (workloadKey: string) => input.holders.get(workloadKey) ?? [];
  const held = [...input.holders.values()].flat().filter(({ principalId }) => principalId === input.principalId);
  const otherKind = held.find(({ kind }) => kind !== 'integration');
  const refusals: SymmyRouteEnrollmentRefusal[] = Option.match(Option.fromUndefinedOr(otherKind), {
    onNone: () => [],
    onSome: ({ kind }) => [
      { code: 'integration_principal_not_integration', detail: `The route principal is a ${kind} principal` },
    ],
  });
  if (held.length > 0 && !held.some(({ apiKey }) => apiKey)) {
    refusals.push({
      code: 'integration_api_key_binding_missing',
      detail:
        'No active, unrevoked API-key binding of the staff namespace authenticates as the route principal, so the Shell resolves no x-api-key to it',
    });
  }
  const jobRoute = input.bindings.some(
    ({ identity, workloads }) => identity === 'executor' && workloads.includes(SYMMY_JOB_KEY),
  );
  const executors = new Map<string, string>();
  for (const binding of input.bindings) {
    const [workloadKey] = binding.workloads;
    const company = binding.companyScoped ? input.legalEntityId : undefined;
    if (binding.identity === 'integration') {
      const holding = binding.workloads.flatMap((workload) =>
        holdersOf(workload).flatMap((holder) =>
          holder.principalId === input.principalId && holder.kind === 'integration' ? [{ holder, workload }] : [],
        ),
      );
      if (holding.length === 0) {
        refusals.push({
          code: 'integration_binding_missing',
          detail: `The integration principal holds none of ${binding.workloads.join(' or ')}, needed for ${binding.purpose}`,
          workloads: binding.workloads,
        });
      } else if (
        company !== undefined &&
        // The integration principal calls directly, so any of its active bindings registered for the company admits it.
        !holding.some(
          ({ holder, workload }) =>
            holder.companyRegistration === 'binding' ||
            (workload !== symmyCustomerExportOriginalWorkload && holder.companyRegistration === 'other_binding'),
        )
      ) {
        refusals.push({
          code: 'integration_company_registration_missing',
          detail: `The integration principal ${input.principalId} holds ${holding.map(({ workload }) => workload).join(' and ')}, needed for ${binding.purpose}, but none of its active bindings is registered for company ${company}, so the company gate refuses it there (deny.workload_unbound)`,
          workloads: binding.workloads,
        });
      }
      continue;
    }
    const systems = holdersOf(workloadKey).filter(
      ({ kind, systemWorkloadKey }) => kind === 'system' && (!jobRoute || systemWorkloadKey === SYMMY_JOB_KEY),
    );
    const [system] = systems;
    if (system === undefined) {
      refusals.push({
        code: 'executor_binding_missing',
        detail: `No active system principal holds ${workloadKey}, needed for ${binding.purpose}`,
        workloads: [workloadKey],
      });
    } else if (systems.length > 1) {
      refusals.push({
        code: 'executor_binding_not_unique',
        detail: `${String(systems.length)} active system principals hold ${workloadKey}: ${systems.map(({ principalId }) => principalId).join(', ')}`,
      });
    } else {
      executors.set(workloadKey, system.principalId);
      // The worker calls as a verified gateway workload, admitted in the company only by the one binding it names.
      if (company !== undefined && system.companyRegistration !== 'binding') {
        refusals.push({
          code: 'executor_company_registration_missing',
          detail: `The system principal ${system.principalId} holds ${workloadKey}, needed for ${binding.purpose}, but that binding is not registered for company ${company}, so the company gate refuses it there (deny.workload_unbound)`,
        });
      }
    }
  }
  return { executors, refusals };
};
