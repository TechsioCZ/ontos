import { basketRef } from '../../search-evidence/withdrawal.mts';
import type { WithdrawalObservation } from '../../search-evidence/withdrawal.mts';
import { discoveryListing } from './commerce-search-discovery-answers.mts';
import { createHash } from 'node:crypto';
import { buildApplicationCompositionCatalog } from '@app/core-runtime';
import type { ApplicationComposition } from '@app/core-runtime';
import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect';

import { searchAcceptanceInventoryRevision } from '../../search-acceptance.mts';
import { commerceAcceptanceScenariosH } from '../../search-evidence/inventory-h.mts';
import { rollUpEvidence } from '../../search-evidence/rollup.mts';
import type { SearchEvidenceBasis } from '../../search-evidence/rollup.mts';
import {
  decodeSearchEvidenceFixtureManifest,
  decodeSearchEvidenceInventoryEntry,
  decodeSearchEvidenceRow,
  SearchEvidenceDecodeError,
  searchEvidenceRowKey,
} from '../../search-evidence/schema.mts';
import type { SearchEvidenceObservedSafeFieldsSchema } from '../../search-evidence/schema.mts';
import { discoveryMaximumPolicyRevision, maximumPolicyCaseCount } from './commerce-search-discovery-maximum.mts';
import type { DiscoveryMaximumPolicyProof } from './commerce-search-discovery-maximum.mts';
import { discoveryFieldsetRevision } from './commerce-search-discovery-fieldset.mts';
import type { DiscoveryFieldsetProof } from './commerce-search-discovery-fieldset.mts';
import { isDiscoveryCompatibilityProof } from './commerce-search-discovery-compatibility.mts';
import type { DiscoveryCompatibilityProof } from './commerce-search-discovery-compatibility.mts';
import type { DiscoveryAxis } from './commerce-search-discovery-expected.mts';
import {
  discoveryConfigurationRevision,
  discoveryPreviewRevision,
} from './commerce-search-discovery-configuration.mts';
import type { DiscoveryConfigurationProof } from './commerce-search-discovery-configuration.mts';
import {
  isDiscoveryGroupsProof,
  isDiscoveryMembershipProof,
  isDiscoveryPolicyIsolationProof,
  isDiscoveryProductsOnlyProof,
} from './commerce-search-discovery-groups.mts';
import type {
  DiscoveryGroupsProof,
  DiscoveryPolicyIsolationProof,
  DiscoveryProductsOnlyProof,
} from './commerce-search-discovery-groups.mts';
import { isDiscoveryDetailProof } from './commerce-search-discovery-detail.mts';
import type { DiscoveryDetailProof } from './commerce-search-discovery-detail.mts';
import {
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryLimitCorpus,
} from './commerce-search-discovery-expected.mts';
import { isDiscoveryGtinProof } from './commerce-search-discovery-code-evidence.mts';
import type { DiscoveryGtinProof } from './commerce-search-discovery-code-evidence.mts';
import { isDiscoveryGuestProof } from './commerce-search-discovery-guest.mts';
import type { DiscoveryGuestProof } from './commerce-search-discovery-guest.mts';
import {
  discoveryAfterHiddenRevision,
  discoveryHiddenRevision,
  isDiscoveryHiddenProof,
} from './commerce-search-discovery-hidden.mts';
import type { DiscoveryHiddenProof } from './commerce-search-discovery-hidden.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';
import { isDiscoveryInterruptionProof } from './commerce-search-discovery-interruption.mts';
import type { DiscoveryInterruptionProof } from './commerce-search-discovery-interruption.mts';
import { isDiscoveryInventoryProof } from './commerce-search-discovery-inventory.mts';
import type { DiscoveryInventoryProof } from './commerce-search-discovery-inventory.mts';
import { discoveryLexicalCounts, isDiscoveryLexicalProof } from './commerce-search-discovery-lexical.mts';
import type { DiscoveryLexicalProof } from './commerce-search-discovery-lexical.mts';
import { isDiscoveryLossProof } from './commerce-search-discovery-loss.mts';
import type { DiscoveryLossProof } from './commerce-search-discovery-loss.mts';
import { isDiscoveryDiagnosticsProof } from './commerce-search-discovery-diagnostics.mts';
import type { DiscoveryDiagnosticsProof } from './commerce-search-discovery-diagnostics.mts';
import { isDiscoveryReadAuditProof } from './commerce-search-discovery-read-audit.mts';
import type { DiscoveryReadAuditProof } from './commerce-search-discovery-read-audit.mts';
import { isDiscoveryRebuildProof } from './commerce-search-discovery-rebuild.mts';
import type { DiscoveryRebuildProof } from './commerce-search-discovery-rebuild.mts';
import { isDiscoveryRecoveryProof } from './commerce-search-discovery-recovery.mts';
import type { DiscoveryRecoveryProof } from './commerce-search-discovery-recovery.mts';
import { isDiscoveryRestrictionProof } from './commerce-search-discovery-restriction.mts';
import type { DiscoveryRestrictionProof } from './commerce-search-discovery-restriction.mts';
import { isDiscoveryPrivateFactsProof } from './commerce-search-discovery-private-facts.mts';
import type { DiscoveryPrivateFactsProof } from './commerce-search-discovery-private-facts.mts';
import {
  discoveryStaffRefusalCaseCount,
  isDiscoveryStaffRefusalProof,
} from './commerce-search-discovery-staff-refusal.mts';
import type { DiscoveryStaffRefusalProof } from './commerce-search-discovery-staff-refusal.mts';
import {
  isDiscoveryCursorProof,
  isDiscoveryLocaleProof,
  isDiscoveryOmissionProof,
  isDiscoveryOrderProof,
  isDiscoveryRevocationProof,
} from './commerce-search-discovery-cursor.mts';
import type {
  DiscoveryCursorProof,
  DiscoveryLocaleProof,
  DiscoveryOmissionProof,
  DiscoveryOrderProof,
  DiscoveryRevocationProof,
} from './commerce-search-discovery-cursor.mts';
import {
  discoveryQuestionCounts,
  isDiscoveryDualMatchProof,
  isDiscoveryQuestionsProof,
  isDiscoveryRelevanceProof,
  isDiscoverySubtreeProof,
} from './commerce-search-discovery-questions.mts';
import type { DiscoveryQuestionsProof } from './commerce-search-discovery-questions.mts';
import { isDiscoveryPublicationProof } from './commerce-search-discovery-publication.mts';
import type { DiscoveryPublicationProof } from './commerce-search-discovery-publication.mts';
import {
  discoveryRankingRestoredConfiguration,
  discoveryRankingRevision,
  isDiscoveryRankingProof,
} from './commerce-search-discovery-ranking.mts';
import type { DiscoveryRankingProof } from './commerce-search-discovery-ranking.mts';
import { isDiscoveryRetailProof, isDiscoverySubjectProof } from './commerce-search-discovery-retail.mts';
import type { DiscoveryRetailProof } from './commerce-search-discovery-retail.mts';
import { isDiscoveryTenantsProof } from './commerce-search-discovery-tenants.mts';
import type { DiscoveryTenantPair, DiscoveryTenantsProof } from './commerce-search-discovery-tenants.mts';

