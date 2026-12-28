import { Result, Schema } from 'effect';

import type { PrincipalKind } from '../../db/schema.ts';
import { CORE_MEDIA_INGEST_WORKLOAD, CORE_MEDIA_OWN_UPLOAD_METADATA_WORKLOAD } from '../../media/identity.ts';
import { workloadKeysWithStatus } from './operator-enrollment.ts';
import type { OperatorEnrollmentFacts } from './operator-enrollment.ts';

/*
 * Operator enrollment of one Storefront Client's workload bindings (#1417): every decision, without I/O.
 *
 * A Storefront Client is one `service` Principal of one Tenant. It runs the storefront workload, reads its own
 * binding at Storefront Registry through the lookup workload and, when its storefront signs customers in, reads their
 * Principal Auth Binding as an identity provider. Holding the storefront workload, even revoked, makes the
 * Principal's keys usable by the token endpoint alone, for good: so the same Principal never runs another workload, and a Principal that already has an API key is not made a client, whatever
 * else it serves. A revoked binding is final: binding the client again is a new binding the operator has to ask for,
 * never what a repeated run does, and only with every earlier key revoked, so no old secret obtains tokens again. `storefront-client-enrollment-store.ts` reads the facts and writes the decision.
 */

/** The workload that makes a Principal a Storefront Client. */
const STOREFRONT_CLIENT_WORKLOAD = 'commerce.storefront-client';
/** The workload with which a client reads its own binding at Storefront Registry before a token exists. */
const STOREFRONT_CLIENT_BINDING_LOOKUP_WORKLOAD = 'commerce.storefront-registry.storefront-client';
/** The workload a client of signed-in customers also holds. */
const STOREFRONT_IDENTITY_PROVIDER_WORKLOAD = 'core.identity-provider';
export const StorefrontClientEnrollmentWorkloadSchema = Schema.Literals([
  STOREFRONT_CLIENT_WORKLOAD,
  STOREFRONT_CLIENT_BINDING_LOOKUP_WORKLOAD,
  STOREFRONT_IDENTITY_PROVIDER_WORKLOAD,
]);
export type StorefrontClientEnrollmentWorkload = typeof StorefrontClientEnrollmentWorkloadSchema.Type;
const isEnrollmentWorkload = Schema.is(StorefrontClientEnrollmentWorkloadSchema);

export const StorefrontClientRefusalCodeSchema = Schema.Literals([
  'conflicting_workload',
  'not_a_communications_relay',
  'not_a_core_media_integration',
  'not_a_publication_integration',
  'not_a_storefront_client',
  'principal_has_api_key',
  'principal_is_another_relay',
  'principal_is_storefront_client',
  'principal_not_active',
  'principal_not_integration',
  'principal_not_integration_or_service',
  'principal_not_service',
  'principal_unknown',
  'revoked_binding_not_confirmed',
  'tenant_not_active',
]);
export type StorefrontClientRefusalCode = typeof StorefrontClientRefusalCodeSchema.Type;

export interface StorefrontClientRefusal {
  readonly code: StorefrontClientRefusalCode;
  readonly detail: string;
}

const refusal = (code: StorefrontClientRefusalCode, detail: string): StorefrontClientRefusal => ({ code, detail });

const refuseWhen = (failed: boolean, code: StorefrontClientRefusalCode, detail: string) =>
  failed ? [refusal(code, detail)] : [];

/** The kinds of machine Principal an operator enrolls here. */
type EnrolledPrincipalKind = Extract<PrincipalKind, 'integration' | 'service'>;

/** The kinds one enrollment takes. */
type EnrolledPrincipalKinds = readonly [EnrolledPrincipalKind, ...EnrolledPrincipalKind[]];

const STOREFRONT_KINDS: EnrolledPrincipalKinds = ['service'];

const principalRefusals = (
  { principal }: OperatorEnrollmentFacts,
  kinds: EnrolledPrincipalKinds = STOREFRONT_KINDS,
): readonly StorefrontClientRefusal[] => {
  if (principal === null) {
    return [refusal('principal_unknown', 'The Tenant has no such Principal')];
  }
  const [first, second] = kinds;
  const taken = kinds.map((kind) => (kind === 'service' ? 'a service' : 'an integration')).join(' or ');
  return refuseWhen(
    !kinds.some((kind) => kind === principal.kind),
    second === undefined ? `principal_not_${first}` : 'principal_not_integration_or_service',
    `This enrollment takes ${taken} Principal; this one is of kind ${principal.kind}`,
  );
};

