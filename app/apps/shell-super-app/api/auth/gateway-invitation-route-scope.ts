import { Config, Effect } from 'effect';

/**
 * Counterparty invitation route scope (#326, #1405; owner decision OD-5, option B).
 *
 * Both relays of the invitation chain run under integration API keys, which can select no company, so the deliveries
 * they start originate tenant-wide. For exactly the calls listed here, and for no other, a worker may name one company,
 * and only the company Core itself recorded on the Action that ISSUED the invitation proof. The company is never taken
 * from the request or the relayed payload: both are claims that must agree with that record. Like the Payment and Symmy
 * route scopes, this grants one exact receiving entrypoint and schema version; the module credential gains no company
 * access anywhere else.
 *
 * This file only says which calls are reviewed. The workload evidence proves the company against Core's records, in
 * the one transaction it already holds.
 */

export const INVITATION_EVIDENCE = {
  customerContext: 'commerce.customer-context',
  deliveryRequestedTopic: 'commerce.customer-context.counterparty-invitation-delivery-requested.v1',
  handoffRelayAction: 'communications.core.relay-message-handoff',
  handoffRequestedTopic: 'communications.core.message-handoff-requested.v1',
  handoffWorker: 'communications.core.prepare-message-handoff',
  intentModule: 'communications.core',
  intentPreparedEvent: 'communications.core.message-intent-prepared.v1',
  intentResourceType: 'communications.core.message-intent',
  issueActions: [
    'commerce.customer-context.approve-b2b-registration',
    'commerce.customer-context.create-counterparty-access-invitation',
    'commerce.customer-context.resend-counterparty-access-invitation',
  ],
  relayAction: 'commerce.customer-context.relay-counterparty-invitation-communication',
  relayedReferenceTopic: 'commerce.customer-context.counterparty-invitation-communication-requested.v1',
  /** The same relayed reference, published without completion debt for the outcome observer alone. */
  observationTopic: 'commerce.customer-context.counterparty-invitation-communication-observation-requested.v1',
  sourceRunPrefix: 'job:commerce.customer-context.submit-portal-auth-communication-request:run:',
  /** The owner's outcome observer: a second worker of the same relayed reference, which only reads the outcome feed. */
  outcomeWorker: 'commerce.customer-context.observe-counterparty-invitation-communication-outcome',
  sourceWorker: 'commerce.customer-context.submit-counterparty-invitation-communication-request',
  submitAction: 'communications.core.submit-communication-request',
} as const;

const CUSTOMER_CONTEXT_APP = 'commerce-customer-context';
const PRIVACY_APP = 'privacy';
const VERSION = '1';

interface InvitationRoute {
  readonly audience: string;
  readonly declarationKey: string;
  readonly entrypointKey: string;
  readonly hop: 'HANDOFF' | 'SOURCE';
  readonly originalActionKey: string;
  readonly schemaVersion: string;
  /** Whether the receiver compares the proof the handoff was traced to (#2380); absent, it is told nothing of it. */
  readonly signsHandoff?: true;
  readonly sourceAppId: string;
  readonly workerKey: string;
  readonly workloadKey: string;
}

type RouteTarget = Pick<
  InvitationRoute,
  'audience' | 'declarationKey' | 'entrypointKey' | 'schemaVersion' | 'signsHandoff' | 'workloadKey'
>;

const sourceRoute = (target: RouteTarget): InvitationRoute => ({
  ...target,
  hop: 'SOURCE',
  originalActionKey: INVITATION_EVIDENCE.relayAction,
  sourceAppId: CUSTOMER_CONTEXT_APP,
  workerKey: INVITATION_EVIDENCE.sourceWorker,
});

const outcomeRoute = (target: RouteTarget): InvitationRoute => ({
  ...target,
  hop: 'SOURCE',
  originalActionKey: INVITATION_EVIDENCE.relayAction,
  sourceAppId: CUSTOMER_CONTEXT_APP,
  workerKey: INVITATION_EVIDENCE.outcomeWorker,
});

const handoffRoute = (target: RouteTarget): InvitationRoute => ({
  ...target,
  hop: 'HANDOFF',
  originalActionKey: INVITATION_EVIDENCE.handoffRelayAction,
  sourceAppId: 'communications',
  workerKey: INVITATION_EVIDENCE.handoffWorker,
});