export const guestScenarioKey = 'commerce/#1704/H1-01/d24/NATIVE_COMPOSITION';
export const discoveryScenarioKey = 'commerce/#1704/H1-03/d24/NATIVE_COMPOSITION';
export const retailScenarioKey = 'commerce/#1704/H1-02/d24-retail/NATIVE_COMPOSITION';
export const gtinScenarioKey = 'commerce/#1704/H1-04/d24/NATIVE_COMPOSITION';
export const groupsScenarioKey = 'commerce/#1704/H1-05/d24/NATIVE_COMPOSITION';
export const defaultGroupsScenarioKey = 'commerce/#1704/H1-06/d24-default-groups/NATIVE_COMPOSITION';
export const productsOnlyScenarioKey = 'commerce/#1704/H1-06/d24-products-only/NATIVE_COMPOSITION';
export const detailScenarioKey = 'commerce/#1704/H1-07/d24/NATIVE_COMPOSITION';
export const foreignContextScenarioKey = 'commerce/#1704/H1-08/d24/NATIVE_COMPOSITION';
export const tenantAScenarioKey = 'commerce/#1705/H2-01/d24-tenant-a/NATIVE_COMPOSITION';
export const tenantBScenarioKey = 'commerce/#1705/H2-01/d24-tenant-b/NATIVE_COMPOSITION';
export const guestAScenarioKey = 'commerce/#1705/H2-02/d24-guest-a/NATIVE_COMPOSITION';
export const guestBScenarioKey = 'commerce/#1705/H2-02/d24-guest-b/NATIVE_COMPOSITION';
export const hiddenScenarioKey = 'commerce/#1705/H2-03/d24/NATIVE_COMPOSITION';
export const privateFactsScenarioKey = 'commerce/#1705/H2-06/d24/NATIVE_COMPOSITION';
export const staffRefusalScenarioKey = 'commerce/#1705/H2-07/d24/NATIVE_COMPOSITION';
export const policyIsolationScenarioKey = 'commerce/#1705/H2-08/d24/NATIVE_COMPOSITION';
export const previewScenarioKey = 'commerce/#1705/H2-09/d24/NATIVE_COMPOSITION';
export const cursorScenarioKey = 'commerce/#1705/H2-10/d24/NATIVE_COMPOSITION';
export const localeChangedScenarioKey = 'commerce/#1705/H2-05/d24-locale-changed/NATIVE_COMPOSITION';
export const revokedScenarioKey = 'commerce/#1705/H2-05/d24-revoked/NATIVE_COMPOSITION';
export const normalizedSkuScenarioKey = 'commerce/#1706/H3-01/d24/NATIVE_COMPOSITION';
export const attributedGtinScenarioKey = 'commerce/#1706/H3-02/d24/NATIVE_COMPOSITION';
export const historicalSkuScenarioKey = 'commerce/#1706/H3-03/d24/NATIVE_COMPOSITION';
export const dualMatchScenarioKey = 'commerce/#1706/H3-04/d24/NATIVE_COMPOSITION';
export const facetsScenarioKey = 'commerce/#1706/H3-05/d24/NATIVE_COMPOSITION';
export const subtreeScenarioKey = 'commerce/#1706/H3-06/d24/NATIVE_COMPOSITION';
export const publicationScenarioKey = 'commerce/#1706/H3-07/d24/NATIVE_COMPOSITION';
export const compatibilityScenarioKey = 'commerce/#1706/H3-08/d24/NATIVE_COMPOSITION';
export const fieldsetScenarioKey = 'commerce/#1706/H3-11/d24/NATIVE_COMPOSITION';
export const czechSlotsScenarioKey = 'commerce/#1706/H3-LEXICAL/d24-cs/NATIVE_COMPOSITION';
export const englishSlotsScenarioKey = 'commerce/#1706/H3-LEXICAL/d24-en/NATIVE_COMPOSITION';
export const blankScenarioKey = 'commerce/#1707/H4-01/d24/NATIVE_COMPOSITION';
export const invalidScenarioKey = 'commerce/#1707/H4-02/d24/NATIVE_COMPOSITION';
export const emptyScenarioKey = 'commerce/#1707/H4-03/d24/NATIVE_COMPOSITION';
export const partialOmissionScenarioKey = 'commerce/#1707/H4-04/d24/NATIVE_COMPOSITION';
export const allOmittedScenarioKey = 'commerce/#1707/H4-05/d24/NATIVE_COMPOSITION';
export const unavailableScenarioKey = 'commerce/#1707/H4-06/d24/NATIVE_COMPOSITION';
export const orderScenarioKey = 'commerce/#1707/H4-09/d24/NATIVE_COMPOSITION';
export const inventoryScenarioKey = 'commerce/#1707/H4-10/worker/NATIVE_COMPOSITION';
export const interruptionScenarioKey = 'commerce/#1707/H4-11/worker/NATIVE_COMPOSITION';
export const retryScenarioKey = 'commerce/#1707/H4-13/d24/NATIVE_COMPOSITION';
export const relevanceScenarioKey = 'commerce/#1708/H5-R01/d24/NATIVE_COMPOSITION';
export const rankingScenarioKey = 'commerce/#1708/H5-R02/d24/NATIVE_COMPOSITION';
export const czechLexicalScenarioKey = 'commerce/#1708/H5-R03/d24/NATIVE_COMPOSITION';
export const englishLexicalScenarioKey = 'commerce/#1708/H5-R04/d24/NATIVE_COMPOSITION';
export const safeRelevanceScenarioKey = 'commerce/#1708/H5-R05/d24/NATIVE_COMPOSITION';
export const facetRelevanceScenarioKey = 'commerce/#1708/H5-R06/d24/NATIVE_COMPOSITION';
export const defaultMembershipScenarioKey = 'commerce/#1708/H5-R08/d24-default-groups/NATIVE_COMPOSITION';
export const configuredMembershipScenarioKey = 'commerce/#1708/H5-R08/d24-products-only/NATIVE_COMPOSITION';
export const lossScenarioKey = 'commerce/#1708/H5-R09/d24/NATIVE_COMPOSITION';
export const maximumScenarioKey = 'commerce/#1708/H5-F05/d24/NATIVE_COMPOSITION';
export const readAuditScenarioKey = 'commerce/#1709/H6-01/native-sinks/NATIVE_COMPOSITION';
export const diagnosticsScenarioKey = 'commerce/#1709/H6-04/native-sinks/NATIVE_COMPOSITION';
export const rebuildScenarioKey = 'commerce/#1709/H6-05/operator/NATIVE_COMPOSITION';
export const recoveryAScenarioKey = 'commerce/#1709/H6-06/operator-recovered-scope/NATIVE_COMPOSITION';
export const recoveryBScenarioKey = 'commerce/#1709/H6-06/operator-unaffected-scope/NATIVE_COMPOSITION';
export const restrictionScenarioKey = 'commerce/#1709/H6-07/operator/NATIVE_COMPOSITION';
const operationsFixture = 'd24-operations';
const ownerJourney = { fixtureId: 'd24-owner-journey', subject: 'guest' };
const isolation = { fixtureId: 'disclosure-isolation', subject: 'guest' };
const correctness = { fixtureId: 'structured-correctness', subject: 'guest' };
const outcomes = { fixtureId: 'truthful-outcomes', subject: 'guest' };
const scenarios = {
  allOmitted: { ...outcomes, key: allOmittedScenarioKey },
  attributedGtin: { ...correctness, key: attributedGtinScenarioKey },
  blank: { ...outcomes, key: blankScenarioKey },
  compatibility: { ...correctness, key: compatibilityScenarioKey },
  configuredMembership: { ...correctness, key: configuredMembershipScenarioKey },
  cursor: { ...isolation, key: cursorScenarioKey },
  czechLexical: { ...correctness, key: czechLexicalScenarioKey },
  czechSlots: { ...correctness, key: czechSlotsScenarioKey },
  defaultGroups: { ...ownerJourney, key: defaultGroupsScenarioKey },
  defaultMembership: { ...correctness, key: defaultMembershipScenarioKey },
  detail: { ...ownerJourney, key: detailScenarioKey },
  diagnostics: { fixtureId: operationsFixture, key: diagnosticsScenarioKey, subject: 'operator' },
  dualMatch: { ...correctness, key: dualMatchScenarioKey },
  empty: { ...outcomes, key: emptyScenarioKey },
  englishLexical: { ...correctness, key: englishLexicalScenarioKey },
  englishSlots: { ...correctness, key: englishSlotsScenarioKey },
  facetRelevance: { ...correctness, key: facetRelevanceScenarioKey },
  facets: { ...correctness, key: facetsScenarioKey },
  fieldset: { ...correctness, key: fieldsetScenarioKey },
  foreignContext: { ...ownerJourney, key: foreignContextScenarioKey },
  groups: { ...ownerJourney, key: groupsScenarioKey },
  guest: { ...ownerJourney, key: guestScenarioKey },
  guestA: { ...isolation, key: guestAScenarioKey },
  guestB: { ...isolation, key: guestBScenarioKey },
  hidden: { ...isolation, key: hiddenScenarioKey },
  historicalSku: { ...correctness, key: historicalSkuScenarioKey },
  interruption: { ...outcomes, key: interruptionScenarioKey },
  invalid: { ...outcomes, key: invalidScenarioKey },
  inventory: { ...outcomes, key: inventoryScenarioKey },
  localeChanged: { ...isolation, key: localeChangedScenarioKey },
  loss: { ...correctness, key: lossScenarioKey },
  maximum: { ...correctness, key: maximumScenarioKey },
  normalizedSku: { ...correctness, key: normalizedSkuScenarioKey },
  order: { ...outcomes, key: orderScenarioKey },
  packaging: { ...ownerJourney, key: gtinScenarioKey },
  partialOmission: { ...outcomes, key: partialOmissionScenarioKey },
  policyIsolation: { ...isolation, key: policyIsolationScenarioKey },
  preview: { ...isolation, key: previewScenarioKey },
  privateFacts: { ...isolation, key: privateFactsScenarioKey },
  productsOnly: { ...ownerJourney, key: productsOnlyScenarioKey },
  publication: { ...correctness, key: publicationScenarioKey },
  ranking: { ...correctness, key: rankingScenarioKey },
  readAudit: { fixtureId: operationsFixture, key: readAuditScenarioKey, subject: 'guest' },
  rebuild: { fixtureId: operationsFixture, key: rebuildScenarioKey, subject: 'operator' },
  recoveryA: { fixtureId: operationsFixture, key: recoveryAScenarioKey, subject: 'operator' },
  recoveryB: { fixtureId: operationsFixture, key: recoveryBScenarioKey, subject: 'operator' },
  relevance: { ...correctness, key: relevanceScenarioKey },
  restriction: { fixtureId: operationsFixture, key: restrictionScenarioKey, subject: 'operator' },
  retail: { ...ownerJourney, key: retailScenarioKey, subject: 'retail' },
  retry: { ...outcomes, key: retryScenarioKey },
  revoked: { ...isolation, key: revokedScenarioKey },
  safeRelevance: { ...correctness, key: safeRelevanceScenarioKey },
  sku: { ...ownerJourney, key: discoveryScenarioKey },
  staffRefusal: { ...isolation, key: staffRefusalScenarioKey },
  subtree: { ...correctness, key: subtreeScenarioKey },
  tenantA: { ...isolation, key: tenantAScenarioKey },
  tenantB: { ...isolation, key: tenantBScenarioKey },
  unavailable: { ...outcomes, key: unavailableScenarioKey },
} as const;
const commonOwners = new Map([
  ['assortment', 'commerce.assortment'],
  ['catalog', 'commerce.catalog'],
  ['commerce-cart', 'commerce.cart'],
  ['commerce-customer-context', 'commerce.customer-context'],
  ['commerce-market-catalog', 'commerce.market-catalog'],
  ['commerce-search', 'commerce.search'],
  ['commerce-storefront-api', 'commerce.storefront-api'],
  ['content', 'commerce.content'],
  ['storefront-registry', 'commerce.storefront-registry'],
]);
const metricOwners = new Map([
  ...commonOwners,
  ['availability', 'commerce.availability'],
  ['inventory', 'commerce.inventory'],
  ['pricing', 'commerce.pricing'],
  ['price-group-catalog', 'pricing.price-group-catalog'],
]);
const oracle = { id: 'guest-czech-mug', revision: 1 } as const;
const facts = discoveryExpectedFacts[oracle.id][oracle.revision];
const questions = ['exactSku', 'title'] as const;
const uuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const validCatalog = Schema.is(
  Schema.Struct({ hidden: uuid, hiddenVariant: uuid, permitted: uuid, permittedVariant: uuid }),
);
const artifactPath = Schema.is(Schema.String.check(Schema.isPattern(/^[a-zA-Z\d][\w.-]*(?:\/[a-zA-Z\d][\w.-]*)*$/u)));
const rejected = () => new SearchEvidenceDecodeError({});

interface DiscoveryBasis extends Omit<SearchEvidenceBasis, 'configRevision'> {
  readonly artifactRef: string;
  readonly catalog: Parameters<typeof verifyDiscoveryListing>[0];
  readonly composition: ApplicationComposition;
}

interface ProductsOnlyObservation {
  readonly configurationProof: DiscoveryConfigurationProof;
  readonly groupsProof: DiscoveryGroupsProof;
  readonly productsOnlyProof: DiscoveryProductsOnlyProof;
}
interface InventoryObservation {
  readonly initialProjectionRevision: string;
  readonly inventoryProductId: string;
  readonly inventoryProof: DiscoveryInventoryProof;
  readonly inventoryStartRevision: string;
  readonly inventoryVariantId: string;
  readonly knownVariantId: string;
  readonly rankingProductIds: readonly string[];
}
interface InterruptionObservation extends InventoryObservation {
  readonly interruptionProof: DiscoveryInterruptionProof;
  readonly interruptionStartRevision: string;
}
interface LossObservation {
  readonly initialProjectionRevision: string;
  readonly lossProof: DiscoveryLossProof;
}
interface LocaleObservation {
  readonly englishProjectionRevision: string;
  readonly localeProof: DiscoveryLocaleProof;
}
interface CompatibilityObservation {
  readonly axis: DiscoveryAxis;
  readonly compatibilityProof: DiscoveryCompatibilityProof;
  readonly limitProductIds: readonly string[];
  readonly policyIsolationProof: DiscoveryPolicyIsolationProof;
}
interface RelevanceObservation {
  readonly axis: DiscoveryAxis;
  readonly gtinVariantId: string;
  readonly limitProductIds: readonly string[];
}
interface DualMatchObservation {
  readonly dualVariantId: string;
  readonly limitProductIds: readonly string[];
}
interface BrowseObservation {
  readonly browseCategory: string;
  readonly browseChild: string;
  readonly limitProductIds: readonly string[];
}
interface RankingObservation {
  readonly rankingProductIds: readonly string[];
  readonly rankingProof: DiscoveryRankingProof;
}
interface TenantObservation {
  readonly tenants: DiscoveryTenantPair;
  readonly tenantsProof: DiscoveryTenantsProof;
}