/** Why nothing is bound to this Principal at all: it, or its Tenant, is not an active Principal of the kind. */
const activityRefusals = (
  facts: OperatorEnrollmentFacts,
  kinds: EnrolledPrincipalKinds = STOREFRONT_KINDS,
): readonly StorefrontClientRefusal[] => [
  ...refuseWhen(facts.tenantStatus !== 'active', 'tenant_not_active', 'The Tenant is not active'),
  ...principalRefusals(facts, kinds),
  ...refuseWhen(
    facts.principal !== null && facts.principal.status !== 'active',
    'principal_not_active',
    'The Principal is not active',
  ),
];

const conflictingWorkloads = (others: readonly string[]) =>
  refuseWhen(
    others.length > 0,
    'conflicting_workload',
    `The Principal already runs another workload: ${others.toSorted().join(', ')}. Use a Principal of its own`,
  );

/** The workloads a registration binds now; none when the client already holds every one asked for. */
export const decideStorefrontClientRegistration = (
  request: { readonly identityProvider: boolean; readonly rebindRevoked: boolean },
  facts: OperatorEnrollmentFacts,
): Result.Result<readonly StorefrontClientEnrollmentWorkload[], readonly StorefrontClientRefusal[]> => {
  const active = workloadKeysWithStatus(facts, 'active');
  const requested: readonly StorefrontClientEnrollmentWorkload[] = request.identityProvider
    ? StorefrontClientEnrollmentWorkloadSchema.literals
    : [STOREFRONT_CLIENT_WORKLOAD, STOREFRONT_CLIENT_BINDING_LOOKUP_WORKLOAD];
  const missing = requested.filter((workloadKey) => !active.has(workloadKey));
  const neverClient = !facts.bindings.some(({ workloadKey }) => workloadKey === STOREFRONT_CLIENT_WORKLOAD);
  // Before it ever was a client, a Principal's identity provider workload serves something else.
  const others = [...active].filter((workloadKey) => neverClient || !isEnrollmentWorkload(workloadKey));
  const ended = workloadKeysWithStatus(facts, 'revoked');
  const revoked = missing.filter((workloadKey) => ended.has(workloadKey));
  const refusals = [
    ...activityRefusals(facts),
    ...conflictingWorkloads(others),
    ...refuseWhen(
      missing.includes(STOREFRONT_CLIENT_WORKLOAD) && facts.hasApiKey,
      'principal_has_api_key',
      neverClient
        ? 'The Principal already has an API key, which would become token-only for good. Use a new Principal and issue its key after registration'
        : 'The revoked client still has an API key, which would obtain tokens again. Revoke every key and issue a new one after registration',
    ),
    ...refuseWhen(
      !request.rebindRevoked && revoked.length > 0,
      'revoked_binding_not_confirmed',
      `Revoked before: ${revoked.join(', ')}. Confirm with --rebind-revoked`,
    ),
  ];
  return refusals.length === 0 ? Result.succeed(missing) : Result.fail(refusals);
};

export interface StorefrontClientRevokedBinding {
  readonly bindingId: string;
  readonly workloadKey: StorefrontClientEnrollmentWorkload;
}

/**
 * The bindings a revocation ends: both storefront workloads. It asks neither an active Principal nor an active Tenant,
 * so a suspended client can be ended, but it ends nothing of a Principal that never was a Storefront Client.
 */
