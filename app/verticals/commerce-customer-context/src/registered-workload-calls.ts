import type { OntosRegisteredWorkloadCallInput } from '@app/core-runtime';
import {
  b2bProjectionWorkloadCalls,
  guestProjectionWorkloadCalls,
} from './integrations/guest-projection-requirements.ts';

const commerceCustomerContextOrganizationIcoFactsRead = 'commerce.customer-context.organization-ico-facts.read';
const commerceCustomerContextSourceRead = 'commerce.customer-context.source-read';
const commerceCustomerContextSourceWrite = 'commerce.customer-context.source-write';
const integrationSymmyExecuteSymmyJob = 'integration.symmy.execute-symmy-job';
const portalAuthSourceWorker = 'commerce.customer-context.submit-portal-auth-communication-request';
const invitationSourceWorker = 'commerce.customer-context.submit-counterparty-invitation-communication-request';
const invitationOutcomeWorker = 'commerce.customer-context.observe-counterparty-invitation-communication-outcome';
const communicationsRequestSource = 'communications.core.request-source';
const communicationRequestSubmit = 'communications.core.communication-request.submit';
const invitationReleaseWorkload = 'commerce.customer-context.communications-invitation-release';
const partyRegistry = 'party-registry';
const invitationAssessmentWorkload = 'commerce.customer-context.communications-invitation-assessment';
const partyRegistryApiCounterpartyOrganizationIcoFacts = 'party.registry.api.counterparty-organization-ico-facts';
const partyRegistryApiSourceCounterpartyAdmission = 'party.registry.api.source-counterparty-admission';
const partyRegistryApiSourcePersonAdmission = 'party.registry.api.source-person-admission';
const partyRegistryCounterpartyOrganizationIcoFactsRead = 'party.registry.counterparty-organization-ico-facts.read';
const partyRegistrySourceCounterpartyAdmissionRead = 'party.registry.source-counterparty-admission.read';
const partyRegistrySourcePersonAdmissionRead = 'party.registry.source-person-admission.read';
const partyRegistrySourceRead = 'party.registry.source-read';
const privacyCoreApiOrganizationBusinessApplicability = 'privacy.core.api.organization-business-applicability';
const privacyCoreApiOrganizationProfileIcoApplicability = 'privacy.core.api.organization-profile-ico-applicability';
const privacyCoreApiSourceProcessingEligibility = 'privacy.core.api.source-processing-eligibility';
const privacyCoreOrganizationBusinessApplicabilityRead = 'privacy.core.organization-business-applicability.read';
const privacyCoreOrganizationBusinessCheck = 'privacy.core.organization-business-check';
const privacyCoreOrganizationProfileIcoApplicabilityRead = 'privacy.core.organization-profile-ico-applicability.read';
const privacyCoreOrganizationProfileIcoCheck = 'privacy.core.organization-profile-ico-check';
const privacyCoreSourceProcessingCheck = 'privacy.core.source-processing-check';
const privacyCoreSourceProcessingEligibilityRead = 'privacy.core.source-processing-eligibility.read';
const partyRegistryApiSourceAdmissionSet = 'party.registry.api.source-admission-set';
const partyRegistrySourceAdmissionSetRead = 'party.registry.source-admission-set.read';
const privacyCoreApiSourceProcessingEligibilitySet = 'privacy.core.api.source-processing-eligibility-set';
const privacyCoreSourceProcessingEligibilitySetRead = 'privacy.core.source-processing-eligibility-set.read';

/**
 * The registered-workload calls this module's credential makes; its manifest declares them. Each entry is verbatim
 * from the fixture named on it. The Shell keeps an entry only while the installed receiver declares its workload and
 * declaration, and a tenant still needs an active registration of that workload.
 */