interface RecoveryObservation {
  readonly recoveredEnglishRevision: string;
  readonly recoveredRevision: string;
  readonly recoveryProof: DiscoveryRecoveryProof;
}

type DiscoveryJourney = TenantObservation &
  RecoveryObservation &
  Omit<DiscoveryBasis, 'artifactRef' | 'buildSha' | 'runId'> &
  LocaleObservation &
  InterruptionObservation &
  LossObservation &
  DualMatchObservation &
  RelevanceObservation &
  CompatibilityObservation &
  BrowseObservation &
  RankingObservation &
  ProductsOnlyObservation & {
    readonly cursorProof: DiscoveryCursorProof;
    readonly detailProof: DiscoveryDetailProof;
    readonly diagnosticsProof: DiscoveryDiagnosticsProof;
    readonly fieldsetProof: DiscoveryFieldsetProof;
    readonly gtinProof: DiscoveryGtinProof;
    readonly guestProof: DiscoveryGuestProof;
    readonly hiddenProof: DiscoveryHiddenProof;
    readonly lexicalProof: DiscoveryLexicalProof;
    readonly maximumPolicyProof: DiscoveryMaximumPolicyProof;
    readonly maximumProductIds: readonly string[];
    readonly omissionProof: DiscoveryOmissionProof;
    readonly orderProof: DiscoveryOrderProof;
    readonly privateFactsProof: DiscoveryPrivateFactsProof;
    readonly publicationProof: DiscoveryPublicationProof;
    readonly questionsProof: DiscoveryQuestionsProof;
    readonly readAuditProof: DiscoveryReadAuditProof;
    readonly rebuildProof: DiscoveryRebuildProof;
    readonly restrictionProof: DiscoveryRestrictionProof;
    readonly retailProfileId: string;
    readonly retailProof: DiscoveryRetailProof;
    readonly revocationProof: DiscoveryRevocationProof;
    readonly staffRefusalProof: DiscoveryStaffRefusalProof;
  };
type RestoredObservation = RankingObservation &
  TenantObservation &
  ProductsOnlyObservation &
  Pick<DiscoveryJourney, 'englishProjectionRevision' | 'hiddenProof' | 'limitProductIds'>;
type DiscoveryAnswers = Pick<DiscoveryBasis, 'catalog' | 'projectionRevision'> &
  (
    | (Pick<
        DiscoveryJourney,
        'axis' | 'composition' | 'groupsProof' | 'hiddenProof' | 'limitProductIds' | 'tenants'
      > & {
        readonly scenario: 'hidden';
      })
    | {
        readonly groupsProof: DiscoveryGroupsProof;
        readonly privateFactsProof: DiscoveryPrivateFactsProof;
        readonly scenario: 'privateFacts';
      }
    | {
        readonly groupsProof: DiscoveryGroupsProof;
        readonly guestProof: DiscoveryGuestProof;
        readonly scenario: 'staffRefusal';
        readonly staffRefusalProof: DiscoveryStaffRefusalProof;
      }
    | {
        readonly configurationProof: DiscoveryConfigurationProof;
        readonly cursorProof: DiscoveryCursorProof;
        readonly groupsProof: DiscoveryGroupsProof;
        readonly scenario: 'cursor';
      }
    | {
        readonly englishProjectionRevision: string;
        readonly groupsProof: DiscoveryGroupsProof;
        readonly publicationProof: DiscoveryPublicationProof;
        readonly scenario: 'publication';
      }
    | (Pick<DiscoveryJourney, 'configurationProof' | 'groupsProof' | 'tenants' | 'rankingProductIds'> & {
        readonly scenario: 'preview';
      })
    | (ProductsOnlyObservation &
        LocaleObservation & { readonly cursorProof: DiscoveryCursorProof } & (
          | { readonly scenario: 'localeChanged' }
          | (CompatibilityObservation & {
              readonly guestProof: DiscoveryGuestProof;
              readonly retailProof: DiscoveryRetailProof;
              readonly scenario: 'retry';
            })
        ))
    | (RestoredObservation & {
        readonly cursorProof: DiscoveryCursorProof;
        readonly detailProof: DiscoveryDetailProof;
        readonly revocationProof: DiscoveryRevocationProof;
      } & (
          | { readonly scenario: 'revoked' }
          | { readonly orderProof: DiscoveryOrderProof; readonly scenario: 'order' }
          | {
              readonly omissionProof: DiscoveryOmissionProof;
              readonly orderProof: DiscoveryOrderProof;
              readonly scenario: 'partialOmission' | 'allOmitted';
            }
        ))
    | ({
        readonly groupsProof: DiscoveryGroupsProof;
        readonly guestProof: DiscoveryGuestProof;
        readonly questionsProof: DiscoveryQuestionsProof;
      } & (
        | { readonly scenario: 'normalizedSku' }
        | { readonly scenario: 'historicalSku' }
        | (DualMatchObservation & { readonly scenario: 'dualMatch' })
        | (RelevanceObservation & { readonly scenario: 'relevance' })
        | (BrowseObservation & { readonly scenario: 'subtree' })
        | { readonly scenario: 'blank' }
        | { readonly scenario: 'empty' }
        | { readonly scenario: 'invalid' }
        | { readonly gtinProof: DiscoveryGtinProof; readonly scenario: 'attributedGtin' }
      ))
    | (RestoredObservation & { readonly detailProof: DiscoveryDetailProof; readonly scenario: 'detail' })
    | (ProductsOnlyObservation & {
        readonly policyIsolationProof: DiscoveryPolicyIsolationProof;
        readonly scenario: 'policyIsolation';
      })
    | (ProductsOnlyObservation & {
        readonly guestProof: DiscoveryGuestProof;
        readonly policyIsolationProof: DiscoveryPolicyIsolationProof;
        readonly scenario: 'unavailable';
      })
    | (ProductsOnlyObservation &
        CompatibilityObservation &
        (
          | { readonly scenario: 'compatibility' }
          | { readonly scenario: 'facets' }
          | (BrowseObservation & {
              readonly questionsProof: DiscoveryQuestionsProof;
              readonly scenario: 'facetRelevance';
            })
        ))
    | (ProductsOnlyObservation & { readonly scenario: 'productsOnly' })
    | (ProductsOnlyObservation & { readonly limitProductIds: readonly string[] } & (
          | (TenantObservation & { readonly englishProjectionRevision: string } & (
                | (RankingObservation & { readonly scenario: 'ranking' })
                | { readonly scenario: 'tenantA' }
                | { readonly scenario: 'tenantB' }
                | { readonly scenario: 'guestA' }
                | { readonly scenario: 'guestB' }
                | (CompatibilityObservation & { readonly scenario: 'foreignContext' })
                | (CompatibilityObservation &
                    RankingObservation & {
                      readonly fieldsetProof: DiscoveryFieldsetProof;
                      readonly scenario: 'fieldset';
                    })
                | (RelevanceObservation &
                    Pick<
                      DiscoveryJourney,
                      | 'compatibilityProof'
                      | 'gtinProof'
                      | 'privateFactsProof'
                      | 'publicationProof'
                      | 'questionsProof'
                      | 'retailProfileId'
                      | 'retailProof'
                    > & { readonly scenario: 'safeRelevance' })
              ))
          | ({ readonly englishProjectionRevision: string; readonly lexicalProof: DiscoveryLexicalProof } & (
              | { readonly scenario: 'czechLexical' }
              | { readonly scenario: 'czechSlots' }
              | { readonly scenario: 'englishLexical' }
              | { readonly scenario: 'englishSlots' }
            ))
          | { readonly scenario: 'configuredMembership' }
          | { readonly scenario: 'defaultMembership' }
        ))
    | (RelevanceObservation &
        BrowseObservation &
        DualMatchObservation &
        Pick<
          DiscoveryJourney,
          | 'composition'
          | 'groupsProof'
          | 'tenants'
          | 'questionsProof'
          | 'maximumPolicyProof'
          | 'maximumProductIds'
          | 'rankingProductIds'
        > & {
          readonly scenario: 'maximum';
        })
    | { readonly groupsProof: DiscoveryGroupsProof; readonly scenario: 'defaultGroups' }
    | { readonly groupsProof: DiscoveryGroupsProof; readonly scenario: 'groups' }
    | (InventoryObservation & { readonly scenario: 'inventory' })
    | (InterruptionObservation & { readonly scenario: 'interruption' })
    | (LossObservation & { readonly guestProof: DiscoveryGuestProof; readonly scenario: 'loss' })
    | {
        readonly composition: ApplicationComposition;
        readonly diagnosticsProof: DiscoveryDiagnosticsProof;
        readonly englishProjectionRevision: string;
        readonly scenario: 'diagnostics';
        readonly tenants: DiscoveryTenantPair;
      }
    | {
        readonly composition: ApplicationComposition;
        readonly guestProof: DiscoveryGuestProof;
        readonly readAuditProof: DiscoveryReadAuditProof;
        readonly scenario: 'readAudit';
        readonly tenants: DiscoveryTenantPair;
      }
    | (LossObservation & {
        readonly composition: ApplicationComposition;
        readonly rebuildProof: DiscoveryRebuildProof;
        readonly scenario: 'rebuild';
        readonly tenants: DiscoveryTenantPair;
      })
    | (RecoveryObservation &
        RestoredObservation &
        Pick<DiscoveryJourney, 'composition' | 'diagnosticsProof'> &
        (
          | { readonly scenario: 'recoveryA' }
          | { readonly scenario: 'recoveryB' }
          | (Pick<
              DiscoveryJourney,
              'cursorProof' | 'detailProof' | 'lexicalProof' | 'restrictionProof' | 'revocationProof'
            > & { readonly scenario: 'restriction' })
        ))
    | { readonly guestProof: DiscoveryGuestProof; readonly scenario: 'guest' }
    | { readonly guestProof: DiscoveryGuestProof; readonly scenario: 'sku' }
    | { readonly gtinProof: DiscoveryGtinProof; readonly scenario: 'packaging' }
    | { readonly retailProof: DiscoveryRetailProof; readonly scenario: 'retail' }
  );
type DiscoveryEvidenceInput = DiscoveryBasis & DiscoveryAnswers;