export const decideStorefrontClientRevocation = (
  facts: OperatorEnrollmentFacts,
): Result.Result<readonly StorefrontClientRevokedBinding[], readonly StorefrontClientRefusal[]> => {
  const refusals = principalRefusals(facts);
  if (refusals.length > 0) {
    return Result.fail(refusals);
  }
  if (!facts.bindings.some(({ workloadKey }) => workloadKey === STOREFRONT_CLIENT_WORKLOAD)) {
    return Result.fail([
      refusal('not_a_storefront_client', 'The Principal never held the storefront workload; nothing is revoked'),
    ]);
  }
  return Result.succeed(
    facts.bindings
      .flatMap(({ bindingId, status, workloadKey }) =>
        status === 'active' && isEnrollmentWorkload(workloadKey) ? [{ bindingId, workloadKey }] : [],
      )
      .toSorted((left, right) => left.workloadKey.localeCompare(right.workloadKey)),
  );
};

/*
 * A dedicated workload Principal is a machine Principal of its own that holds exactly one workload, with the companion
 * keys its calls need under another module's namespace (O73). Revoking the bindings ends it; a binding again after that
 * has to be asked for. A workload that shares its Principal with another one names it: that key is neither bound nor
 * ended with it.
 */
interface DedicatedWorkload {
  readonly companionWorkloadKeys?: readonly string[];
  readonly kinds: EnrolledPrincipalKinds;
  readonly neverHeld: StorefrontClientRefusal;
  /** Why this Principal is not taken, beyond the rules every dedicated workload has. */
  readonly refusals?: (facts: OperatorEnrollmentFacts) => readonly StorefrontClientRefusal[];
  readonly sharedWorkloadKeys?: readonly string[];
  readonly workloadKey: string;
}

const dedicatedKeys = ({ companionWorkloadKeys = [], workloadKey }: DedicatedWorkload): readonly string[] => [
  workloadKey,
  ...companionWorkloadKeys,
];

/** The workloads a registration binds now; none when the Principal already holds every one. */
const decideDedicatedRegistration = (
  dedicated: DedicatedWorkload,
  request: { readonly rebindRevoked: boolean },
  facts: OperatorEnrollmentFacts,
): Result.Result<readonly string[], readonly StorefrontClientRefusal[]> => {
  const keys = new Set(dedicatedKeys(dedicated));
  const active = workloadKeysWithStatus(facts, 'active');
  const missing = [...keys].filter((workloadKey) => !active.has(workloadKey));
  const ended = workloadKeysWithStatus(facts, 'revoked');
  const revoked = missing.filter((workloadKey) => ended.has(workloadKey));
  const allowed = new Set([...keys, ...(dedicated.sharedWorkloadKeys ?? [])]);
  const refusals = [
    ...activityRefusals(facts, dedicated.kinds),
    ...(dedicated.refusals?.(facts) ?? []),
    ...conflictingWorkloads([...active].filter((held) => !allowed.has(held))),
    ...refuseWhen(
      !request.rebindRevoked && revoked.length > 0,
      'revoked_binding_not_confirmed',
      `Revoked before: ${revoked.join(', ')}. Confirm with --rebind-revoked`,
    ),
  ];
  return refusals.length === 0 ? Result.succeed(missing) : Result.fail(refusals);
};

/** The bindings a revocation ends. It asks neither an active Principal nor an active Tenant. */
const decideDedicatedRevocation = (
  dedicated: DedicatedWorkload,
  facts: OperatorEnrollmentFacts,
): Result.Result<
  readonly { readonly bindingId: string; readonly workloadKey: string }[],
  readonly StorefrontClientRefusal[]
> => {
  const refusals = principalRefusals(facts, dedicated.kinds);
  if (refusals.length > 0) {
    return Result.fail(refusals);
  }
  const keys = new Set(dedicatedKeys(dedicated));
  const held = facts.bindings.filter(({ workloadKey }) => keys.has(workloadKey));
  return held.length === 0
    ? Result.fail([dedicated.neverHeld])
    : Result.succeed(held.filter(({ status }) => status === 'active'));
};

/*
 * The publication integration of a Tenant (D27, #1722) is the `integration` Principal whose managed API key the Channel
 * Publication worker admits refreshes with. It holds the owner-reads workload, and beside it the Privacy workload under
 * which a build asks which Retention Rule covers its records: the Shell delegates such a Read only when the admitting
 * integration holds the Read's workload too. A registered workload holds no role: Core lets it act in every company of
 * its Tenant while a binding is active and in none afterwards (O73), so these bindings are also its access to each
 * selling legal entity of the Tenant's feeds.
 */
