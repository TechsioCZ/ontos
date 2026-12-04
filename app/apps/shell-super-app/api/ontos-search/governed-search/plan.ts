import type { OperationalScope } from '@app/core-runtime';
import {
  PlanningPredicateIdSchema,
  PlanningPredicateSchema,
  PlanningStepIdSchema,
  UntrustedSearchPlanSchema,
} from '@app/core-runtime/search/planning/contract';
import type {
  PlanningContext,
  PlanningPredicate,
  PlanningRequest,
  UntrustedSearchPlan,
} from '@app/core-runtime/search/planning/contract';
import {
  SearchPlanningBudgetExceeded,
  SearchPlanningClarification,
  SearchPlanningInvalid,
  SearchPlanningUnavailable,
  SearchPlanningUnsupported,
  planningSchemaFailure,
} from '@app/core-runtime/search/planning/errors';
import { makePlanningRead } from '@app/core-runtime/search/planning/runtime';
import type { PlanningReadDefinition, SearchPlanningRuntime } from '@app/core-runtime/search/planning/runtime';
import type { SearchPlanningFailure } from '@app/core-runtime/search/planning/errors';
import { Effect, Schema } from 'effect';

import type { ShellAccessDecision } from '../../modules/shell-access-decisions.ts';
import type { OntosSearchRequest } from '../provider-contracts.ts';
import type { SearchProvider } from '../providers.ts';
import { ontosSearchEvidenceFields } from './evidence.ts';

const consumer = 'ontos-search';
const purpose = 'internal-resource-discovery';
const archiveKey = 'includeArchived';
const roleKey = 'role';
const titleSort = 'title';
const limits = Object.freeze({
  candidates: 96,
  costUnits: 32,
  durationMs: 60_000,
  steps: 32,
  subqueries: 128,
  traversals: 0,
});
const emptyArgumentsMessage = 'Expected an empty plain record';
const ArgumentsSchema = Schema.ObjectKeyword.check(
  Schema.makeFilter((value) => {
    const prototype: unknown = Object.getPrototypeOf(value);
    return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).length === 0
      ? undefined
      : emptyArgumentsMessage;
  }),
);
const strict = { onExcessProperty: 'error' } as const;

export const ontosPlanningContext = (scope: OperationalScope): PlanningContext =>
  Object.freeze({ consumer, consumerScope: consumer, purpose, scope });

const operationFor = ({ contribution }: SearchProvider) => `${consumer}:${contribution.contributionKey}`;
const supportsFilter = (provider: SearchProvider, filter: string) =>
  provider.descriptor.requestFilters?.some((key) => key === filter) === true;
// Retrieval checks current authority on the combined successful set before release.
const releaseSubqueries = 1;
const evidenceCapacity = (budget: UntrustedSearchPlan['budget'], reads: number) =>
  Math.min(budget.candidates, Math.floor((budget.subqueries - reads - releaseSubqueries) / 2));
const unavailable = () => new SearchPlanningUnavailable({ code: 'owner-read', retryable: false });

const predicateFor = (
  key: typeof archiveKey | typeof roleKey,
  origin: PlanningPredicate['origin']['kind'],
  value: PlanningPredicate['value'],
  owner: PlanningPredicate['owner'],
): PlanningPredicate => ({
  id: PlanningPredicateIdSchema.make(key),
  key,
  operator: 'eq',
  origin: { kind: origin, locator: key },
  owner,
  value,
});

const samePredicateValue = Schema.toEquivalence(PlanningPredicateSchema.fields.value);

const parseFilter = (key: string, value: string | undefined): PlanningPredicate['value'] | undefined => {
  if (key === archiveKey && (value === 'true' || value === 'false')) {
    return { kind: 'boolean', value: value === 'true' };
  }
  if (key === roleKey && (value === 'CUSTOMER' || value === 'SUPPLIER')) {
    return { kind: 'text', value };
  }
  return undefined;
};

type FilterRequirement = Pick<PlanningPredicate, 'value'> & { readonly origin: PlanningPredicate['origin']['kind'] };
type FilterKey = typeof archiveKey | typeof roleKey;

// Only these standalone phrases convey mandatory intent; ordinary mentions remain text.
const mandatoryPhrase =
  /(?<!\S)(?:customers? only|suppliers? only|(?:include )?archived only|only include archived|do not include archived|include archived|exclude archived|active only|only archived|roles? only)(?!\S)/giu;
