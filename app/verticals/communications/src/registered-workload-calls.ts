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

/** What each owner Read admits: its declaration and the receiver's own workload key. */
const RECEIVERS = {
  AUTH_ISSUANCE_SOURCE: {
    audience: 'commerce-customer-context',
    declarationKey: 'commerce.customer-context.portal-auth-issuance-source.read',
    workloadKey: 'commerce.customer-context.communications-source-assessment',
  },
  AUTH_PROTECTED_RELEASE: {
    audience: 'commerce-customer-context',
    declarationKey: 'commerce.customer-context.portal-auth-protected-release.read',
    workloadKey: 'commerce.customer-context.communications-protected-release',
  },
  PRIVACY_PRE_VERIFICATION: {
    audience: 'privacy',
    declarationKey: 'privacy.core.pre-verification-eligibility.read',
    workloadKey: 'privacy.core.communications-pre-verification-check',
  },
} as const satisfies Record<
  OwnerAsk,
  Pick<OntosRegisteredWorkloadCallInput, 'audience' | 'declarationKey' | 'workloadKey'>
>;

const callOf = (ask: OwnerAsk) => {
  const { entrypointKey, schemaVersion } = OWNER_ASKS[ask].provider;
  return {
    ...RECEIVERS[ask],
    entrypointKey,
    jobKey: HANDOFF_JOB,
    legalEntityScope: 'optional',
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
  { ...callOf('AUTH_ISSUANCE_SOURCE'), workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF },
  { ...callOf('AUTH_PROTECTED_RELEASE'), workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF },
  { ...callOf('PRIVACY_PRE_VERIFICATION'), workerKey: OWNER_ASK_CONSUMERS.PREPARE_HANDOFF },
  { ...callOf('AUTH_ISSUANCE_SOURCE'), sourceWorkloadKey: REQUEST_SOURCE },
  { ...callOf('PRIVACY_PRE_VERIFICATION'), sourceWorkloadKey: REQUEST_SOURCE },
] as const satisfies readonly OntosRegisteredWorkloadCallInput[];