const recoveryLabels = ['recoveredSeller', 'unverifiedSeller', 'czechLane', 'englishLane'];
const colorControls = ['redVariant', 'blueVariant', 'colorAxis', 'redValue', 'blueValue', 'redSku'];
const setProducts = discoveryLimitCorpus.products.map((_, index) => `setProduct${index + 1}`);
const czechLabels = ['setProduct4', 'czechRule'];
const englishLabels = ['setProduct4', 'setProduct5', 'permitted', 'englishRule'];
const compatibilityLabels = ['setProduct6', ...colorControls, 'sizeAxis', 'smallValue', 'largeValue'];
const facetLabels = [...compatibilityLabels, 'capacityAxis', 'mlUnit', 'incompatibleUnit'];
const subtreeLabels = ['browseCategory', 'browseChild', 'permitted', 'hidden', ...setProducts];
const guestLabels = ['permitted', 'hidden', 'denied', 'secondProduct1', 'secondProduct2'];
const tenantLabels = [
  'permitted',
  'permittedVariant',
  'setProduct1',
  'setProduct3',
  'setProduct5',
  'englishRule',
  'secondProduct1',
  'secondVariant1',
  'secondProduct2',
  'sharedSku',
  'sharedApp',
];
const scenarioLabels = new Map<DiscoveryAnswers['scenario'], readonly string[]>([
  [
    'maximum',
    [...subtreeLabels, 'redVariant', 'redSku', 'gtinVariant', 'variantGtin', 'maximumPolicy', 'restoredDefaults'],
  ],
  ['readAudit', ['guestTitle', 'guestSku', 'edgeRecords', 'noSearchHistory']],
  ['diagnostics', ['authorizedOperator', 'deniedOperator', 'czechLane', 'englishLane']],
  ['rebuild', ['permitted', 'permittedVariant', 'rebuildScope', 'unauthorizedStaff']],
  ['recoveryA', recoveryLabels],
  ['recoveryB', recoveryLabels],
  ['restriction', ['endedAllow', 'currentDeny', 'czechLane', 'englishLane']],
  ['tenantA', tenantLabels],
  ['tenantB', tenantLabels],
  ['guestA', guestLabels],
  ['guestB', guestLabels],
  [
    'hidden',
    [
      'permitted',
      'hidden',
      'permittedCategory',
      'selectedPage',
      'selectedArticle',
      ...setProducts,
      'colorAxis',
      'sizeAxis',
      'capacityAxis',
    ],
  ],
  ['foreignContext', [...tenantLabels, 'setProduct6', ...colorControls]],
  ['compatibility', compatibilityLabels],
  ['czechLexical', czechLabels],
  ['czechSlots', czechLabels],
  ['dualMatch', ['setProduct2', 'setVariant2', 'dualSku']],
  ['englishLexical', englishLabels],
  ['englishSlots', englishLabels],
  ['facetRelevance', [...new Set([...facetLabels, ...subtreeLabels])]],
  ['facets', facetLabels],
  [
    'fieldset',
    [
      'selectedPage',
      'secondPage',
      'sharedApp',
      'secondProduct1',
      'setProduct6',
      'colorAxis',
      'sizeAxis',
      'capacityAxis',
      'rankProduct2',
      'rankProduct3',
      'rankingRule',
    ],
  ],
  ['interruption', ['permitted', 'permittedVariant', 'interruptedStage', 'resumedGeneration']],
  ['inventory', ['rankProduct1', 'knownVariant', 'revokedSku', 'inventoryProduct', 'inventoryVariant', 'newSku']],
  ['policyIsolation', ['privateDefinition', 'privateAttribute', 'permitted', ...setProducts]],
  ['preview', ['permitted', 'hidden', 'rankProduct2', 'rankProduct3', 'rankingRule']],
  ['privateFacts', ['selectedPage', 'draftPage', 'internalTitle', 'setProduct1', 'unpublishedSku']],
  ['publication', ['currentPage', 'successorDraft', 'withdrawnPage']],
  [
    'ranking',
    ['rankProduct1', 'rankProduct2', 'rankProduct3', 'rankProduct4', 'rankProduct5', 'rankProduct6', 'rankingRule'],
  ],
  ['relevance', ['setProduct4', 'setProduct5', 'setProduct6', 'redVariant', 'redSku', 'gtinVariant', 'variantGtin']],
  [
    'safeRelevance',
    [
      'hidden',
      'denied',
      'draftPage',
      'withdrawnPage',
      'secondProduct1',
      'retailDenied',
      'sharedSku',
      'permittedPackage',
      'absentVariant',
    ],
  ],
  ['staffRefusal', ['permitted', 'operator', 'absentOperator']],
  ['subtree', subtreeLabels],
]);
const fixtureLabels = (scenario: DiscoveryAnswers['scenario']) => {
  const fixed = scenarioLabels.get(scenario);
  if (fixed !== undefined) {
    return fixed;
  }
  if (['cursor', 'order', 'partialOmission', 'allOmitted'].includes(scenario)) {
    return setProducts;
  }
  const labels: string[] = [...facts.exactSku.visibleProducts, facts.exactSku.exactTarget.variantId];
  if (scenario === 'revoked' || scenario === 'localeChanged') {
    labels.push(...setProducts);
  }
  if (scenario === 'retry') {
    labels.push(...colorControls);
  }
  if (scenario === 'loss') {
    labels.push('skuLookupGrant');
  }
  if (scenario === 'historicalSku') {
    labels.push('formerSku');
  }
  if (scenario === 'blank') {
    labels.push('browseCategory');
  }
  if (scenario === 'packaging' || scenario === 'attributedGtin') {
    labels.push('permittedPackage');
  }
  const usesGroupLimits = [
    'productsOnly',
    'defaultGroups',
    'unavailable',
    'retry',
    'defaultMembership',
    'configuredMembership',
  ].includes(scenario);
  if (usesGroupLimits || scenario === 'groups') {
    labels.push('permittedCategory', 'selectedPage', 'selectedArticle');
  }
  if (usesGroupLimits) {
    labels.push(
      ...setProducts,
      ...discoveryLimitCorpus.categories.map((_, index) => `setCategory${index + 1}`),
      ...discoveryLimitCorpus.content.map((_, index) => `setPublication${index + 1}`),
    );
  }
  return labels;
};

const lexicalCounts = {
  ...discoveryLexicalCounts,
  czechSlots: discoveryLexicalCounts.czechLexical,
  englishSlots: discoveryLexicalCounts.englishLexical,
};

const isRecoveryAnswer = (input: DiscoveryAnswers) =>
  input.scenario === 'recoveryA' || input.scenario === 'recoveryB' || input.scenario === 'restriction';
const isOperationsAnswer = (input: DiscoveryAnswers) =>
  input.scenario === 'readAudit' ||
  input.scenario === 'diagnostics' ||
  input.scenario === 'rebuild' ||
  isRecoveryAnswer(input);
const isGuestTenantAnswer = (input: DiscoveryAnswers) => input.scenario === 'guestA' || input.scenario === 'guestB';
const isTenantAnswer = (input: DiscoveryAnswers) =>
  input.scenario === 'tenantA' ||
  input.scenario === 'tenantB' ||
  isGuestTenantAnswer(input) ||
  input.scenario === 'foreignContext' ||
  input.scenario === 'fieldset' ||
  input.scenario === 'safeRelevance';

const isLexicalAnswer = (input: DiscoveryAnswers) =>
  input.scenario === 'czechLexical' ||
  input.scenario === 'czechSlots' ||
  input.scenario === 'englishLexical' ||
  input.scenario === 'englishSlots';

const usesCompatibilityProof = (input: DiscoveryAnswers) =>
  input.scenario === 'compatibility' ||
  input.scenario === 'facets' ||
  input.scenario === 'facetRelevance' ||
  input.scenario === 'retry';

type ConfigurationInput = DiscoveryAnswers & Pick<DiscoveryBasis, 'composition'>;
const rankingConfiguration = (input: Extract<ConfigurationInput, { readonly scenario: 'fieldset' | 'ranking' }>) => {
  const initial = discoveryConfigurationRevision(
    input.configurationProof,
    input.groupsProof,
    input.composition.revision,
  );
  const changes = discoveryRankingRevision(input.rankingProof, input);
  return initial === null || changes === null
    ? null
    : createHash('sha256').update(initial).update(changes).digest('hex');
};

const fieldsetConfiguration = (input: Extract<ConfigurationInput, { readonly scenario: 'fieldset' }>) => {
  const first = rankingConfiguration(input);
  const second = discoveryFieldsetRevision(input.fieldsetProof, input);
  return first === null || second === null ? null : createHash('sha256').update(`a:${first}:b:${second}`).digest('hex');
};

const isMembershipAnswer = (input: DiscoveryAnswers) =>
  input.scenario === 'defaultMembership' || input.scenario === 'configuredMembership';

const usesProductsOnlyPolicy = (input: DiscoveryAnswers) =>
  input.scenario === 'productsOnly' ||
  isTenantAnswer(input) ||
  isLexicalAnswer(input) ||
  input.scenario === 'unavailable' ||
  input.scenario === 'policyIsolation' ||
  input.scenario === 'cursor' ||
  usesCompatibilityProof(input) ||
  input.scenario === 'localeChanged';

const verifiedConfiguration = (input: ConfigurationInput) => {
  if (input.scenario === 'hidden') {
    return discoveryHiddenRevision(input.hiddenProof, input);
  }
  if (input.scenario === 'preview') {
    return discoveryPreviewRevision(input.configurationProof, input.groupsProof, {
      compositionRevision: input.composition.revision,
      hiddenProductId: input.catalog.hidden,
      productId: input.catalog.permitted,
      rankingProductIds: input.rankingProductIds,
      storefrontAppId: input.tenants.first.storefrontAppId,
      tenantId: input.tenants.first.tenantId,
    });
  }
  if (
    isRecoveryAnswer(input) ||
    input.scenario === 'detail' ||
    input.scenario === 'revoked' ||
    input.scenario === 'order' ||
    input.scenario === 'partialOmission' ||
    input.scenario === 'allOmitted'
  ) {
    const restored = discoveryRankingRestoredConfiguration(input.rankingProof, input);
    return restored === null ||
      discoveryConfigurationRevision(restored, input.groupsProof, input.composition.revision) === null
      ? null
      : discoveryAfterHiddenRevision(input.hiddenProof, restored);
  }
  if (input.scenario === 'maximum') {
    return discoveryMaximumPolicyRevision(input.maximumPolicyProof, input);
  }
  if (input.scenario === 'ranking') {
    return rankingConfiguration(input);
  }
  if (input.scenario === 'fieldset') {
    return fieldsetConfiguration(input);
  }
  if (isMembershipAnswer(input)) {
    const activated = discoveryConfigurationRevision(
      input.configurationProof,
      input.groupsProof,
      input.composition.revision,
    );
    // The pair is one experiment, but the default half predates the configuration change.
    return activated !== null && input.scenario === 'defaultMembership' ? input.composition.revision : activated;
  }
  return usesProductsOnlyPolicy(input)
    ? discoveryConfigurationRevision(input.configurationProof, input.groupsProof, input.composition.revision)
    : input.composition.revision;
};

