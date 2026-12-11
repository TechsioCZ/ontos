import { commerceConsumer, coreConsumer } from './inventory-h.mts';

export const ontosConsumer = 'ontos';
export const evaluationConsumers = [coreConsumer, commerceConsumer, ontosConsumer] as const;
export const acceptanceInventoryJRevision = 'd26-j-v2';
const fixtureRevision = 'd26-j-v1';

const operationProfiles = [
  ['complete-read', 'owner-certified-set'],
  ['document', 'deterministic-txt-csv'],
  ['exact', 'exact-owner-lookup'],
  ['hybrid', 'configured-membership'],
  ['lexical', 'lexical-baseline'],
  ['lifecycle', 'source-processing-recovery'],
  ['planning', 'bounded-plan-validation'],
  ['lexical-en', 'lexical-baseline-en-us', 'en-US'],
  ['relations', 'authorized-traversal'],
  ['visual', 'visual-retrieval'],
  ['jpeg', 'jpeg-ocr'],
  ['png', 'png-ocr'],
  ['webp', 'webp-ocr'],
  ['pdf-text', 'pdf-text-layer'],
  ['pdf-scan', 'pdf-no-text-ocr'],
  ['docx', 'docx-text'],
  ['xlsx', 'xlsx-cells'],
  ['pptx', 'pptx-text'],
  ['txt', 'txt-text'],
  ['csv', 'csv-cells'],
  ['odt', 'odt-text'],
  ['html', 'html-text'],
  ['pdf-cell', 'pdf-verified-cell'],
  ['pdf-partial', 'pdf-ready-text-pending-visual'],
  ['pdf-compare-text', 'pdf-comparison-text-ocr'],
  ['pdf-compare-visual', 'pdf-comparison-visual'],
  ['pdf-compare-combined', 'pdf-comparison-combined'],
] as const;

export type EvaluationOperation = (typeof operationProfiles)[number][0];

// Fixed identifiers for approved synthetic inputs, not an assertion that any run or provider exists.
export const evaluationCohorts = evaluationConsumers.flatMap((consumer) =>
  operationProfiles.map(([operation, operationProfile, locale = 'cs-CZ']) => {
    const fixtureId = `synthetic-j9-${consumer}-${operation}`;
    // Comparison paths share the authorized source, scope and evaluation splits, not result identities.
    const sourceFixtureId = operation.startsWith('pdf-compare-')
      ? `synthetic-j9-${consumer}-pdf-comparison`
      : fixtureId;
    const scope = {
      legalEntity: `${sourceFixtureId}-le`,
      locale,
      tenant: `${sourceFixtureId}-tenant`,
    };
    const scopedFixtureRefs =
      consumer === commerceConsumer
        ? { ...scope, storefront: `${sourceFixtureId}-storefront`, subjectClass: 'guest' }
        : { ...scope, subjectClass: 'authorized-fixture-reader' };
    return {
      calibration: {
        datasetId: `${sourceFixtureId}-calibration`,
        judgmentsId: `${sourceFixtureId}-calibration-judgments`,
        seed: 1822,
      },
      configRevision: `${consumer}-deterministic-v1`,
      consumer,
      fixtureId,
      fixtureRevision,
      heldOut: {
        datasetId: `${sourceFixtureId}-held-out`,
        judgmentsId: `${sourceFixtureId}-held-out-judgments`,
        seed: 1823,
      },
      operation,
      operationProfile,
      purpose: 'synthetic-search-evaluation',
      schemaRevision: 'j9-fixture-schema-v1',
      scopedFixtureRefs,
      sourceFixtureId,
    } as const;
  }),
);
