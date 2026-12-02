import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import { Schema } from 'effect';

import type { CommerceSearchContextClaims } from './context.ts';
import type {
  CommerceSearchCategoryIdentity,
  CommerceSearchContentIdentity,
  CommerceSearchProductIdentity,
} from './identity.ts';

/** Provenance reference only; neither source revision nor index generation grants disclosure. */
export const CommerceSearchSourceRevisionSchema = Schema.Struct({
  revision: Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()),
  sourceRef: CoreSearchResourceRefSchema,
});
export type CommerceSearchSourceRevision = typeof CommerceSearchSourceRevisionSchema.Type;

/**
 * Internal evidence requirements for later owner adapters. These are references to actual owner
 * reads, not Search-issued authorization certificates. No public response carries them. The
 * Assortment disclosure schemas currently have no package export; do not import private source
 * or substitute purchase/visibility evidence. Until that public seam exists Product inclusion
 * cannot be connected. Known invalidation requires a fresh Current owner read, not old references.
 */
export interface CommerceSearchProductOwnerEvidenceReferences {
  readonly assortmentDiscoveryDisclosure: CommerceSearchSourceRevision;
  readonly catalogCurrent: CommerceSearchSourceRevision;
  readonly context: CommerceSearchContextClaims;
  readonly identity: CommerceSearchProductIdentity;
  readonly storefrontRoute: CommerceSearchSourceRevision;
}

export interface CommerceSearchCategoryOwnerEvidenceReferences {
  readonly catalogCurrent: CommerceSearchSourceRevision;
  readonly context: CommerceSearchContextClaims;
  readonly identity: CommerceSearchCategoryIdentity;
  readonly storefrontRoute: CommerceSearchSourceRevision;
}

export interface CommerceSearchContentOwnerEvidenceReferences {
  readonly context: CommerceSearchContextClaims;
  readonly currentLanguageUseSelection: CommerceSearchSourceRevision;
  readonly currentPublication: CommerceSearchSourceRevision;
  readonly identity: CommerceSearchContentIdentity;
  readonly storefrontRoute: CommerceSearchSourceRevision;
}

/** Explicit engineering dependencies, not public outage reasons or an activation policy. */
export const CommerceSearchFoundationDependencySchema = Schema.Literals([
  'd24_current_customer_admission',
  'assortment_public_discovery_disclosure',
  'content_public_current_selection',
  'd25_public_current_route',
]);
export type CommerceSearchFoundationDependency = typeof CommerceSearchFoundationDependencySchema.Type;

export const decodeCommerceSearchSourceRevision = Schema.decodeUnknownEffect(CommerceSearchSourceRevisionSchema, {
  onExcessProperty: 'error',
});