/** The reviewed calls of the invitation chain; a change here is a change of authority and needs review. */
const INVITATION_ROUTES: readonly InvitationRoute[] = [
  sourceRoute({
    audience: 'communications',
    declarationKey: 'communications.core.communication-request.submit',
    entrypointKey: INVITATION_EVIDENCE.submitAction,
    schemaVersion: VERSION,
    workloadKey: 'communications.core.request-source',
  }),
  sourceRoute({
    audience: PRIVACY_APP,
    declarationKey: 'privacy.core.pre-verification-subject.bind',
    entrypointKey: 'privacy.core.bind-pre-verification-subject',
    schemaVersion: VERSION,
    workloadKey: 'privacy.core.pre-verification-subject-source',
  }),
  // #1405 INV-COM-12: the owner asks what became of the request of the proof, for the same company the source worker asked for
  outcomeRoute({
    audience: 'communications',
    declarationKey: 'communications.core.communication-outcome-feed.read',
    entrypointKey: 'communications.core.api.communication-outcome-feed',
    schemaVersion: VERSION,
    workloadKey: 'communications.core.request-source',
  }),
  handoffRoute({
    audience: CUSTOMER_CONTEXT_APP,
    declarationKey: 'commerce.customer-context.counterparty-invitation-assessment.read',
    entrypointKey: 'commerce.customer-context.api.counterparty-invitation-assessment',
    schemaVersion: VERSION,
    workloadKey: 'commerce.customer-context.communications-invitation-assessment',
  }),
  handoffRoute({
    audience: CUSTOMER_CONTEXT_APP,
    declarationKey: 'commerce.customer-context.counterparty-invitation-release.read',
    entrypointKey: 'commerce.customer-context.api.counterparty-invitation-release',
    schemaVersion: VERSION,
    signsHandoff: true,
    workloadKey: 'commerce.customer-context.communications-invitation-release',
  }),
  handoffRoute({
    audience: PRIVACY_APP,
    declarationKey: 'privacy.core.pre-verification-eligibility.read',
    entrypointKey: 'privacy.core.api.pre-verification-eligibility',
    schemaVersion: VERSION,
    workloadKey: 'privacy.core.communications-pre-verification-check',
  }),
];

export type InvitationRouteCall = Omit<RouteTarget, 'signsHandoff'> &
  Pick<InvitationRoute, 'originalActionKey' | 'sourceAppId' | 'workerKey'>;

/** The reviewed route of exactly this call, or none: any difference in caller, worker, origin or receiver is none. */
export const invitationRouteOf = (call: InvitationRouteCall): InvitationRoute | undefined =>
  INVITATION_ROUTES.find(
    (route) =>
      route.sourceAppId === call.sourceAppId &&
      route.workerKey === call.workerKey &&
      route.originalActionKey === call.originalActionKey &&
      route.audience === call.audience &&
      route.declarationKey === call.declarationKey &&
      route.entrypointKey === call.entrypointKey &&
      route.schemaVersion === call.schemaVersion &&
      route.workloadKey === call.workloadKey,
  );

/** The deployment flag of the Shell that signs the traced handoff. Unset, or not a boolean, nothing new is signed. */
export const INVITATION_HANDOFF_SIGNED_VARIABLE = 'ONTOS_GATEWAY_INVITATION_HANDOFF_SIGNED';

/**
 * Whether the invitation release carries the proof its handoff was traced to (#2380). A receiver decodes claims strictly,
 * so one that does not know the field refuses the whole assertion: the flag goes on only once every release of the
 * invitation owner that the composition can approve, and every Shell instance, knows it.
 */
export const invitationHandoffSigned = Config.Literals(['true', 'false'], INVITATION_HANDOFF_SIGNED_VARIABLE).pipe(
  Config.withDefault('false' as const),
  Effect.map((flag) => flag === 'true'),
  Effect.catchTag('ConfigError', () =>
    Effect.logError('INVITATION_HANDOFF_SIGNED_FLAG_UNREADABLE').pipe(
      Effect.annotateLogs({ variable: INVITATION_HANDOFF_SIGNED_VARIABLE }),
      Effect.as(false),
    ),
  ),
);
