import type { OperationalScope } from '@app/core-runtime';
import { PlanningEvidenceSchema, PlanningPredicateIdSchema } from '@app/core-runtime/search/planning/contract';
import { RetrievalCandidateSchema } from '@app/core-runtime/search/retrieval/contracts';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import { Schema, Struct } from 'effect';

import { ShellSearchResponseSchema } from '../../shared/browser-api.ts';
import type { ShellSearchResult } from '../../shared/browser-api.ts';
import type { SearchProvider } from './providers.ts';

const [resourceResult, partyResult, counterpartyResult] = ShellSearchResponseSchema.fields.results.value.members;
const strict = { onExcessProperty: 'error' } as const;
const CandidateDisplaySchema = Schema.Union([resourceResult, partyResult, counterpartyResult]);
const OwnerCandidatesSchema = Schema.Struct({
  appliedPredicateIds: Schema.Array(PlanningPredicateIdSchema),
  candidates: Schema.Array(
    Schema.Struct({
      candidate: RetrievalCandidateSchema,
      display: CandidateDisplaySchema,
      source: Schema.Struct(Struct.omit(PlanningEvidenceSchema.fields, ['fields'])),
    }),
  ),
  mode: Schema.Literal('candidates'),
});

export const decodeOwnerCandidates = Schema.decodeUnknownEffect(OwnerCandidatesSchema, strict);

export type OwnerCandidate = (typeof OwnerCandidatesSchema.Type.candidates)[number];

const collisionBelongsToProvider = (
  context: OperationalScope,
  provider: SearchProvider,
  result: Extract<ShellSearchResult, { readonly kind: 'counterparty' }>,
): boolean =>
  result.collision?.counterpartyRefs.every(
    (ref) =>
      ref.tenantId === context.tenantId &&
      ref.moduleId === provider.moduleId &&
      ref.resourceType === provider.descriptor.resourceType,
  ) ?? true;

const counterpartyBelongsToContext = (
  context: OperationalScope,
  result: Extract<ShellSearchResult, { readonly kind: 'counterparty' }>,
): boolean =>
  context.legalEntityId !== undefined &&
  result.ref.tenantId === context.tenantId &&
  result.party.ref.tenantId === context.tenantId &&
  Schema.is(PartyRefSchema)(result.party.ref) &&
  result.legalEntity.tenantId === context.tenantId &&
  result.legalEntity.legalEntityId === context.legalEntityId;

export const resultBelongsToProvider = (
  context: OperationalScope,
  provider: SearchProvider,
  result: ShellSearchResult,
): boolean => {
  if (
    result.ref.moduleId !== provider.moduleId ||
    result.ref.resourceType !== provider.descriptor.resourceType ||
    (result.ref.tenantId !== undefined && result.ref.tenantId !== context.tenantId)
  ) {
    return false;
  }
  if (result.kind === 'party') {
    return result.ref.tenantId === context.tenantId;
  }
  if (result.kind !== 'counterparty') {
    return true;
  }
  return counterpartyBelongsToContext(context, result) && collisionBelongsToProvider(context, provider, result);
};

/** A row whose governed name is not visible sorts after every named row. */
const compareSearchTitles = (left: string | undefined, right: string | undefined): number => {
  if (left === undefined || right === undefined) {
    return Number(left === undefined) - Number(right === undefined);
  }
  return left.localeCompare(right);
};

export const compareSearchResults = (left: ShellSearchResult, right: ShellSearchResult): number => {
  const titleOrder = compareSearchTitles(left.title, right.title);
  return (
    titleOrder ||
    left.ref.resourceId.localeCompare(right.ref.resourceId) ||
    left.ref.moduleId.localeCompare(right.ref.moduleId) ||
    left.ref.resourceType.localeCompare(right.ref.resourceType)
  );
};
