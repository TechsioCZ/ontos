import type { OperationalScope } from '@app/core-runtime';
import { PlanningEvidenceSchema } from '@app/core-runtime/search/planning/contract';
import { SearchPlanningInvalid, planningSchemaFailure } from '@app/core-runtime/search/planning/errors';
import { Effect, Schema } from 'effect';

import type { ShellSearchResult } from '../../../shared/browser-api.ts';

import { resultBelongsToProvider } from '../provider-results.ts';
import type { SearchProvider } from '../providers.ts';

const title = 'title';
export const ontosSearchEvidenceFields = Object.freeze([title]);

/** The authorized owner supplies the real source identity and safe locus; neither is inferred from a search hit. */
export const toOntosSearchEvidence = Effect.fn('OntosSearch.evidence')(function* toOntosSearchEvidence(
  scope: OperationalScope,
  provider: SearchProvider,
  result: ShellSearchResult,
  source: Omit<typeof PlanningEvidenceSchema.Type, 'fields'>,
) {
  if (!resultBelongsToProvider(scope, provider, result)) {
    return yield* new SearchPlanningInvalid({ code: 'owner-contract' });
  }
  const evidence = yield* Schema.decodeUnknownEffect(PlanningEvidenceSchema, { onExcessProperty: 'error' })({
    fields: result.kind === 'counterparty' || result.title === undefined ? [] : [{ key: title, value: result.title }],
    locator: source.locator,
    ref: source.ref,
    sourceRevision: source.sourceRevision,
  }).pipe(Effect.mapError(planningSchemaFailure));
  const { ref } = evidence;
  if (
    ref.moduleId !== result.ref.moduleId ||
    ref.resourceId !== result.ref.resourceId ||
    ref.resourceType !== result.ref.resourceType ||
    ref.tenantId !== scope.tenantId
  ) {
    return yield* new SearchPlanningInvalid({ code: 'owner-contract' });
  }
  return evidence;
});