const projectionPin = (input: DiscoveryEvidenceInput) => {
  if (isRecoveryAnswer(input)) {
    return `a:cs-CZ:${input.recoveredRevision}:en-US:${input.recoveredEnglishRevision}:b:unverified`;
  }
  if (isTenantAnswer(input) || input.scenario === 'ranking') {
    return `a:cs-CZ:${input.projectionRevision}:en-US:${input.englishProjectionRevision}:b:cs-CZ:${input.tenants.second.projectionRevision}:en-US:${input.tenants.second.englishProjectionRevision}`;
  }
  if (input.scenario === 'interruption') {
    return `before:${input.interruptionStartRevision}:after:${input.inventoryStartRevision}`;
  }
  if (input.scenario === 'inventory') {
    return `before:${input.inventoryStartRevision}:after:${input.initialProjectionRevision}`;
  }
  if (input.scenario === 'loss' || input.scenario === 'rebuild') {
    return `before:${input.initialProjectionRevision}:after:${input.projectionRevision}`;
  }
  if (
    isLexicalAnswer(input) ||
    input.scenario === 'diagnostics' ||
    input.scenario === 'localeChanged' ||
    input.scenario === 'publication' ||
    input.scenario === 'retry'
  ) {
    return `${facts.intent.languageTag}:${input.projectionRevision}:${discoveryEnglish.languageTag}:${input.englishProjectionRevision}`;
  }
  return input.projectionRevision;
};

const scenarioLocale = (input: DiscoveryAnswers) =>
  input.scenario === 'recoveryB' ||
  input.scenario === 'tenantB' ||
  input.scenario === 'guestB' ||
  input.scenario === 'englishLexical' ||
  input.scenario === 'englishSlots' ||
  input.scenario === 'localeChanged'
    ? discoveryEnglish.languageTag
    : facts.intent.languageTag;

const scenarioTenantSuffix = (input: DiscoveryAnswers) =>
  input.scenario === 'recoveryB' || input.scenario === 'tenantB' || input.scenario === 'guestB' ? 'b' : 'a';

/** Each independently selectable scenario pins the same checkout, serving lane and published contracts. */
const discoveryManifest = Effect.fnUntraced(function* discoveryManifest(input: DiscoveryEvidenceInput) {
  const { fixtureId, key: scenarioKey, subject } = scenarios[input.scenario];
  const [scenario, duplicate] = commerceAcceptanceScenariosH.filter(
    ({ entry }) => searchEvidenceRowKey(entry) === scenarioKey,
  );
  if (scenario === undefined || duplicate !== undefined || scenario.blocker !== undefined) {
    return yield* rejected();
  }
  const entry = yield* decodeSearchEvidenceInventoryEntry(scenario.entry);
  const { artifactRef, buildSha, composition, runId } = input;
  if (!artifactPath(artifactRef) || !servingRevision(input.projectionRevision)) {
    return yield* rejected();
  }
  if (
    input.scenario === 'hidden' ||
    input.scenario === 'preview' ||
    isTenantAnswer(input) ||
    isOperationsAnswer(input)
  ) {
    const suffix = scenarioTenantSuffix(input);
    const { legalEntity, storefront, tenant } = entry.scopedFixtureRefs;
    if (
      tenant !== `synthetic-tenant-${suffix}` ||
      storefront !== `synthetic-storefront-${suffix}` ||
      legalEntity !== `synthetic-le-${suffix}`
    ) {
      return yield* rejected();
    }
  }
  const projectionRevision = projectionPin(input);
  yield* buildApplicationCompositionCatalog(composition).pipe(Effect.mapError(rejected));
  if (
    entry.fixtureId !== fixtureId ||
    entry.scopedFixtureRefs.locale !== scenarioLocale(input) ||
    entry.scopedFixtureRefs.subjectClass !== subject ||
    composition.modules.length !== metricOwners.size ||
    composition.modules.some(({ deployment, moduleId }) => metricOwners.get(deployment.appId) !== moduleId)
  ) {
    return yield* rejected();
  }
  // The public version alone is the DTO schema version, not the identity of this owner's contract.
  const ownerContractVersions = Object.fromEntries(
    composition.modules.map(({ moduleId, publicContract }) => [
      moduleId,
      `${publicContract.version}:${publicContract.sha256}`,
    ]),
  );
  const configRevision = verifiedConfiguration(input);
  if (configRevision === null) {
    return yield* rejected();
  }
  const fixture = yield* decodeSearchEvidenceFixtureManifest({
    fixtureId: entry.fixtureId,
    fixtureRevision: entry.fixtureRevision,
    recordRefs: fixtureLabels(input.scenario).map((label) => `fixture:${oracle.id}:${oracle.revision}:${label}`),
  });
  const pins = { artifactRefs: [artifactRef], disabledFeatures: [], ownerContractVersions };
  const manifest = {
    basis: { buildSha, configRevision, projectionRevision, runId },
    fixtures: [fixture],
    inventoryRevision: searchAcceptanceInventoryRevision,
    scenarios: { [scenarioKey]: pins },
  };
  return { entry, fixture, manifest, pins };
});

const questionOutcomes = {
  attributedGtin: { httpStatus: 200 },
  blank: { httpStatus: 200, outcomeCode: 'EMPTY_QUERY' },
  dualMatch: { httpStatus: 200 },
  empty: { httpStatus: 200, outcomeCode: 'HEALTHY_EMPTY' },
  historicalSku: { httpStatus: 200 },
  invalid: { httpStatus: 400, outcomeCode: 'INVALID' },
  normalizedSku: { httpStatus: 200 },
  relevance: { httpStatus: 200, total: 2 },
  subtree: { httpStatus: 200 },
} as const;

type QuestionAnswers = Extract<
  DiscoveryAnswers,
  { readonly guestProof: DiscoveryGuestProof; readonly questionsProof: DiscoveryQuestionsProof }
>;
const verifiedSubtree = (
  input: DiscoveryAnswers & BrowseObservation & { readonly questionsProof: DiscoveryQuestionsProof },
) =>
  isDiscoverySubtreeProof(
    input.questionsProof,
    input.catalog,
    input.projectionRevision,
    input.browseCategory,
    input.browseChild,
    input.limitProductIds,
  );

const verifyQuestions = Effect.fnUntraced(function* verifyQuestions(input: QuestionAnswers) {
  const { catalog, projectionRevision, scenario } = input;
  if (
    !isDiscoveryGuestProof(input.guestProof, catalog, projectionRevision) ||
    !isDiscoveryGroupsProof(input.groupsProof, catalog, projectionRevision) ||
    !isDiscoveryQuestionsProof(input.questionsProof, catalog, projectionRevision) ||
    (input.scenario === 'dualMatch' &&
      (input.limitProductIds[1] === undefined ||
        !isDiscoveryDualMatchProof(
          input.questionsProof,
          catalog,
          projectionRevision,
          input.limitProductIds[1],
          input.dualVariantId,
        ))) ||
    (input.scenario === 'relevance' &&
      (input.axis.productId !== input.limitProductIds[5] ||
        !isDiscoveryRelevanceProof(
          input.questionsProof,
          catalog,
          projectionRevision,
          input.limitProductIds,
          input.axis.redVariantId,
          input.gtinVariantId,
        ))) ||
    (input.scenario === 'subtree' && !verifiedSubtree(input)) ||
    (scenario === 'attributedGtin' && !isDiscoveryGtinProof(input.gtinProof, catalog, projectionRevision))
  ) {
    return yield* rejected();
  }
  return { caseCount: discoveryQuestionCounts[scenario], observations: questionOutcomes[scenario] };
});

const verifyDetailAnswers = Effect.fnUntraced(function* verifyDetailAnswers(
  input: Extract<Exclude<DiscoveryAnswers, RecoveryObservation>, { readonly detailProof: DiscoveryDetailProof }>,
) {
  if (!isDiscoveryDetailProof(input.detailProof, input.catalog, input.projectionRevision)) {
    return yield* rejected();
  }
  if (input.scenario === 'detail') {
    // The same Product opens once, then refuses after Assortment replaces its allow decision.
    return { caseCount: 2, observations: { total: facts.exactSku.visibleProducts.length } };
  }
  if (
    !isDiscoveryCursorProof(input.cursorProof, input.catalog, input.projectionRevision, input.configurationProof) ||
    !isDiscoveryRevocationProof(input.revocationProof, input.cursorProof, input.detailProof)
  ) {
    return yield* rejected();
  }
  if (input.scenario === 'revoked') {
    return { caseCount: 3, observations: {} };
  }
  if (!isDiscoveryOrderProof(input.orderProof, input.cursorProof, input.revocationProof)) {
    return yield* rejected();
  }
  if (input.scenario === 'order') {
    // All three globally ordered pages, replay refused, then the fresh page with no partial aggregates.
    return { caseCount: 5, observations: { httpStatus: 409, outcomeCode: 'RESTART_REQUIRED' } };
  }
  if (!isDiscoveryOmissionProof(input.omissionProof, input.orderProof)) {
    return yield* rejected();
  }
  // The baseline and one or both live policy conflicts. Never publish which Products were omitted.
  return { caseCount: input.scenario === 'partialOmission' ? 2 : 3, observations: { httpStatus: 200 } };
});

const verifyLocaleAnswers = Effect.fnUntraced(function* verifyLocaleAnswers(
  input: Extract<DiscoveryAnswers, LocaleObservation>,
) {
  if (
    !servingRevision(input.englishProjectionRevision) ||
    !isDiscoveryCursorProof(input.cursorProof, input.catalog, input.projectionRevision, input.configurationProof) ||
    !isDiscoveryLocaleProof(input.localeProof, input.cursorProof, input.englishProjectionRevision)
  ) {
    return yield* rejected();
  }
  if (input.scenario === 'retry') {
    if (
      !isDiscoveryGuestProof(input.guestProof, input.catalog, input.projectionRevision) ||
      !isDiscoveryRetailProof(input.retailProof, input.catalog, input.projectionRevision)
    ) {
      return yield* rejected();
    }
    // Enrollment retry (2), same signed session before/after revocation (4), first/next and
    // stale/fresh across activation (4), locale switch (4), three Full/Suggest pairs per policy (12),
    // and the very same conflicting SKU/filter query before and after the I4 policy change (2).
    return { caseCount: 28, observations: {} };
  }
  // Valid Czech continuation, English replay refusal, empty Czech query and exact localized SKU.
  return { caseCount: 4, observations: {} };
});

