import type { OntosRegisteredWorkloadCallInput } from '@app/core-runtime';

const integrationSymmyExecuteSymmyJob = 'integration.symmy.execute-symmy-job';
const partyRegistrySourceRead = 'party.registry.source-read';
const partyRegistrySourceWrite = 'party.registry.source-write';
const privacyCoreApiOrganizationBusinessApplicability = 'privacy.core.api.organization-business-applicability';
const privacyCoreApiSourceProcessingEligibility = 'privacy.core.api.source-processing-eligibility';
const privacyCoreOrganizationBusinessApplicabilityRead = 'privacy.core.organization-business-applicability.read';
const privacyCoreOrganizationBusinessCheck = 'privacy.core.organization-business-check';
const privacyCoreSourceProcessingCheck = 'privacy.core.source-processing-check';
const privacyCoreSourceProcessingEligibilityRead = 'privacy.core.source-processing-eligibility.read';
const privacyCoreApiSourceProcessingEligibilitySet = 'privacy.core.api.source-processing-eligibility-set';
const privacyCoreSourceProcessingEligibilitySetRead = 'privacy.core.source-processing-eligibility-set.read';

/**
 * The registered-workload calls this module's credential makes; its manifest declares them. Each entry is verbatim
 * from the fixture named on it. The Shell keeps an entry only while the installed receiver declares its workload and
 * declaration, and a tenant still needs an active registration of that workload.
 */
export const partyRegistryRegisteredWorkloadCalls = [
  {
    audience: 'commerce-customer-context',
    declarationKey: 'commerce.customer-context.customer-profile.read',
    entrypointKey: 'commerce.customer-context.api.customer-profile-read',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: 'party.registry.customer-export',
    workloadKey: 'commerce.customer-context.customer-export',
  },
  {
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilityRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibility,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '2',
    sourceWorkloadKey: 'party.registry.customer-export',
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy
  {
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilityRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibility,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '2',
    sourceWorkloadKey: partyRegistrySourceWrite,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy
  {
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilityRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibility,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '2',
    sourceWorkloadKey: partyRegistrySourceRead,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // A bulk Party Action asks Privacy about all of its items once, before its transaction and its tenant lock.
  {
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilitySetRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibilitySet,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: partyRegistrySourceWrite,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // symmy-customers-under-3s: a source page's admission set and profile export set ask Privacy once per phase
  {
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilitySetRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibilitySet,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: partyRegistrySourceRead,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // symmy-route-bindings-main-contracts.test.ts — a customer read that recovers a Symmy job asks the admission set, which
  // reaches party.registry.requirement.api.source-admission-set-source-privacy-set
  {
    allowRecoverySource: true,
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilitySetRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibilitySet,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: partyRegistrySourceRead,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy
  {
    allowRecoverySource: true,
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilityRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibility,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '2',
    sourceWorkloadKey: partyRegistrySourceRead,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: 'privacy',
    declarationKey: privacyCoreOrganizationBusinessApplicabilityRead,
    entrypointKey: privacyCoreApiOrganizationBusinessApplicability,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: partyRegistrySourceWrite,
    workloadKey: privacyCoreOrganizationBusinessCheck,
  },
  // A current organization name export checks its declared current business context, not a write's recovery receipt.
  {
    audience: 'privacy',
    declarationKey: privacyCoreOrganizationBusinessApplicabilityRead,
    entrypointKey: privacyCoreApiOrganizationBusinessApplicability,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: partyRegistrySourceRead,
    workloadKey: privacyCoreOrganizationBusinessCheck,
  },
  // symmy-route-bindings-main-contracts.test.ts — the Symmy customers and membership routes reach party.registry.requirement.api.party-source-effect-receipt-organization-business-privacy, read when Symmy recovers a lost Party write
  {
    allowRecoverySource: true,
    audience: 'privacy',
    declarationKey: privacyCoreOrganizationBusinessApplicabilityRead,
    entrypointKey: privacyCoreApiOrganizationBusinessApplicability,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: partyRegistrySourceRead,
    workloadKey: privacyCoreOrganizationBusinessCheck,
  },
] as const satisfies readonly OntosRegisteredWorkloadCallInput[];

/**
 * The executors this receiver enrolls per use (`resolveReceiverExecutorEnrollment`): for a listed use the gateway also
 * admits the platform's canonical company service principal of the workload when no system principal holds it. The
 * manifest publishes these; a deployment's boot self-check reads the same declaration.
 */
export const partyRegistryExecutorEnrollments = [
  { uses: ['assertion'], workloadKey: 'party.registry.customer-export' },
  { uses: ['admission', 'assertion', 'recovery'], workloadKey: 'party.registry.source-write' },
  { uses: ['admission', 'assertion', 'recovery'], workloadKey: 'party.registry.source-read' },
] as const satisfies readonly {
  readonly uses: readonly ('admission' | 'assertion' | 'recovery')[];
  readonly workloadKey: string;
}[];