const directiveKey = (raw: string | undefined) => {
  const normalized = raw?.toLowerCase();
  if (normalized === archiveKey.toLowerCase()) {
    return archiveKey;
  }
  return normalized === roleKey ? roleKey : null;
};

const interpretIntent = Effect.fn('OntosSearch.interpretIntent')(function* interpretIntent(
  request: OntosSearchRequest,
) {
  const filters = new Map<FilterKey, FilterRequirement>();
  if (request.includeArchived !== undefined) {
    filters.set(archiveKey, { origin: 'explicit-filter', value: { kind: 'boolean', value: request.includeArchived } });
  }
  if (request.role !== undefined) {
    filters.set(roleKey, { origin: 'explicit-filter', value: { kind: 'text', value: request.role } });
  }
  const ambiguities: PlanningRequest['ambiguities'][number][] = [];
  const resolve = (key: FilterKey, parsed?: PlanningPredicate['value']) => {
    const previous = filters.get(key);
    if (parsed === undefined || (previous !== undefined && !samePredicateValue(previous.value, parsed))) {
      ambiguities.push({ question: `Specify one supported value for ${key}.`, requirement: key });
    } else if (previous === undefined) {
      filters.set(key, { origin: 'interpreted', value: parsed });
    }
  };
  const normalizedQuery = request.query.trim().replaceAll(/\s+/gu, ' ');
  const residual = normalizedQuery.replaceAll(mandatoryPhrase, (phrase: string) => {
    const clause = phrase.toLowerCase();
    if (clause.startsWith('customer')) {
      resolve(roleKey, parseFilter(roleKey, 'CUSTOMER'));
    } else if (clause.startsWith('supplier')) {
      resolve(roleKey, parseFilter(roleKey, 'SUPPLIER'));
    } else if (clause.startsWith('role')) {
      resolve(roleKey);
    } else if (clause === 'include archived') {
      resolve(archiveKey, { kind: 'boolean', value: true });
    } else if (clause === 'exclude archived' || clause === 'active only') {
      resolve(archiveKey, { kind: 'boolean', value: false });
    } else {
      resolve(archiveKey);
    }
    return '';
  });
  const text = residual
    .trim()
    .split(/\s+/u)
    .filter((token) => {
      const [rawKey, rawValue, ...extra] = token.split(':');
      const key = directiveKey(rawKey);
      if (key === null || !token.includes(':')) {
        return true;
      }
      const value = key === roleKey ? rawValue?.toUpperCase() : rawValue?.toLowerCase();
      resolve(key, extra.length === 0 ? parseFilter(key, value) : undefined);
      return false;
    });
  if (ambiguities.length !== 0) {
    return yield* new SearchPlanningClarification({ questions: ambiguities });
  }
  const query = text.join(' ');
  const preferences: PlanningRequest['preferences'] = query === '' ? [] : [{ kind: 'text', text: query }];
  return { filters, preferences };
});

interface ProviderAdmission {
  readonly outcome: ShellAccessDecision['outcome'];
  readonly provider: SearchProvider;
}

export interface OntosSearchPlanning {
  readonly proposal: UntrustedSearchPlan;
  readonly providers: readonly SearchProvider[];
  readonly requirements: PlanningRequest;
}

const decodeProposal = Schema.decodeUnknownEffect(UntrustedSearchPlanSchema, strict);