const verifyRelevanceAnswers = Effect.fnUntraced(function* verifyRelevanceAnswers(
  input: Extract<
    DiscoveryAnswers,
    {
      readonly scenario: 'configuredMembership' | 'defaultMembership' | 'ranking' | keyof typeof lexicalCounts;
    }
  >,
) {
  if (input.scenario === 'ranking') {
    if (!isDiscoveryRankingProof(input.rankingProof, input)) {
      return yield* rejected();
    }
    return { caseCount: 12, observations: { httpStatus: 200, total: 6 } };
  }
  if (isMembershipAnswer(input)) {
    if (!isDiscoveryMembershipProof(input)) {
      return yield* rejected();
    }
    // Three paired Full/Suggest questions in this policy; the other policy is the ordering control.
    return { caseCount: 6, observations: { httpStatus: 200, total: discoveryLimitCorpus.products.length } };
  }
  if (!servingRevision(input.englishProjectionRevision) || !isDiscoveryLexicalProof(input.lexicalProof, input)) {
    return yield* rejected();
  }
  return { caseCount: lexicalCounts[input.scenario], observations: { httpStatus: 200 } };
});

const verifyCompatibilityAnswers = Effect.fnUntraced(function* verifyCompatibilityAnswers(
  input: Extract<DiscoveryAnswers, CompatibilityObservation>,
) {
  if (
    !isDiscoveryCompatibilityProof(input.compatibilityProof, input) ||
    !isDiscoveryPolicyIsolationProof(input.policyIsolationProof, input)
  ) {
    return yield* rejected();
  }
  if (input.scenario === 'compatibility') {
    // Three SKU/browse controls and five color/size facet queries under each policy.
    return { caseCount: 16, observations: { httpStatus: 200 } };
  }
  if (input.scenario === 'retry') {
    return yield* verifyLocaleAnswers(input);
  }
  if (input.scenario === 'facetRelevance' && !verifiedSubtree(input)) {
    return yield* rejected();
  }
  // Five controlled and five measured probes per policy, including incompatible Unit refusals.
  const caseCount = 20 + (input.scenario === 'facetRelevance' ? discoveryQuestionCounts.subtree : 0);
  return { caseCount, observations: {} };
});

// Two signed pages, replay of the same continuation after revocation, and an independent Guest listing.
const retailPaginationCases = 4;

const verifySafeRelevance = Effect.fnUntraced(function* verifySafeRelevance(
  input: Extract<DiscoveryAnswers, { readonly scenario: 'safeRelevance' }>,
) {
  const { catalog, projectionRevision } = input;
  if (
    !isDiscoverySubjectProof(
      input.retailProof,
      catalog,
      projectionRevision,
      input.limitProductIds,
      input.tenants.first.marketId,
      input.retailProfileId,
    ) ||
    !isDiscoveryPrivateFactsProof(input.privateFactsProof, catalog, projectionRevision) ||
    !isDiscoveryPublicationProof(input.publicationProof, input) ||
    input.axis.productId !== input.limitProductIds[5] ||
    !isDiscoveryRelevanceProof(
      input.questionsProof,
      catalog,
      projectionRevision,
      input.limitProductIds,
      input.axis.redVariantId,
      input.gtinVariantId,
    ) ||
    !isDiscoveryGtinProof(input.gtinProof, catalog, projectionRevision) ||
    !isDiscoveryCompatibilityProof(input.compatibilityProof, input)
  ) {
    return yield* rejected();
  }
  // Tenant and denied-title probes (50), Guest/Retail/Guest rankings (3), private facts (6),
  // Content lifecycle (12), impossible red + large under both policies (2), and code controls.
  const caseCount =
    50 +
    3 +
    retailPaginationCases +
    6 +
    12 +
    2 +
    discoveryQuestionCounts.normalizedSku +
    discoveryQuestionCounts.attributedGtin;
  return { caseCount, observations: {} };
});

const verifyTenantAnswers = Effect.fnUntraced(function* verifyTenantAnswers(
  input: Extract<DiscoveryAnswers, TenantObservation & ProductsOnlyObservation>,
) {
  if (
    !servingRevision(input.englishProjectionRevision) ||
    !servingRevision(input.tenants.second.projectionRevision) ||
    !servingRevision(input.tenants.second.englishProjectionRevision) ||
    !isDiscoveryTenantsProof(input.tenantsProof, input)
  ) {
    return yield* rejected();
  }
  if (input.scenario === 'safeRelevance') {
    return yield* verifySafeRelevance(input);
  }
  if (input.scenario === 'foreignContext' || input.scenario === 'fieldset') {
    if (
      !isDiscoveryCompatibilityProof(input.compatibilityProof, input) ||
      !isDiscoveryPolicyIsolationProof(input.policyIsolationProof, input)
    ) {
      return yield* rejected();
    }
    if (input.scenario === 'fieldset') {
      if (!isDiscoveryMembershipProof(input) || !isDiscoveryRankingProof(input.rankingProof, input)) {
        return yield* rejected();
      }
      // Tenant probes (36), B field, publication and reverse group controls (12), both sets of facets (20),
      // activated ordering and ties (12), and paired Full/Suggest bounds before and after A (12).
      return { caseCount: 92, observations: {} };
    }
    // Both tenants before and after the same activation: 36 isolation and cursor probes,
    // plus browse, compatible SKU and conflicting SKU under each matching policy.
    return { caseCount: 42, observations: {} };
  }
  return { caseCount: isGuestTenantAnswer(input) ? 6 : 18, observations: {} };
});

const verifyConfiguredAnswers = Effect.fnUntraced(function* verifyConfiguredAnswers(
  input: Extract<Exclude<DiscoveryAnswers, RecoveryObservation>, ProductsOnlyObservation>,
) {
  if (!isDiscoveryProductsOnlyProof(input.productsOnlyProof, input.catalog, input.projectionRevision)) {
    return yield* rejected();
  }
  if (isTenantAnswer(input)) {
    return yield* verifyTenantAnswers(input);
  }
  if (input.scenario === 'ranking' || isLexicalAnswer(input) || isMembershipAnswer(input)) {
    return yield* verifyRelevanceAnswers(input);
  }
  if (usesCompatibilityProof(input)) {
    return yield* verifyCompatibilityAnswers(input);
  }
  if (input.scenario === 'localeChanged') {
    return yield* verifyLocaleAnswers(input);
  }
  if (input.scenario === 'unavailable') {
    if (
      !isDiscoveryGuestProof(input.guestProof, input.catalog, input.projectionRevision) ||
      !isDiscoveryPolicyIsolationProof(input.policyIsolationProof, input)
    ) {
      return yield* rejected();
    }
    // Same title before enrollment and after recovery; three Full and Suggest pairs before and after disabling.
    return { caseCount: 14, observations: { httpStatus: 503, outcomeCode: 'UNAVAILABLE' } };
  }
  if (input.scenario === 'policyIsolation') {
    if (!isDiscoveryPolicyIsolationProof(input.policyIsolationProof, input)) {
      return yield* rejected();
    }
    // Four paired questions on both surfaces, before and after the rejected activation.
    return { caseCount: 16, observations: {} };
  }
  if (input.scenario === 'productsOnly') {
    // Three questions on two surfaces, before and after the activation.
    return { caseCount: 12, observations: {} };
  }
  return yield* verifyDetailAnswers(input);
});

const verifyGroupAnswers = Effect.fnUntraced(function* verifyGroupAnswers(
  input: Exclude<
    Extract<DiscoveryAnswers, { readonly groupsProof: DiscoveryGroupsProof }>,
    QuestionAnswers | RecoveryObservation
  >,
) {
  if (!isDiscoveryGroupsProof(input.groupsProof, input.catalog, input.projectionRevision)) {
    return yield* rejected();
  }
  // All negative probes require the positive enabled-group control on this same publication.
  if (input.scenario === 'publication') {
    if (!isDiscoveryPublicationProof(input.publicationProof, input)) {
      return yield* rejected();
    }
    // Five Full/Suggest pairs and the same detail before and after withdrawal.
    return { caseCount: 12, observations: {} };
  }
  if (input.scenario === 'hidden') {
    if (!isDiscoveryHiddenProof(input.hiddenProof, input)) {
      return yield* rejected();
    }
    // Twice: three listing pages, three Full/Suggest pairs and one refusal. Replay both old cursors and follow page two.
    return { caseCount: 23, observations: {} };
  }
  if (input.scenario === 'preview') {
    // Three staff and four Guest Search reads; the four Shell delegations are auxiliary.
    return { caseCount: 7, observations: {} };
  }
  if (input.scenario === 'privateFacts') {
    if (!isDiscoveryPrivateFactsProof(input.privateFactsProof, input.catalog, input.projectionRevision)) {
      return yield* rejected();
    }
    return { caseCount: 6, observations: { httpStatus: 200 } };
  }
  if (input.scenario === 'staffRefusal') {
    if (
      !isDiscoveryGuestProof(input.guestProof, input.catalog, input.projectionRevision) ||
      !isDiscoveryStaffRefusalProof(input.staffRefusalProof, input.catalog, input.projectionRevision)
    ) {
      return yield* rejected();
    }
    return { caseCount: discoveryStaffRefusalCaseCount, observations: { httpStatus: 400 } };
  }
  if (input.scenario === 'cursor') {
    if (!isDiscoveryCursorProof(input.cursorProof, input.catalog, input.projectionRevision, input.configurationProof)) {
      return yield* rejected();
    }
    return { caseCount: 6, observations: {} };
  }
  if (input.scenario === 'maximum') {
    if (discoveryMaximumPolicyRevision(input.maximumPolicyProof, input) === null) {
      return yield* rejected();
    }
    return { caseCount: maximumPolicyCaseCount, observations: {} };
  }
  if (input.scenario === 'defaultGroups' || input.scenario === 'groups') {
    // Defaults: all three queries on both routes. Current opens: two queries on both, two GETs and one refusal.
    return { caseCount: input.scenario === 'defaultGroups' ? 6 : 7, observations: {} };
  }
  return yield* verifyConfiguredAnswers(input);
});

type OperationsAnswer = Extract<
  DiscoveryAnswers,
  { readonly scenario: 'recoveryA' | 'recoveryB' | 'restriction' | 'rebuild' | 'diagnostics' | 'readAudit' }
>;
const verifyOperations = Effect.fnUntraced(function* verifyOperations(input: OperationsAnswer) {
  if (input.scenario === 'readAudit') {
    if (!isDiscoveryReadAuditProof(input.readAuditProof, input)) {
      return yield* rejected();
    }
    return { caseCount: 2, observations: {} };
  }
  if (isRecoveryAnswer(input)) {
    if (
      !servingRevision(input.englishProjectionRevision) ||
      !servingRevision(input.recoveredRevision) ||
      !servingRevision(input.recoveredEnglishRevision) ||
      !isDiscoveryGroupsProof(input.groupsProof, input.catalog, input.projectionRevision) ||
      !isDiscoveryDiagnosticsProof(input.diagnosticsProof, input) ||
      !isDiscoveryRecoveryProof(input.recoveryProof, input)
    ) {
      return yield* rejected();
    }
    if (input.scenario === 'restriction') {
      if (!isDiscoveryRestrictionProof(input.restrictionProof, input)) {
        return yield* rejected();
      }
      // One rejected delayed owner ALLOW and 21 public probes.
      return { caseCount: 22, observations: {} };
    }
    return { caseCount: input.scenario === 'recoveryA' ? 1 : 2, observations: {} };
  }
  if (input.scenario === 'diagnostics') {
    if (
      !servingRevision(input.englishProjectionRevision) ||
      !isDiscoveryDiagnosticsProof(input.diagnosticsProof, input)
    ) {
      return yield* rejected();
    }
    return { caseCount: 3, observations: {} };
  }
  if (
    !isDiscoveryLossProof(input.lossProof, input.catalog, input.initialProjectionRevision, input.projectionRevision) ||
    !isDiscoveryRebuildProof(input.rebuildProof, input)
  ) {
    return yield* rejected();
  }
  return { caseCount: 2, observations: {} };
});