export const commerceCustomerContextRegisteredWorkloadCalls = [
  {
    audience: 'party-registry',
    declarationKey: 'party.registry.customer-profile-export.read',
    entrypointKey: 'party.registry.api.customer-profile-export',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: 'commerce.customer-context.customer-export',
    workloadKey: 'party.registry.customer-export',
  },
  ...guestProjectionWorkloadCalls,
  ...b2bProjectionWorkloadCalls,
  // #1406 D1: the Portal Auth source worker submits each relayed, committed Communication Request to the public Communications
  // Action inside its own genuine delivery (no fixture names this call yet; its receiver admission is proven by the
  // Communications `registered-source-worker-admission` suite)
  {
    audience: 'communications',
    declarationKey: communicationRequestSubmit,
    entrypointKey: 'communications.core.submit-communication-request',
    jobKey: portalAuthSourceWorker,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: portalAuthSourceWorker,
    workloadKey: communicationsRequestSource,
  },
  // #1405: the invitation source worker submits the Communication Request of one committed invitation proof to the same public
  // Action under the same job, so `communications.core.request-source` keeps one holder
  {
    audience: 'communications',
    declarationKey: communicationRequestSubmit,
    entrypointKey: 'communications.core.submit-communication-request',
    jobKey: portalAuthSourceWorker,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: invitationSourceWorker,
    workloadKey: communicationsRequestSource,
  },
  // #1405 INV-COM-12: the invitation outcome observer asks the public Communications outcome feed what became of the request of
  // one committed proof, inside its own genuine delivery and under the same job, so `communications.core.request-source` keeps
  // one holder
  {
    audience: 'communications',
    declarationKey: 'communications.core.communication-outcome-feed.read',
    entrypointKey: 'communications.core.api.communication-outcome-feed',
    jobKey: portalAuthSourceWorker,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: invitationOutcomeWorker,
    workloadKey: communicationsRequestSource,
  },
  // #1406: the same source worker first binds the pre-verification Privacy subject of the relayed issuance through the public
  // Privacy Action, inside the same delivery, so the binding exists before Communications decides the request
  {
    audience: 'privacy',
    declarationKey: 'privacy.core.pre-verification-subject.bind',
    entrypointKey: 'privacy.core.bind-pre-verification-subject',
    jobKey: portalAuthSourceWorker,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: portalAuthSourceWorker,
    workloadKey: 'privacy.core.pre-verification-subject-source',
  },
  // #1405: before it submits, the invitation source worker binds the pre-verification Privacy subject of the invitation's
  // recipient through the same public Privacy Action, under the same job, so the receiver key keeps one holder
  {
    audience: 'privacy',
    declarationKey: 'privacy.core.pre-verification-subject.bind',
    entrypointKey: 'privacy.core.bind-pre-verification-subject',
    jobKey: portalAuthSourceWorker,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: invitationSourceWorker,
    workloadKey: 'privacy.core.pre-verification-subject-source',
  },
  // #1405: while it answers Communications about an invitation, the owner asks Party Registry for the e-mail of the one
  // Contact Point revision the invitation was bound to. Follow-ups of the Communications handoff job, so the system
  // Principal that already holds the incoming Read's key holds this one too.
  ...[invitationAssessmentWorkload, invitationReleaseWorkload].map((sourceWorkloadKey) => ({
    audience: partyRegistry,
    declarationKey: 'party.registry.contact-point-original-email.read',
    entrypointKey: 'party.registry.api.contact-point-original-email',
    jobKey: 'communications.core.message-handoff',
    legalEntityScope: 'optional' as const,
    schemaVersion: '1',
    sourceWorkloadKey,
    workloadKey: 'party.registry.invitation-original-address-read',
  })),
  // #1405: and whether that contact still belongs to the Counterparty's company, which admitted the invitation. The same
  // workload and job: the one system Principal that asks for the address asks this too.
  ...[invitationAssessmentWorkload, invitationReleaseWorkload].map((sourceWorkloadKey) => ({
    audience: partyRegistry,
    declarationKey: 'party.registry.contact-point-counterparty-link.read',
    entrypointKey: 'party.registry.api.contact-point-counterparty-link',
    jobKey: 'communications.core.message-handoff',
    legalEntityScope: 'required' as const,
    schemaVersion: '1',
    sourceWorkloadKey,
    workloadKey: 'party.registry.invitation-original-address-read',
  })),
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy
  {
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilityRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibility,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '2',
    sourceWorkloadKey: commerceCustomerContextSourceWrite,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy
  {
    audience: partyRegistry,
    declarationKey: partyRegistrySourcePersonAdmissionRead,
    entrypointKey: partyRegistryApiSourcePersonAdmission,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceWrite,
    workloadKey: partyRegistrySourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy
  {
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilityRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibility,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '2',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy
  {
    audience: partyRegistry,
    declarationKey: partyRegistrySourcePersonAdmissionRead,
    entrypointKey: partyRegistryApiSourcePersonAdmission,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: partyRegistrySourceRead,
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
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy
  {
    allowRecoverySource: true,
    audience: partyRegistry,
    declarationKey: partyRegistrySourcePersonAdmissionRead,
    entrypointKey: partyRegistryApiSourcePersonAdmission,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: partyRegistrySourceRead,
  },
  // origin/main 5608aae1d: symmy-c14-customer-assignment-fixture.mts — INTERNAL_C14 explicit Retail assignment retains its native command and admits only current minimal recovery after write retirement; organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: 'price-group-catalog',
    declarationKey: 'pricing.price-group-catalog.price-group.read.compatibility',
    entrypointKey: 'pricing.price-group-catalog.api.validate-price-group-compatibility',
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'forbidden',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceWrite,
    workloadKey: 'pricing.price-group-catalog.source-read',
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: 'privacy',
    declarationKey: privacyCoreOrganizationBusinessApplicabilityRead,
    entrypointKey: privacyCoreApiOrganizationBusinessApplicability,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceWrite,
    workloadKey: privacyCoreOrganizationBusinessCheck,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: 'privacy',
    declarationKey: privacyCoreOrganizationBusinessApplicabilityRead,
    entrypointKey: privacyCoreApiOrganizationBusinessApplicability,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: privacyCoreOrganizationBusinessCheck,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    allowRecoverySource: true,
    audience: 'privacy',
    declarationKey: privacyCoreOrganizationBusinessApplicabilityRead,
    entrypointKey: privacyCoreApiOrganizationBusinessApplicability,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: privacyCoreOrganizationBusinessCheck,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: 'privacy',
    declarationKey: privacyCoreOrganizationProfileIcoApplicabilityRead,
    entrypointKey: privacyCoreApiOrganizationProfileIcoApplicability,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceWrite,
    workloadKey: privacyCoreOrganizationProfileIcoCheck,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: 'privacy',
    declarationKey: privacyCoreOrganizationProfileIcoApplicabilityRead,
    entrypointKey: privacyCoreApiOrganizationProfileIcoApplicability,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: privacyCoreOrganizationProfileIcoCheck,
  },
  // symmy-route-bindings-main-contracts.test.ts — the Symmy customers and membership routes reach commerce.customer-context.requirement.organization-profile-ico-read-privacy, read when Symmy recovers a lost company ICO change
  {
    allowRecoverySource: true,
    audience: 'privacy',
    declarationKey: privacyCoreOrganizationProfileIcoApplicabilityRead,
    entrypointKey: privacyCoreApiOrganizationProfileIcoApplicability,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: privacyCoreOrganizationProfileIcoCheck,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    audience: partyRegistry,
    declarationKey: partyRegistryCounterpartyOrganizationIcoFactsRead,
    entrypointKey: partyRegistryApiCounterpartyOrganizationIcoFacts,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextOrganizationIcoFactsRead,
    workloadKey: partyRegistrySourceRead,
  },
  // origin/main 5608aae1d: organization-source-customer-owner-fixture.mts — actual source Organization completes customer onboarding, memberships, company ICO and governed name roundtrip without future UUID policy seeds
  {
    allowRecoverySource: true,
    audience: partyRegistry,
    declarationKey: partyRegistryCounterpartyOrganizationIcoFactsRead,
    entrypointKey: partyRegistryApiCounterpartyOrganizationIcoFacts,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextOrganizationIcoFactsRead,
    workloadKey: partyRegistrySourceRead,
  },
  // A bulk source Profile command proves all of its items with one set read per owner, before its transaction
  {
    audience: partyRegistry,
    declarationKey: partyRegistrySourceAdmissionSetRead,
    entrypointKey: partyRegistryApiSourceAdmissionSet,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceWrite,
    workloadKey: partyRegistrySourceRead,
  },
  {
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilitySetRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibilitySet,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceWrite,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // symmy-route-bindings-main-contracts.test.ts — the Symmy customers and membership routes reach commerce.customer-context.requirement.create-counterparty-profile-source-role
  {
    audience: partyRegistry,
    declarationKey: partyRegistrySourceCounterpartyAdmissionRead,
    entrypointKey: partyRegistryApiSourceCounterpartyAdmission,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceWrite,
    workloadKey: partyRegistrySourceRead,
  },
  // symmy-route-bindings-main-contracts.test.ts — the Symmy customers and membership routes reach commerce.customer-context.requirement.customer-profile-source-counterparty
  {
    audience: partyRegistry,
    declarationKey: partyRegistrySourceCounterpartyAdmissionRead,
    entrypointKey: partyRegistryApiSourceCounterpartyAdmission,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: partyRegistrySourceRead,
  },
  // symmy-route-bindings-main-contracts.test.ts — the Symmy customers and membership routes reach commerce.customer-context.requirement.customer-profile-source-counterparty, read when Symmy recovers a lost profile write
  {
    allowRecoverySource: true,
    audience: partyRegistry,
    declarationKey: partyRegistrySourceCounterpartyAdmissionRead,
    entrypointKey: partyRegistryApiSourceCounterpartyAdmission,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: partyRegistrySourceRead,
  },
  // symmy-customers-under-3s: a source-sync customer page proves every customer at once, through
  // commerce.customer-context.requirement.customer-profile-source-page-admissions and -page-privacy-set
  {
    audience: partyRegistry,
    declarationKey: partyRegistrySourceAdmissionSetRead,
    entrypointKey: partyRegistryApiSourceAdmissionSet,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: partyRegistrySourceRead,
  },
  {
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilitySetRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibilitySet,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
  // symmy-route-bindings-main-contracts.test.ts — the Symmy customers and membership routes reach
  // commerce.customer-context.requirement.customer-profile-source-admissions and -privacy-set, read when Symmy recovers
  {
    allowRecoverySource: true,
    audience: partyRegistry,
    declarationKey: partyRegistrySourceAdmissionSetRead,
    entrypointKey: partyRegistryApiSourceAdmissionSet,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: partyRegistrySourceRead,
  },
  {
    allowRecoverySource: true,
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilitySetRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibilitySet,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
    sourceWorkloadKey: commerceCustomerContextSourceRead,
    workloadKey: privacyCoreSourceProcessingCheck,
  },
] as const satisfies readonly OntosRegisteredWorkloadCallInput[];

/**
 * The executors this receiver enrolls per use (`resolveReceiverExecutorEnrollment`): for a listed use the gateway also
 * admits the platform's canonical company service principal of the workload when no system principal holds it. The
 * manifest publishes these; a deployment's boot self-check reads the same declaration.
 */
export const commerceCustomerContextExecutorEnrollments = [
  { uses: ['assertion'], workloadKey: 'commerce.customer-context.customer-export' },
  { uses: ['admission', 'assertion', 'recovery'], workloadKey: 'commerce.customer-context.source-write' },
  { uses: ['assertion', 'recovery'], workloadKey: 'commerce.customer-context.source-read' },
  { uses: ['assertion', 'recovery'], workloadKey: 'commerce.customer-context.organization-ico-facts.read' },
] as const satisfies readonly {
  readonly uses: readonly ('admission' | 'assertion' | 'recovery')[];
  readonly workloadKey: string;
}[];
