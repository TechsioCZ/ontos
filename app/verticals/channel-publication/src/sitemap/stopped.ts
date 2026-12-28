import { Schema } from 'effect';

import { OwnerEvidenceSchema } from '../ports/outcomes.ts';
import { StopDiagnosticsSchema } from './judgement.ts';

/*
 * Why a sitemap is not built (#1726 to #1728). `reason` is one the lifecycle's builder interface knows and decides on;
 * `code` says which finer fact stopped the build. `detail`, `diagnostics` and `evidence` are for the operator and are
 * never part of a public document.
 */

const StopReasonSchema = Schema.Literals([
  'CONTEXT_NOT_SERVED',
  'CONTEXT_NOT_VERIFIED',
  'OWNER_REFUSED_CONTEXT',
  'MANDATORY_FACT_UNVERIFIABLE',
  'ELIGIBLE_SET_NOT_ESTABLISHED',
  'NO_ELIGIBLE_ITEMS',
  'ALL_OFFERS_WITHHELD',
  'ARTIFACT_LIMIT_EXCEEDED',
]);

const StopCodeSchema = Schema.Literals([
  'NOT_A_SITEMAP',
  'SCOPE_NOT_APPROVED',
  'OWNER_REFUSED',
  'EVIDENCE_MISSING',
  'OWNER_CONFLICT',
  'INVENTORY_NOT_ESTABLISHED',
  'NO_ELIGIBLE_URL',
  'ALL_ADDRESSES_WITHHELD',
  'PART_BASE_INVALID',
  'LOCATION_RULE',
  'LOC_TOO_LONG',
  'XML_UNREPRESENTABLE',
  'LIMIT_EXCEEDED',
  'VALIDATION_FAILED',
]);

export class SitemapStopped extends Schema.TaggedError<SitemapStopped>()('SitemapStopped', {
  code: StopCodeSchema,
  detail: Schema.String,
  /** The judged candidates behind a stop that came after the selection: every `missing` one, with its reason. */
  diagnostics: Schema.optionalKey(StopDiagnosticsSchema),
  /** The owner evidence that proved the set empty; present exactly for a confirmed empty set. */
  evidence: OwnerEvidenceSchema.pipe(Schema.Array, Schema.optionalKey),
  reason: StopReasonSchema,
}) {}