const verifyOwnerAnswers = Effect.fnUntraced(function* verifyOwnerAnswers(
  input: Exclude<DiscoveryAnswers, OperationsAnswer | { readonly groupsProof: DiscoveryGroupsProof }>,
) {
  const total = facts.exactSku.visibleProducts.length;
  if (input.scenario === 'guest' || input.scenario === 'sku') {
    if (!isDiscoveryGuestProof(input.guestProof, input.catalog, input.projectionRevision)) {
      return yield* rejected();
    }
    return { caseCount: questions.length, observations: { httpStatus: 200, total } };
  }
  if (input.scenario === 'inventory' || input.scenario === 'interruption') {
    if (
      !servingRevision(input.inventoryStartRevision) ||
      !servingRevision(input.initialProjectionRevision) ||
      !isDiscoveryInventoryProof(input.inventoryProof, input)
    ) {
      return yield* rejected();
    }
    if (input.scenario === 'interruption') {
      if (
        !servingRevision(input.interruptionStartRevision) ||
        !isDiscoveryInterruptionProof(input.interruptionProof, input)
      ) {
        return yield* rejected();
      }
      // Three SKU routes before replacement, immediately after staging fails and after automatic retry.
      return { caseCount: 9, observations: {} };
    }
    // Known and late SKUs: exact/absent before pause, both unavailable, then absent/exact after recovery.
    return { caseCount: 6, observations: { httpStatus: 503 } };
  }
  if (input.scenario === 'loss') {
    if (
      !isDiscoveryGuestProof(input.guestProof, input.catalog, input.projectionRevision) ||
      !isDiscoveryLossProof(input.lossProof, input.catalog, input.initialProjectionRevision, input.projectionRevision)
    ) {
      return yield* rejected();
    }
    // Listing, Full and Suggest: healthy, revoked, restored but stale, then reconciled.
    return { caseCount: 12, observations: { httpStatus: 503, outcomeCode: 'UNAVAILABLE' } };
  }
  if (input.scenario === 'packaging') {
    if (!isDiscoveryGtinProof(input.gtinProof, input.catalog, input.projectionRevision)) {
      return yield* rejected();
    }
    return { caseCount: 1, observations: { httpStatus: 200, total } };
  }
  if (!isDiscoveryRetailProof(input.retailProof, input.catalog, input.projectionRevision)) {
    return yield* rejected();
  }
  // Both questions with no session, signed in, after revocation, and as unaffected Guest.
  return { caseCount: questions.length * 4 + retailPaginationCases, observations: { total } };
});

const verifyAnswers = Effect.fnUntraced(function* verifyAnswers(input: DiscoveryAnswers) {
  if (!validCatalog(input.catalog) || new Set(Object.values(input.catalog)).size !== 4) {
    return yield* rejected();
  }
  if (isOperationsAnswer(input)) {
    return yield* verifyOperations(input);
  }
  if (
    input.scenario === 'guest' ||
    input.scenario === 'sku' ||
    input.scenario === 'inventory' ||
    input.scenario === 'interruption' ||
    input.scenario === 'loss' ||
    input.scenario === 'packaging' ||
    input.scenario === 'retail'
  ) {
    return yield* verifyOwnerAnswers(input);
  }
  if (
    input.scenario === 'dualMatch' ||
    input.scenario === 'relevance' ||
    input.scenario === 'subtree' ||
    input.scenario === 'historicalSku' ||
    input.scenario === 'normalizedSku' ||
    input.scenario === 'attributedGtin' ||
    input.scenario === 'blank' ||
    input.scenario === 'invalid' ||
    input.scenario === 'empty'
  ) {
    return yield* verifyQuestions(input);
  }
  return yield* verifyGroupAnswers(input);
});

/** Nothing from a D24 payload, including the actual Catalog IDs, leaves this assertion boundary. */
const checkedRow = Effect.fnUntraced(function* checkedRow(
  { entry, fixture, manifest, pins }: Effect.Success<ReturnType<typeof discoveryManifest>>,
  artifactRef: string,
  caseCount: number,
  observations: typeof SearchEvidenceObservedSafeFieldsSchema.Type,
) {
  const { outcomeCodes: _outcomeCodes, reasonCodes: _reasonCodes, ...identity } = entry;
  const row = yield* decodeSearchEvidenceRow({
    ...identity,
    ...manifest.basis,
    artifactRef,
    caseCount,
    observedSafeFields: {
      fixtureRecordRefs: fixture.recordRefs,
      ...observations,
    },
    ownerContractVersions: pins.ownerContractVersions,
    status: 'PASS',
  });
  const verdict = yield* rollUpEvidence({
    basis: manifest.basis,
    fixtures: manifest.fixtures,
    rows: [row],
    scenarios: [{ ...pins, entry }],
  });
  if (row.status !== 'PASS' || verdict.status !== 'PASS') {
    return yield* rejected();
  }
  return { manifest, row };
});

export const produceDiscoveryEvidence = Effect.fn('Discovery.produceEvidence')(function* produceEvidence(
  input: DiscoveryEvidenceInput,
) {
  const { entry, fixture, manifest, pins } = yield* discoveryManifest(input);
  const { caseCount, observations } = yield* verifyAnswers(input);
  return yield* checkedRow({ entry, fixture, manifest, pins }, input.artifactRef, caseCount, observations);
});
const decodeBuild = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ deliveryUnit: Schema.Struct({ buildMarker: Schema.String, sourceRevision: Schema.String }) }),
  ),
);
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const ciNumber = Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u));

const writeNativeEvidence = Effect.fnUntraced(function* writeNativeEvidence(
  composition: ApplicationComposition,
  buildSha: string,
  directory: string,
  results: readonly (Effect.Success<ReturnType<typeof checkedRow>> & { readonly file: string })[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL('../../..', import.meta.url));
  const { modules, shell } = composition;
  for (const { deployment } of [shell, ...modules]) {
    const group = deployment.appId === 'shell-super-app' ? 'apps' : 'verticals';
    const file = path.join(root, group, deployment.appId, '.output', 'ultramodern-build.json');
    const { deliveryUnit } = yield* fs
      .readFileString(file)
      .pipe(Effect.flatMap(decodeBuild), Effect.mapError(rejected));
    if (deliveryUnit.sourceRevision !== buildSha || deliveryUnit.buildMarker !== deployment.buildMarker) {
      return yield* Effect.fail(new Error(`Discovery fixture: stale build for ${deployment.appId}`));
    }
  }
  yield* fs.makeDirectory(directory, { recursive: true });
  for (const { file, manifest, row } of results) {
    yield* fs.writeFileString(path.join(directory, file), `${yield* encode(manifest)}\n`, { flag: 'wx' });
    yield* fs.writeFileString(path.join(directory, row.artifactRef), `${yield* encode(row)}\n`, { flag: 'wx' });
  }
  return yield* Effect.void;
});