export const proposeOntosSearchPlan = Effect.fn('OntosSearch.proposePlan')(function* proposeOntosSearchPlan(
  context: PlanningContext,
  request: OntosSearchRequest,
  admissions: readonly ProviderAdmission[],
): Effect.fn.Return<OntosSearchPlanning | null, SearchPlanningFailure> {
  if (context.consumer !== consumer || context.consumerScope !== consumer || context.purpose !== purpose) {
    return yield* new SearchPlanningInvalid({ code: 'context-override' });
  }
  const { filters, preferences } = yield* interpretIntent(request);
  if (admissions.some(({ outcome }) => outcome === 'UNAVAILABLE')) {
    return yield* new SearchPlanningUnavailable({ code: 'current-access', retryable: true });
  }
  const providers = admissions
    .flatMap(({ outcome, provider }) => (outcome === 'ALLOWED' ? [provider] : []))
    .toSorted((left, right) =>
      operationFor(left) < operationFor(right) ? -1 : Number(operationFor(left) !== operationFor(right)),
    );
  if (providers.length === 0 || (filters.size === 0 && preferences.length === 0)) {
    return null;
  }
  const owner = providers[0]?.descriptor.owningModuleId;
  if (
    filters.size > 0 &&
    (owner === undefined ||
      providers.some(
        (provider) =>
          provider.descriptor.owningModuleId !== owner ||
          [...filters.keys()].some((key) => !supportsFilter(provider, key)),
      ))
  ) {
    return yield* unavailable();
  }
  if (preferences.length === 0) {
    return yield* new SearchPlanningUnsupported({ code: 'capability' });
  }
  const predicates =
    owner === undefined ? [] : [...filters].map(([key, { origin, value }]) => predicateFor(key, origin, value, owner));
  const operations = providers.map(operationFor);
  if (new Set(operations).size !== operations.length) {
    return yield* new SearchPlanningInvalid({ code: 'owner-contract' });
  }
  const capacity = evidenceCapacity(limits, operations.length);
  if (operations.length > limits.steps || capacity < operations.length) {
    return yield* new SearchPlanningBudgetExceeded({ code: 'reservation' });
  }
  const requirements: PlanningRequest = {
    ambiguities: [],
    context,
    limits,
    mode: 'candidates',
    predicates,
    preferences,
    requiredOperations: operations,
    sort: { direction: 'asc', key: titleSort },
  };
  const proposal = yield* decodeProposal({
    budget: limits,
    mode: requirements.mode,
    predicates,
    preferences,
    sort: requirements.sort,
    steps: operations.map((operation, index) => ({
      arguments: {},
      dependsOn: [],
      id: PlanningStepIdSchema.make(`provider-${index + 1}`),
      limit: Math.floor(capacity / operations.length) + Number(index < capacity % operations.length),
      operation,
    })),
  }).pipe(Effect.mapError(planningSchemaFailure));
  return { proposal, providers, requirements } satisfies OntosSearchPlanning;
});

export const validateOntosSearchPlan = Effect.fn('OntosSearch.validatePlan')(function* validateOntosSearchPlan(
  runtime: SearchPlanningRuntime,
  planning: OntosSearchPlanning,
  input: UntrustedSearchPlan,
) {
  const proposal = yield* decodeProposal(input).pipe(Effect.mapError(planningSchemaFailure));
  const allowed = new Set(planning.requirements.requiredOperations);
  if (proposal.steps.some(({ operation }) => !allowed.has(operation))) {
    return yield* new SearchPlanningUnsupported({ code: 'operation' });
  }
  if (
    proposal.steps.length !== allowed.size ||
    new Set(proposal.steps.map(({ operation }) => operation)).size !== allowed.size ||
    proposal.steps.some(({ dependsOn }) => dependsOn.length !== 0)
  ) {
    return yield* new SearchPlanningInvalid({ code: 'requirements-changed' });
  }
  if (
    proposal.steps.reduce((sum, step) => sum + step.limit, 0) > evidenceCapacity(proposal.budget, proposal.steps.length)
  ) {
    return yield* new SearchPlanningBudgetExceeded({ code: 'reservation' });
  }
  return yield* runtime.validatePlan(proposal, planning.requirements);
});

/** Bind a gate-admitted provider's declared owner read and current evidence authorization. */
export const registerOntosSearchProvider = <RQ, RS, AQ, AS>(
  provider: SearchProvider,
  binding: Pick<
    PlanningReadDefinition<typeof ArgumentsSchema.Type, PlanningPredicate, RQ, RS, AQ, AS>,
    'evidenceAllowed' | 'evidenceCall' | 'readCall' | 'toEvidenceRequest' | 'toReadRequest' | 'toReadResult'
  >,
) =>
  makePlanningRead({
    ...binding,
    argumentsSchema: ArgumentsSchema,
    consumers: [consumer],
    cost: { costUnits: 1, subqueries: 1, traversals: 0 },
    fields: ontosSearchEvidenceFields,
    modes: ['candidates'],
    operation: operationFor(provider),
    predicateSchema: PlanningPredicateSchema,
    purposes: [purpose],
    sortKeys: [titleSort],
    sources: [{ moduleId: provider.moduleId, resourceType: provider.descriptor.resourceType }],
    validate: ({ context, predicates }) =>
      context.consumerScope === consumer &&
      predicates.every(
        ({ key, owner }) => supportsFilter(provider, key) && owner === provider.descriptor.owningModuleId,
      )
        ? Effect.void
        : Effect.fail(new SearchPlanningInvalid({ code: 'owner-contract' })),
  });
