import { Match, Order, Schema } from 'effect';
import { CoreSearchResourceRefSchema } from '../projection.ts';
import {
  CURRENT_EXACT_CODE,
  CODE_PREFIX,
  HISTORICAL_CODE,
  RetrievalBatchSchema,
  RetrievalCurrentReadSchema,
  RetrievalEvidenceSchema,
  RetrievalGroupPolicySchema,
  RetrievalHardPredicateSchema,
  RetrievalRankedGroupSchema,
  RetrievalRequestSchema,
} from './contracts.ts';
import type { RetrievalEvidence, RetrievalLocator } from './contracts.ts';

type ResourceRef = typeof CoreSearchResourceRefSchema.Type;
type CurrentRead = typeof RetrievalCurrentReadSchema.Type;
export const RetrievalReadInputSchema = Schema.Struct({
  batches: Schema.Array(RetrievalBatchSchema),
  request: RetrievalRequestSchema,
});
export type RetrievalReadInput = typeof RetrievalReadInputSchema.Type;
export const sameReadInput = Schema.toEquivalence(RetrievalReadInputSchema);
export const sameRef = Schema.toEquivalence(CoreSearchResourceRefSchema);
export const sameRead = Schema.toEquivalence(RetrievalCurrentReadSchema);
export const sameEvidence = Schema.toEquivalence(RetrievalEvidenceSchema);
export const samePredicate = Schema.toEquivalence(RetrievalHardPredicateSchema);
export const samePolicies = Schema.toEquivalence(Schema.Array(RetrievalGroupPolicySchema));
export const sameGroups = Schema.toEquivalence(Schema.Array(RetrievalRankedGroupSchema));
export const compareText = Order.String;
const compareParts = Order.Array(Order.String);
const identityParts = (ref: ResourceRef): readonly string[] => [
  ref.tenantId,
  ref.moduleId,
  ref.resourceType,
  ref.resourceId,
];
export const compareRef = (left: ResourceRef, right: ResourceRef): number =>
  compareParts(identityParts(left), identityParts(right));

/** Effect 4 HashMap compares these immutable native records structurally; no serialized identity format is needed. */
export const retrievalIdentityKey = (ref: ResourceRef) =>
  Object.freeze({
    moduleId: ref.moduleId,
    resourceId: ref.resourceId,
    resourceType: ref.resourceType,
    tenantId: ref.tenantId,
  });
export const coherentReadKey = (read: Pick<CurrentRead, 'coherentSubject' | 'group' | 'ref' | 'revision'>) =>
  Object.freeze({
    coherentSubject: retrievalIdentityKey(read.coherentSubject),
    group: read.group,
    ref: retrievalIdentityKey(read.ref),
    revision: read.revision,
  });
export const resultIdentityKey = (read: Pick<CurrentRead, 'group' | 'ref'>) =>
  Object.freeze({
    group: read.group,
    ref: retrievalIdentityKey(read.ref),
  });

const regionParts = (region: Extract<RetrievalLocator, { readonly kind: 'image' }>['region']): readonly string[] =>
  region === undefined
    ? ['no-region']
    : [
        'region',
        region.coordinateSystem,
        String(region.x),
        String(region.y),
        String(region.width),
        String(region.height),
      ];
const locatorParts = (locator: RetrievalLocator): readonly string[] =>
  Match.value(locator).pipe(
    Match.withReturnType<readonly string[]>(),
    Match.discriminatorsExhaustive('kind')({
      'document-page': (entry) => [entry.kind, String(entry.page), ...regionParts(entry.region)],
      entity: (entry) => [entry.kind],
      image: (entry) => [entry.kind, ...regionParts(entry.region)],
      'table-cell': (entry) => [
        entry.kind,
        entry.page === undefined ? 'no-page' : String(entry.page),
        entry.table,
        String(entry.row),
        entry.column,
      ],
      'text-span': (entry) => [entry.kind, entry.offsetUnit, String(entry.start), String(entry.length)],
    }),
  );
const mechanismParts = (evidence: RetrievalEvidence): readonly string[] =>
  Match.value(evidence).pipe(
    Match.withReturnType<readonly string[]>(),
    Match.discriminatorsExhaustive('kind')({
      [CODE_PREFIX]: (entry) => [entry.codeKind, ...identityParts(entry.attributedRef)],
      [CURRENT_EXACT_CODE]: (entry) => [entry.codeKind, ...identityParts(entry.attributedRef)],
      [HISTORICAL_CODE]: (entry) => identityParts(entry.attributedRef),
      lexical: (entry) => [entry.mechanism, ...entry.slots.toSorted(compareText)],
      semantic: () => [],
      visual: () => [],
    }),
  );
const evidenceParts = (evidence: RetrievalEvidence): readonly string[] => [
  ...identityParts(evidence.basis.ref),
  evidence.basis.revision,
  evidence.basis.representationId,
  evidence.basis.representationRevision,
  evidence.basis.field,
  evidence.basis.locale,
  evidence.basis.origin,
  evidence.basis.use,
  evidence.kind,
  ...locatorParts(evidence.locator),
  ...mechanismParts(evidence),
];
/** Evidence order is only a deterministic provenance tie-break, never a business metric. */
export const compareEvidence = (left: RetrievalEvidence, right: RetrievalEvidence): number =>
  compareParts(evidenceParts(left), evidenceParts(right));