export const PUBLICATION_INTEGRATION_WORKLOAD = 'commerce.channel-publication.owner-reads';
export const PUBLICATION_INTEGRATION_ADDRESS_WORKLOAD = 'commerce.storefront-registry.address-reader';
export const PUBLICATION_INTEGRATION_RETENTION_WORKLOAD = 'privacy.core.retention-classification-check';
const publicationIntegration: DedicatedWorkload = {
  companionWorkloadKeys: [PUBLICATION_INTEGRATION_RETENTION_WORKLOAD, PUBLICATION_INTEGRATION_ADDRESS_WORKLOAD],
  kinds: ['integration'],
  neverHeld: refusal(
    'not_a_publication_integration',
    'The Principal never held the owner-reads workload; nothing is revoked',
  ),
  workloadKey: PUBLICATION_INTEGRATION_WORKLOAD,
};

export const decidePublicationIntegrationRegistration = (
  request: { readonly rebindRevoked: boolean },
  facts: OperatorEnrollmentFacts,
) => decideDedicatedRegistration(publicationIntegration, request, facts);

export const decidePublicationIntegrationRevocation = (facts: OperatorEnrollmentFacts) =>
  decideDedicatedRevocation(publicationIntegration, facts);

/*
 * The Core Media workloads of a machine that uploads for a Tenant (#1443): one to upload, one to read the safe metadata
 * of its own uploads. An operator grants and ends each on its own, and one `integration` or `service` Principal may hold
 * both. A Storefront Client's keys are made for a browser-facing shop, so no client, past or present, is given either.
 */
const coreMediaDecisions = (workloadKey: string, sharedWorkloadKey: string) => {
  const dedicated: DedicatedWorkload = {
    kinds: ['integration', 'service'],
    neverHeld: refusal('not_a_core_media_integration', `The Principal never held ${workloadKey}; nothing is revoked`),
    refusals: ({ bindings }) =>
      refuseWhen(
        bindings.some((binding) => binding.workloadKey === STOREFRONT_CLIENT_WORKLOAD),
        'principal_is_storefront_client',
        'A Storefront Client never uploads Core Media. Use a Principal of its own',
      ),
    sharedWorkloadKeys: [sharedWorkloadKey],
    workloadKey,
  };
  return {
    register: (request: { readonly rebindRevoked: boolean }, facts: OperatorEnrollmentFacts) =>
      decideDedicatedRegistration(dedicated, request, facts),
    revoke: (facts: OperatorEnrollmentFacts) => decideDedicatedRevocation(dedicated, facts),
  };
};

export const coreMediaIngestDecisions = coreMediaDecisions(
  CORE_MEDIA_INGEST_WORKLOAD,
  CORE_MEDIA_OWN_UPLOAD_METADATA_WORKLOAD,
);
export const coreMediaOwnUploadMetadataDecisions = coreMediaDecisions(
  CORE_MEDIA_OWN_UPLOAD_METADATA_WORKLOAD,
  CORE_MEDIA_INGEST_WORKLOAD,
);

/*
 * The Communications relays of a Tenant (#2379): the `integration` Principals whose managed API keys hand a Portal Auth
 * e-mail or a Counterparty invitation over. Each holds the key its own relay Action admits and, beside it, the key of
 * every call the Shell delegates on the strength of that Action: the Shell asks the original integration Principal for
 * the destination key too. So a set is the relay key and the workloads of the calls Customer Context and Communications
 * declare for that chain; `scripts/tests/communications-relay-workloads.test.mts` derives the sets from the declarations
 * for the listed workers, handoff job and source selectors.
 *
 * The three sets share companion keys. One Principal is therefore one relay for good, and a relay is ended only as what
 * it is: a wrong profile would otherwise strip another relay. The provider receipt runs under a system Principal of its
 * own (`communications.core.messaging-adapter`) and is never part of these sets.
 */
const HANDOFF_RELAY = 'communications.core.handoff-relay';
const PORTAL_AUTH_RELAY = 'commerce.customer-context.portal-auth-communication-relay';
const INVITATION_RELAY = 'commerce.customer-context.counterparty-invitation-communication-relay';
const COMMUNICATIONS_RELAYS: ReadonlySet<string> = new Set([HANDOFF_RELAY, PORTAL_AUTH_RELAY, INVITATION_RELAY]);

