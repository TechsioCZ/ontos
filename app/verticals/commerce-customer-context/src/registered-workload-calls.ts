import type { OntosRegisteredWorkloadCallInput } from '@app/core-runtime';

const commerceCustomerContextOrganizationIcoFactsRead = 'commerce.customer-context.organization-ico-facts.read';
const commerceCustomerContextSourceRead = 'commerce.customer-context.source-read';
const commerceCustomerContextSourceWrite = 'commerce.customer-context.source-write';
const integrationSymmyExecuteSymmyJob = 'integration.symmy.execute-symmy-job';
const portalAuthSourceWorker = 'commerce.customer-context.submit-portal-auth-communication-request';
const partyRegistry = 'party-registry';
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
  // #1406 D1: the Portal Auth source worker submits each relayed, committed Communication Request to the public Communications
  // Action inside its own genuine delivery (no fixture names this call yet; its receiver admission is proven by the
  // Communications `registered-source-worker-admission` suite)
  {
    audience: 'communications',
    declarationKey: 'communications.core.communication-request.submit',
    entrypointKey: 'communications.core.submit-communication-request',
    jobKey: portalAuthSourceWorker,
    legalEntityScope: 'optional',
    schemaVersion: '1',
    workerKey: portalAuthSourceWorker,
    workloadKey: 'communications.core.request-source',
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
  // origin/main 5608aae1d: symmy-c14-customer-rules.mts — INTERNAL_C14 actual customer revisions and GET round-trip retain native targets under current Privacy
  {
    audience: 'privacy',
    declarationKey: privacyCoreSourceProcessingEligibilityRead,
    entrypointKey: privacyCoreApiSourceProcessingEligibility,
    jobKey: integrationSymmyExecuteSymmyJob,
    legalEntityScope: 'required',
    schemaVersion: '1',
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
    schemaVersion: '1',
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
    schemaVersion: '1',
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
] as const satisfies readonly OntosRegisteredWorkloadCallInput[];
