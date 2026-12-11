import { registerSystemWorkload } from '@app/core-runtime';
import type { OntosRegisteredWorkloadCallInput } from '@app/core-runtime';

import { OWNER_ASK_CONSUMERS, OWNER_ASKS } from './handoff/requirement-keys.ts';
import type { OwnerAsk } from './handoff/requirement-keys.ts';

/** The job of the Communications system Principal under which every owner call of this module is admitted. */
const HANDOFF_JOB = 'communications.core.message-handoff';
/** The workload under which a source worker submits a Communication Request: intake asks are made on its behalf. */
const REQUEST_SOURCE = 'communications.core.request-source';

/** The system workload the Tenant enrols for this module (#1618); the Shell runs its owner calls under that Principal. */
export const communicationsHandoffWorkload = registerSystemWorkload({ jobKey: HANDOFF_JOB });

/**
 * The system workload the Tenant enrols for the Messaging Adapter (#1622). It has no registered call: its Principal
 * runs the ingest Action in this process and nothing else admits its key.
 */
export const communicationsMessagingAdapterWorkload = registerSystemWorkload({
  jobKey: 'communications.core.messaging-adapter',
});

const CUSTOMER_CONTEXT_AUDIENCE = 'commerce-customer-context';

/** What each owner Read admits: its declaration and the receiver's own workload key. */
const RECEIVERS = {
  AUTH_ISSUANCE_SOURCE: {
    audience: CUSTOMER_CONTEXT_AUDIENCE,
    declarationKey: 'commerce.customer-context.portal-auth-issuance-source.read',
    workloadKey: 'commerce.customer-context.communications-source-assessment',
  },
  AUTH_PROTECTED_RELEASE: {
    audience: CUSTOMER_CONTEXT_AUDIENCE,
    declarationKey: 'commerce.customer-context.portal-auth-protected-release.read',
    workloadKey: 'commerce.customer-context.communications-protected-release',
  },
  DOCUMENT_DISCLOSURE: {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.catalog-document-disclosure.read',
    workloadKey: 'commerce.catalog.communications-document-disclosure',
  },
  INVITATION_ASSESSMENT: {
    audience: CUSTOMER_CONTEXT_AUDIENCE,
    declarationKey: 'commerce.customer-context.counterparty-invitation-assessment.read',
    workloadKey: 'commerce.customer-context.communications-invitation-assessment',
  },
  INVITATION_RELEASE: {
    audience: CUSTOMER_CONTEXT_AUDIENCE,
    declarationKey: 'commerce.customer-context.counterparty-invitation-release.read',
    workloadKey: 'commerce.customer-context.communications-invitation-release',
  },
  PRIVACY_PRE_VERIFICATION: {
    audience: 'privacy',
    declarationKey: 'privacy.core.pre-verification-eligibility.read',
    workloadKey: 'privacy.core.communications-pre-verification-check',
  },
  PRIVACY_SOURCE_PROCESSING: {
    audience: 'privacy',
    declarationKey: 'privacy.core.source-processing-eligibility.read',
    workloadKey: 'privacy.core.communications-source-processing-check',
  },
} as const satisfies Record<
  OwnerAsk,
  Pick<OntosRegisteredWorkloadCallInput, 'audience' | 'declarationKey' | 'workloadKey'>
>;

const callOf = <Scope extends OntosRegisteredWorkloadCallInput['legalEntityScope']>(
  ask: OwnerAsk,
  legalEntityScope: Scope,
) => {
  const { entrypointKey, schemaVersion } = OWNER_ASKS[ask].provider;
  return {
    ...RECEIVERS[ask],
    entrypointKey,
    jobKey: HANDOFF_JOB,
    legalEntityScope,
    schemaVersion,
  } as const;
};

/**
 * The registered-workload calls this module's credential makes (#1618); its manifest declares them and the Shell issues
 * nothing else. The pre-handoff worker asks inside its own claimed delivery; the intake decision asks on behalf of the
 * source workload whose request it decides. The release is the pre-handoff worker's alone: no intake and no
 * reconciliation call can ask any owner for a secret, and the reconcile worker has no owner call at all.
 */
export const communicationsRegisteredWorkloadCalls = [
  { ...callOf('AUTH_ISSUANCE_SOURCE', 'optional'), workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF },
  { ...callOf('AUTH_PROTECTED_RELEASE', 'optional'), workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF },
  { ...callOf('PRIVACY_PRE_VERIFICATION', 'optional'), workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF },
  // Privacy decides a located source record or Party target only for a Legal Entity, so that Read is asked for one (AD-1)
  { ...callOf('PRIVACY_SOURCE_PROCESSING', 'required'), workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF },
  // Catalog documents carry no company, so the decision is asked with the intent's company when it has one (#1791)
  { ...callOf('DOCUMENT_DISCLOSURE', 'optional'), workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF },
  // the invitation owner's data is a company's, so both of its Reads are asked for that company only (#1405)
  { ...callOf('INVITATION_ASSESSMENT', 'required'), workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF },
  { ...callOf('INVITATION_RELEASE', 'required'), workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF },
  { ...callOf('AUTH_ISSUANCE_SOURCE', 'optional'), sourceWorkloadKey: REQUEST_SOURCE },
  { ...callOf('PRIVACY_PRE_VERIFICATION', 'optional'), sourceWorkloadKey: REQUEST_SOURCE },
  { ...callOf('PRIVACY_SOURCE_PROCESSING', 'required'), sourceWorkloadKey: REQUEST_SOURCE },
  { ...callOf('INVITATION_ASSESSMENT', 'required'), sourceWorkloadKey: REQUEST_SOURCE },
] as const satisfies readonly OntosRegisteredWorkloadCallInput[];