const REQUEST_SOURCE = 'communications.core.request-source';
const AUTH_ASSESSMENT = 'commerce.customer-context.communications-source-assessment';
const INVITATION_ASSESSMENT = 'commerce.customer-context.communications-invitation-assessment';
const PRIVACY_SUBJECT_SOURCE = 'privacy.core.pre-verification-subject-source';
const PRIVACY_PRE_VERIFICATION = 'privacy.core.communications-pre-verification-check';
const PRIVACY_SOURCE_PROCESSING = 'privacy.core.communications-source-processing-check';
const INVITATION_ADDRESS = 'party.registry.invitation-original-address-read';

const communicationsRelayDecisions = (workloadKey: string, companionWorkloadKeys: readonly string[]) => {
  const dedicated: DedicatedWorkload = {
    companionWorkloadKeys,
    kinds: ['integration'],
    neverHeld: refusal(
      'not_a_communications_relay',
      `No matching relay primary for ${workloadKey}, nothing is revoked`,
    ),
    refusals: ({ bindings }) =>
      refuseWhen(
        bindings.some((held) => held.workloadKey !== workloadKey && COMMUNICATIONS_RELAYS.has(held.workloadKey)),
        'principal_is_another_relay',
        'The Principal is or was another Communications relay. Use a Principal of its own',
      ),
    workloadKey,
  };
  const revoke = (facts: OperatorEnrollmentFacts) =>
    Result.flatMap(decideDedicatedRevocation(dedicated, facts), (bindings) => {
      // Only a fully ended set can rely on history. Live companion keys may belong to a different relay.
      if (!facts.bindings.some((binding) => binding.workloadKey === workloadKey)) {
        return Result.fail([dedicated.neverHeld]);
      }
      if (bindings.length === 0) {
        return Result.succeed(bindings);
      }
      const active = workloadKeysWithStatus(facts, 'active');
      if ([...active].some((key) => key !== workloadKey && COMMUNICATIONS_RELAYS.has(key))) {
        return Result.fail([
          refusal('principal_is_another_relay', 'Another Communications relay is active, nothing is revoked'),
        ]);
      }
      return active.has(workloadKey) ? Result.succeed(bindings) : Result.fail([dedicated.neverHeld]);
    });
  return {
    register: (request: { readonly rebindRevoked: boolean }, facts: OperatorEnrollmentFacts) =>
      decideDedicatedRegistration(dedicated, request, facts),
    revoke,
    workloadKeys: dedicatedKeys(dedicated),
  };
};

/** The relay of the Communications Outbox Worker: it queues the handoff of every accepted message, whatever its source. */
export const communicationsHandoffRelayDecisions = communicationsRelayDecisions(HANDOFF_RELAY, [
  AUTH_ASSESSMENT,
  'commerce.customer-context.communications-protected-release',
  PRIVACY_PRE_VERIFICATION,
  PRIVACY_SOURCE_PROCESSING,
  'commerce.catalog.communications-document-disclosure',
  INVITATION_ASSESSMENT,
  'commerce.customer-context.communications-invitation-release',
  INVITATION_ADDRESS,
]);
/** The relay of Portal Auth's own outbox. */
export const portalAuthRelayDecisions = communicationsRelayDecisions(PORTAL_AUTH_RELAY, [
  REQUEST_SOURCE,
  PRIVACY_SUBJECT_SOURCE,
  AUTH_ASSESSMENT,
  PRIVACY_PRE_VERIFICATION,
  PRIVACY_SOURCE_PROCESSING,
]);
/** The relay of committed Counterparty invitations. */
export const invitationRelayDecisions = communicationsRelayDecisions(INVITATION_RELAY, [
  REQUEST_SOURCE,
  PRIVACY_SUBJECT_SOURCE,
  INVITATION_ASSESSMENT,
  PRIVACY_PRE_VERIFICATION,
  PRIVACY_SOURCE_PROCESSING,
  INVITATION_ADDRESS,
]);