/** Every native run checks the complete journey. Only a pinned CI run can publish an acceptance artifact. */
export const verifyDiscoveryJourney = Effect.fn('Discovery.verifyJourney')(function* verifyJourney(
  journey: DiscoveryJourney,
) {
  const directory = yield* Config.option(Config.schema(Schema.NonEmptyString, 'D26_DISCOVERY_EVIDENCE_DIR'));
  const files = [
    [{ scenario: 'guest' }, 'guest-manifest.json', 'h1-01.jsonl'],
    [{ scenario: 'retail' }, 'retail-manifest.json', 'h1-02-retail.jsonl'],
    [{ scenario: 'sku' }, 'manifest.json', 'h1-03.jsonl'],
    [{ scenario: 'packaging' }, 'gtin-manifest.json', 'h1-04.jsonl'],
    [{ scenario: 'groups' }, 'groups-manifest.json', 'h1-05.jsonl'],
    [{ scenario: 'defaultGroups' }, 'default-groups-manifest.json', 'h1-06-default-groups.jsonl'],
    [{ scenario: 'productsOnly' }, 'products-only-manifest.json', 'h1-06-products-only.jsonl'],
    [{ scenario: 'detail' }, 'detail-manifest.json', 'h1-07.jsonl'],
    [{ scenario: 'foreignContext' }, 'foreign-context-manifest.json', 'h1-08.jsonl'],
    [{ scenario: 'tenantA' }, 'tenant-a-manifest.json', 'h2-01-tenant-a.jsonl'],
    [{ scenario: 'tenantB' }, 'tenant-b-manifest.json', 'h2-01-tenant-b.jsonl'],
    [{ scenario: 'guestA' }, 'guest-a-manifest.json', 'h2-02-guest-a.jsonl'],
    [{ scenario: 'guestB' }, 'guest-b-manifest.json', 'h2-02-guest-b.jsonl'],
    [{ scenario: 'hidden' }, 'hidden-manifest.json', 'h2-03.jsonl'],
    [{ scenario: 'revoked' }, 'revoked-manifest.json', 'h2-05-revoked.jsonl'],
    [{ scenario: 'localeChanged' }, 'locale-changed-manifest.json', 'h2-05-locale-changed.jsonl'],
    [{ scenario: 'privateFacts' }, 'private-facts-manifest.json', 'h2-06.jsonl'],
    [{ scenario: 'staffRefusal' }, 'staff-refusal-manifest.json', 'h2-07.jsonl'],
    [{ scenario: 'policyIsolation' }, 'policy-isolation-manifest.json', 'h2-08.jsonl'],
    [{ scenario: 'preview' }, 'preview-manifest.json', 'h2-09.jsonl'],
    [{ scenario: 'cursor' }, 'cursor-manifest.json', 'h2-10.jsonl'],
    [{ scenario: 'normalizedSku' }, 'normalized-sku-manifest.json', 'h3-01.jsonl'],
    [{ scenario: 'attributedGtin' }, 'attributed-gtin-manifest.json', 'h3-02.jsonl'],
    [{ scenario: 'historicalSku' }, 'historical-sku-manifest.json', 'h3-03.jsonl'],
    [{ scenario: 'dualMatch' }, 'dual-match-manifest.json', 'h3-04.jsonl'],
    [{ scenario: 'facets' }, 'facets-manifest.json', 'h3-05.jsonl'],
    [{ scenario: 'subtree' }, 'subtree-manifest.json', 'h3-06.jsonl'],
    [{ scenario: 'publication' }, 'publication-manifest.json', 'h3-07.jsonl'],
    [{ scenario: 'compatibility' }, 'compatibility-manifest.json', 'h3-08.jsonl'],
    [{ scenario: 'fieldset' }, 'fieldset-manifest.json', 'h3-11.jsonl'],
    [{ scenario: 'czechSlots' }, 'h3-lexical-cs-manifest.json', 'h3-lexical-cs.jsonl'],
    [{ scenario: 'englishSlots' }, 'h3-lexical-en-manifest.json', 'h3-lexical-en.jsonl'],
    [{ scenario: 'blank' }, 'blank-manifest.json', 'h4-01.jsonl'],
    [{ scenario: 'invalid' }, 'invalid-manifest.json', 'h4-02.jsonl'],
    [{ scenario: 'empty' }, 'empty-manifest.json', 'h4-03.jsonl'],
    [{ scenario: 'partialOmission' }, 'partial-omission-manifest.json', 'h4-04.jsonl'],
    [{ scenario: 'allOmitted' }, 'all-omitted-manifest.json', 'h4-05.jsonl'],
    [{ scenario: 'unavailable' }, 'unavailable-manifest.json', 'h4-06.jsonl'],
    [{ scenario: 'order' }, 'order-manifest.json', 'h4-09.jsonl'],
    [{ scenario: 'inventory' }, 'inventory-manifest.json', 'h4-10.jsonl'],
    [{ scenario: 'interruption' }, 'interruption-manifest.json', 'h4-11.jsonl'],
    [{ scenario: 'retry' }, 'retry-manifest.json', 'h4-13.jsonl'],
    [{ scenario: 'relevance' }, 'relevance-manifest.json', 'h5-r01.jsonl'],
    [{ scenario: 'ranking' }, 'ranking-manifest.json', 'h5-r02.jsonl'],
    [{ scenario: 'czechLexical' }, 'czech-lexical-manifest.json', 'h5-r03.jsonl'],
    [{ scenario: 'englishLexical' }, 'english-lexical-manifest.json', 'h5-r04.jsonl'],
    [{ scenario: 'safeRelevance' }, 'safe-relevance-manifest.json', 'h5-r05.jsonl'],
    [{ scenario: 'facetRelevance' }, 'facet-relevance-manifest.json', 'h5-r06.jsonl'],
    [{ scenario: 'defaultMembership' }, 'default-membership-manifest.json', 'h5-r08-default-groups.jsonl'],
    [{ scenario: 'configuredMembership' }, 'configured-membership-manifest.json', 'h5-r08-products-only.jsonl'],
    [{ scenario: 'loss' }, 'loss-manifest.json', 'h5-r09.jsonl'],
    [{ scenario: 'maximum' }, 'maximum-manifest.json', 'h5-f05.jsonl'],
    [{ scenario: 'readAudit' }, 'read-audit-manifest.json', 'h6-01.jsonl'],
    [{ scenario: 'diagnostics' }, 'diagnostics-manifest.json', 'h6-04.jsonl'],
    [{ scenario: 'rebuild' }, 'rebuild-manifest.json', 'h6-05.jsonl'],
    [{ scenario: 'recoveryA' }, 'recovery-a-manifest.json', 'h6-06-a.jsonl'],
    [{ scenario: 'recoveryB' }, 'recovery-b-manifest.json', 'h6-06-b.jsonl'],
    [{ scenario: 'restriction' }, 'restriction-manifest.json', 'h6-07.jsonl'],
  ] as const;
  if (Option.isNone(directory)) {
    for (const [scenario] of files) {
      const input = { ...journey, ...scenario };
      if (verifiedConfiguration(input) === null) {
        return yield* rejected();
      }
      yield* verifyAnswers(input);
    }
    return yield* Effect.void;
  }
  const buildSha = yield* Config.String('GITHUB_SHA');
  const run = yield* Config.schema(ciNumber, 'GITHUB_RUN_ID');
  const attempt = yield* Config.schema(ciNumber, 'GITHUB_RUN_ATTEMPT');
  const basis = { ...journey, buildSha, runId: `${run}:${attempt}` };
  const results = yield* Effect.forEach(
    files,
    ([scenario, file, artifactRef]) =>
      produceDiscoveryEvidence({ ...basis, artifactRef, ...scenario }).pipe(
        Effect.map(({ manifest, row }) => ({ file, manifest, row })),
      ),
    { concurrency: 1 },
  );
  return yield* writeNativeEvidence(journey.composition, buildSha, directory.value, results);
});
interface BusinessAnswer {
  readonly status: number;
  readonly text: string;
}
const businessRows = [
  ['commerce/#1705/H2-05/d24-subject-changed/NATIVE_COMPOSITION', 'subject-changed', 'h2-05-subject-changed'],
  ['commerce/#1704/H1-02/d24-b2b/NATIVE_COMPOSITION', 'b2b', 'h1-02-b2b'],
  ['commerce/#1705/H2-02/d24-b2b-a/NATIVE_COMPOSITION', 'b2b-a', 'h2-02-b2b-a'],
  ['commerce/#1705/H2-02/d24-b2b-b/NATIVE_COMPOSITION', 'b2b-b', 'h2-02-b2b-b'],
] as const;

/** The company host includes Party Registry, unlike the Guest/Retail composition. */
export const verifyBusinessJourney = Effect.fnUntraced(function* verifyBusinessJourney(
  composition: ApplicationComposition,
  first: string,
  second: string,
  answers: {
    readonly a: readonly BusinessAnswer[];
    readonly b: readonly BusinessAnswer[];
    readonly replay: BusinessAnswer;
    readonly withdrawal: {
      readonly observations: readonly WithdrawalObservation[];
      readonly revisions: readonly string[];
    };
  },
) {
  const required = new Map([...commonOwners, ['party-registry', 'party.registry'] as const]);
  yield* buildApplicationCompositionCatalog(composition).pipe(Effect.mapError(rejected));
  if (
    first === second ||
    !first ||
    !second ||
    composition.modules.length !== required.size ||
    composition.modules.some(({ deployment, moduleId }) => required.get(deployment.appId) !== moduleId)
  ) {
    return yield* rejected();
  }
  const directory = yield* Config.option(Config.schema(Schema.NonEmptyString, 'D26_DISCOVERY_EVIDENCE_DIR'));
  if (Option.isNone(directory)) {
    return yield* Effect.void;
  }
  const buildSha = yield* Config.String('GITHUB_SHA');
  const run = yield* Config.schema(ciNumber, 'GITHUB_RUN_ID');
  const attempt = yield* Config.schema(ciNumber, 'GITHUB_RUN_ATTEMPT');
  const projectionRevision = createHash('sha256')
    .update(`a:${first}:b:${second}:withdrawal:${answers.withdrawal.revisions.join(':')}`)
    .digest('hex');
  const basis = { buildSha, configRevision: composition.revision, projectionRevision, runId: `${run}:${attempt}` };
  const ownerContractVersions = Object.fromEntries(
    composition.modules.map(({ moduleId, publicContract }) => [
      moduleId,
      `${publicContract.version}:${publicContract.sha256}`,
    ]),
  );
  const withdrawalRows = Effect.fnUntraced(function* withdrawalRows(observations: readonly WithdrawalObservation[]) {
    const rows = [];
    for (const { fields, variant } of observations) {
      const key = `commerce/#1704/H1-02/${variant}/NATIVE_COMPOSITION`;
      const [scenario, duplicate] = commerceAcceptanceScenariosH.filter(
        (candidate) => searchEvidenceRowKey(candidate.entry) === key,
      );
      if (!scenario || duplicate || scenario.blocker) {
        return yield* rejected();
      }
      const entry = yield* decodeSearchEvidenceInventoryEntry(scenario.entry);
      const fixture = yield* decodeSearchEvidenceFixtureManifest({
        fixtureId: entry.fixtureId,
        fixtureRevision: entry.fixtureRevision,
        recordRefs: ['buyer-b', 'buyer-c', 'private-b', 'private-c', 'shared', 'guest-only'].map(basketRef),
      });
      const name = variant.slice('d24-'.length);
      const artifactRef = `h1-02-${name}.jsonl`;
      const pins = { artifactRefs: [artifactRef], disabledFeatures: [], ownerContractVersions };
      const manifest = {
        basis,
        fixtures: [fixture],
        inventoryRevision: searchAcceptanceInventoryRevision,
        scenarios: { [key]: pins },
      };
      const checked = yield* checkedRow({ entry, fixture, manifest, pins }, artifactRef, 1, fields);
      rows.push({ ...checked, file: `${name}-manifest.json` });
    }
    return rows;
  });
  const results = [];
  const samples = {
    b2b: [...answers.a, ...answers.b],
    'b2b-a': answers.a,
    'b2b-b': answers.b,
    'subject-changed': [answers.replay],
  };
  for (const [key, name, artifact] of businessRows) {
    const [scenario, duplicate] = commerceAcceptanceScenariosH.filter(
      (candidate) => searchEvidenceRowKey(candidate.entry) === key,
    );
    if (!scenario || duplicate || scenario.blocker) {
      return yield* rejected();
    }
    const entry = yield* decodeSearchEvidenceInventoryEntry(scenario.entry);
    if (entry.scopedFixtureRefs.subjectClass !== 'b2b' || entry.scopedFixtureRefs.locale !== 'cs-CZ') {
      return yield* rejected();
    }
    const fixture = yield* decodeSearchEvidenceFixtureManifest({
      fixtureId: entry.fixtureId,
      fixtureRevision: entry.fixtureRevision,
      recordRefs: ['shared', 'private-a', 'private-b', 'guest-only'].map(
        (label) => `fixture:company-baskets:1:${label}`,
      ),
    });
    const artifactRef = `${artifact}.jsonl`;
    const pins = { artifactRefs: [artifactRef], disabledFeatures: [], ownerContractVersions };
    const manifest = {
      basis,
      fixtures: [fixture],
      inventoryRevision: searchAcceptanceInventoryRevision,
      scenarios: { [key]: pins },
    };
    const observed = samples[name];
    const [head] = observed;
    if (!head || observed.some((answer) => answer.status !== head.status)) {
      return yield* rejected();
    }
    const total = discoveryListing(head.text)?.total;
    if (name !== 'subject-changed' && total === undefined) {
      return yield* rejected();
    }
    const checked = yield* checkedRow(
      { entry, fixture, manifest, pins },
      artifactRef,
      observed.length,
      total === undefined ? { httpStatus: head.status } : { httpStatus: head.status, total },
    );
    results.push({ ...checked, file: `${name}-manifest.json` });
  }
  results.push(...(yield* withdrawalRows(answers.withdrawal.observations)));
  return yield* writeNativeEvidence(composition, buildSha, directory.value, results);
});
