import type { ContentUse } from '@app/content-contracts/use';
import type { OwnerCapabilityMissingError } from '../resolution/owner-capability-missing-error.ts';

/**
 * The subjects of a Content use that D24 can answer: its reads are `/contents/{useKey}`, `/products/{product}/contents/
 * {useKey}` and `/products/{product}/variants/{variant}/contents/{useKey}` (`contents.variant-read`). The Variant read
 * exists, but it is addressed below a Product, and a Content use whose subject is a Variant names no Product beside it,
 * so the read cannot be made: what is missing is the Product id on a Variant subject, which the owner of the Content use
 * and of the route target that carries it supplies, not a D24 operation. D24 has no read about a Category at all. Each is
 * blocked on what it lacks and never answered from another read.
 */
export const STOREFRONT_SUPPORTED_CONTENT_SUBJECTS = {
  reads: ['NONE', 'PRODUCT'],
  unsupported: [
    { capability: 'CONTENT_VARIANT_SUBJECT_READ', subject: 'VARIANT' },
    { capability: 'CONTENT_CATEGORY_SUBJECT_READ', subject: 'PRODUCT_CATEGORY' },
  ],
} as const;

const [unsupportedVariant, unsupportedCategory] = STOREFRONT_SUPPORTED_CONTENT_SUBJECTS.unsupported;
const missingReads = {
  'commerce.catalog.product-category': unsupportedCategory.capability,
  'commerce.catalog.variant': unsupportedVariant.capability,
} as const satisfies Record<
  Exclude<NonNullable<ContentUse['subject']>['resourceType'], 'commerce.catalog.product'>,
  OwnerCapabilityMissingError['capability']
>;

/** The read D24 lacks for the subject of a use, or nothing when D24 can answer it. */
export const missingSubjectRead = (
  subject: ContentUse['subject'],
): OwnerCapabilityMissingError['capability'] | undefined => {
  if (subject === undefined || subject.resourceType === 'commerce.catalog.product') {
    return undefined;
  }
  return missingReads[subject.resourceType];
};

/** Why D24 cannot answer each unsupported subject, so the handoff names what is missing and who supplies it. */
const missingReasons = {
  'commerce.catalog.product-category': 'The Storefront API has no Content read for a Product Category subject',
  'commerce.catalog.variant':
    'The Storefront API reads Variant Content only below its Product (contents.variant-read), and a Content use names no Product beside its Variant subject',
} as const satisfies Record<
  Exclude<NonNullable<ContentUse['subject']>['resourceType'], 'commerce.catalog.product'>,
  string
>;

/** What is missing for a subject D24 cannot answer, or nothing when D24 can answer it. */
export const missingSubjectReason = (subject: ContentUse['subject']): string | undefined =>
  subject === undefined || subject.resourceType === 'commerce.catalog.product'
    ? undefined
    : missingReasons[subject.resourceType];
