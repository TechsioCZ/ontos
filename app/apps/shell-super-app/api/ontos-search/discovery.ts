import { decideModuleStateAccess } from '@app/core-runtime';
import type {
  InstalledModuleCatalog,
  LegalEntityScope,
  OperationalScope,
  TenantModuleStateServiceContract,
} from '@app/core-runtime';
import type { AccessDecisionService, ListManyInput, UnitListAccess } from '@app/core-runtime/access/enforcement';
import type {
  CoreSearchStaffAuthorizedUnit,
  CoreSearchStaffPage,
  CoreSearchStaffUnitInput,
} from '@app/core-runtime/search/foundation/contracts';
import { coreSearchStaffUnitKey } from '@app/core-runtime/search/foundation/contracts';
import {
  ontosSearchCorpusUnit,
  ontosSearchLexicalScope,
  ontosSearchProfileFingerprint,
} from '@app/core-runtime/search/foundation/staff-corpus';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import { tokenizeLexicalText } from '@app/core-runtime/search/lexical/text';
import {
  compareCoreSearchText,
  CoreSearchStructuredCursorSchema,
  isCoreSearchPostgresText,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredCursorInput,
  CoreSearchStructuredPageRequestInput,
  CoreSearchWeightClass,
} from '@app/core-runtime/search/structured/contracts';
import { Effect, Option, Schema } from 'effect';

import type { InstalledModuleCatalogUnavailableError } from '../modules/installed-module-catalog.ts';
import { isScopeMismatch } from '../modules/shell-access-decisions.ts';
import { ontosSearchAdoption } from './adoption.ts';
import type { OntosSearchAdoption, OntosSearchIndexedUnit } from './adoption.ts';
import {
  ONTOS_SEARCH_BINDING,
  ONTOS_SEARCH_LEXICAL_POLICY,
  ONTOS_SEARCH_MAX_TERMS,
  ONTOS_SEARCH_ORDER,
  ONTOS_SEARCH_PAGE_SIZE,
} from './configuration.ts';
import { OntosSearchRequestRejected, OntosSearchResponseSchema } from './contracts.ts';
import type {
  OntosSearchRequest,
  OntosSearchResponse,
  OntosSearchResponseInput,
  OntosSearchUnitReportInput,
} from './contracts.ts';
import type { OntosSearchCorpusService } from './corpus.ts';
import { ShellProviderUnavailableError } from './provider-contracts.ts';

/*
 * One staff discovery request, executed in-process (F-4):
 *
 * 1. module states: one statement for every module with an indexed unit;
 * 2. one batched access decision: `listMany` asks, at the governed read's trusted operation time,
 *    every unit's own LIST declaration and every field read gate that governs its indexed text, in
 *    the company context its company scope decides (F-8), and answers a row predicate per question
 *    and a decision per gate;
 * 3. one Core page over the unified staff corpus, in the one snapshot Core owns: the caller's
 *    authorized units, row predicates, legal entities and hidden title and weight classes decide
 *    the visible population before matching, typo statistics, ordering, counting and limiting;
 * 4. the read's one set-based evidence write, settled by the governed read that runs this.
 *
 * No owner is called. A unit the caller may not list is not searched; a unit discovery cannot
 * search for this caller is reported and makes the answer partial, never matched as visible.
 */

export interface OntosSearchDependencies {
  /** The one batched list question of the request's access gate. */
  readonly access: Pick<AccessDecisionService, 'listMany'>;
  readonly catalog: Effect.Effect<Pick<InstalledModuleCatalog, 'contracts'>, InstalledModuleCatalogUnavailableError>;
  readonly corpus: OntosSearchCorpusService;
  readonly moduleStates: Pick<TenantModuleStateServiceContract, 'getTenantModuleStates'>;
}

/** The governed operation one discovery runs in: its trusted scope and its trusted operation time. */
export interface OntosSearchOperation {
  /** The post-wait trusted time of the governed read; every access decision is taken at it. */
  readonly now: Date;
  readonly scope: OperationalScope;
}

const unavailable = (kind?: string): ShellProviderUnavailableError =>
  new ShellProviderUnavailableError(kind === undefined ? {} : { cause: { kind } });
const reject = (code: OntosSearchRequestRejected['code']) => Effect.fail(new OntosSearchRequestRejected({ code }));

/** Core's longest exact code value, in Unicode scalars. */
const MAX_CODE_SCALARS = 240;
const UNICODE_SCALAR = /[\s\S]/gu;
const scalarCount = (text: string): number => text.match(UNICODE_SCALAR)?.length ?? 0;
/** A governed list read: the module state admits it as a read. */
const LIST_READ_ACCESS = 'read';
const SELECTION_REASON = 'the unit lists its records per company and no company is selected';
const OPTIONAL_SELECTION_REASON =
  'the unit lists its company records per company and no company is selected; only its records without a company are searched';
const NOT_READY_REASON = 'the unit has no serving corpus generation yet';

/** The client-held continuation: Core's cursor as URL-safe Base64 of its JSON form. */
const ContinuationSchema = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(Schema.fromJsonString(Schema.toEncoded(CoreSearchStructuredCursorSchema))),
);
const decodeContinuation = Schema.decodeUnknownEffect(ContinuationSchema);
const encodeContinuation = Schema.encodeEffect(ContinuationSchema);

/*
 * Mandatory predicates. Only these standalone phrases and `key:value` directives convey mandatory
 * intent; ordinary mentions stay text. The unified corpus evaluates no archive or role predicate,
 * so a request that carries one is refused, never answered as if the restriction held.
 */
const MANDATORY_PHRASE =
  /(?<!\S)(?:customers? only|suppliers? only|(?:include )?archived only|only include archived|do not include archived|include archived|exclude archived|active only|only archived|roles? only)(?!\S)/giu;
const DIRECTIVE = /(?<!\S)(?<key>includearchived|role):(?<value>\S*)/giu;

/** The mandatory predicates a staff request can carry. */
const PREDICATE_KEYS = ['archive', 'role'] as const;
const PredicateKeySchema = Schema.Literals(PREDICATE_KEYS);
/** One mandatory predicate: its key and value, or no value when the phrase names none. */
interface MandatoryPredicate {
  readonly key: typeof PredicateKeySchema.Type;
  readonly value?: string;
}

const phrasePredicate = (phrase: string): MandatoryPredicate => {
  const clause = phrase.toLowerCase();
  if (clause.startsWith('customer')) {
    return { key: 'role', value: 'CUSTOMER' };
  }
  if (clause.startsWith('supplier')) {
    return { key: 'role', value: 'SUPPLIER' };
  }
  if (clause.startsWith('role')) {
    return { key: 'role' };
  }
  if (clause === 'include archived') {
    return { key: 'archive', value: 'true' };
  }
  return clause === 'exclude archived' || clause === 'active only'
    ? { key: 'archive', value: 'false' }
    : { key: 'archive' };
};

const directivePredicate = (key: string, value: string): MandatoryPredicate => {
  if (key.toLowerCase() === 'role') {
    const role = value.toUpperCase();
    return role === 'CUSTOMER' || role === 'SUPPLIER' ? { key: 'role', value: role } : { key: 'role' };
  }
  const archived = value.toLowerCase();
  return archived === 'true' || archived === 'false' ? { key: 'archive', value: archived } : { key: 'archive' };
};

/** Every mandatory predicate of a request: its explicit filters, phrases and directives. */
const mandatoryPredicates = (request: OntosSearchRequest, query: string): readonly MandatoryPredicate[] => [
  ...(request.includeArchived === undefined
    ? []
    : [{ key: 'archive', value: String(request.includeArchived) } as const]),
  ...(request.role === undefined ? [] : [{ key: 'role', value: request.role } as const]),
  ...[...query.replaceAll(/\s+/gu, ' ').matchAll(MANDATORY_PHRASE)].map(([phrase]) => phrasePredicate(phrase)),
  ...[...query.matchAll(DIRECTIVE)].map(({ groups }) =>
    directivePredicate(groups?.['key'] ?? '', groups?.['value'] ?? ''),
  ),
];

/** Whether the predicates contradict each other or one names no single supported value. */
const contradictory = (predicates: readonly MandatoryPredicate[]): boolean =>
  predicates.some(({ value }) => value === undefined) ||
  PREDICATE_KEYS.some(
    (key) => new Set(predicates.flatMap((predicate) => (predicate.key === key ? [predicate.value] : []))).size > 1,
  );

/** What one admitted request searches: its lexical terms and the whole query as one exact identifier. */
interface AdmittedRequest {
  readonly after: Option.Option<CoreSearchStructuredCursorInput>;
  /** The whole query as one exact code probe; none when it cannot be a code value. */
  readonly code: Option.Option<string>;
  readonly query: string;
  readonly terms: readonly string[];
}

/** The request's query, terms and continuation, or the refusal of a request discovery cannot answer as asked. */
const admitRequest = Effect.fn('OntosSearch.admitRequest')(function* admitRequest(
  request: OntosSearchRequest,
): Effect.fn.Return<AdmittedRequest, OntosSearchRequestRejected> {
  const query = request.query.trim();
  if (!isCoreSearchPostgresText(query)) {
    return yield* reject('text');
  }
  const predicates = mandatoryPredicates(request, query);
  if (predicates.length > 0) {
    return yield* reject(contradictory(predicates) ? 'conflict' : 'filter');
  }
  const terms = tokenizeLexicalText(query).map(({ surface }) => surface);
  if (terms.length > ONTOS_SEARCH_MAX_TERMS) {
    return yield* reject('terms');
  }
  const code = Option.liftPredicate(query, (text) => text !== '' && scalarCount(text) <= MAX_CODE_SCALARS);
  const after =
    request.cursor === undefined
      ? Option.none()
      : Option.some(
          yield* decodeContinuation(request.cursor).pipe(Effect.catchTag('SchemaError', () => reject('cursor'))),
        );
  return { after, code, query, terms };
});

const slot = (text: string, index: number): LexicalRequestInput['slots'][number] => ({
  alternatives: [{ kind: 'token', text }],
  id: `slot-${index}`,
});

/**
 * The page request of one discovery: every term a mandatory slot, and the whole query as the one
 * independent exact identifier alternative. A query without words but with a code value is a
 * code-only request.
 */
const pageRequest = (
  admitted: AdmittedRequest,
  fingerprint: string,
  tenantId: string,
): CoreSearchStructuredPageRequestInput => {
  const base: CoreSearchStructuredPageRequestInput = {
    binding: ONTOS_SEARCH_BINDING,
    counts: [],
    filters: [],
    include: { matchedMembers: 0, total: true },
    order: ONTOS_SEARCH_ORDER,
    pageSize: ONTOS_SEARCH_PAGE_SIZE,
    profileFingerprint: fingerprint,
    unit: ontosSearchCorpusUnit(tenantId),
  };
  const [first, ...rest] = admitted.terms;
  const lexical: CoreSearchStructuredPageRequestInput =
    first === undefined
      ? base
      : {
          ...base,
          lexical: {
            query: admitted.query,
            request: {
              policy: ONTOS_SEARCH_LEXICAL_POLICY,
              rules: [],
              scope: ontosSearchLexicalScope(tenantId),
              slots: [slot(first, 0), ...rest.map((term, index) => slot(term, index + 1))],
            },
          },
        };
  const coded: CoreSearchStructuredPageRequestInput = Option.match(admitted.code, {
    onNone: () => lexical,
    onSome: (code) => ({ ...lexical, codes: { compatibility: 'strict', probes: [code] } }),
  });
  return Option.match(admitted.after, { onNone: () => coded, onSome: (after) => ({ ...coded, after }) });
};

type UnitDecision =
  | { readonly kind: 'authorized'; readonly unit: CoreSearchStaffAuthorizedUnit }
  | { readonly kind: 'excluded' }
  | { readonly kind: 'report'; readonly report: OntosSearchUnitReportInput };

const unitReport = (
  unit: CoreSearchStaffUnitInput,
  state: OntosSearchUnitReportInput['state'],
  reason: string,
): OntosSearchUnitReportInput => ({ moduleId: unit.moduleId, reason, resourceType: unit.resourceType, state });

/**
 * One list question of one unit: the company scope it is asked in and the company coverage its
 * admission grants (F-8). A tenant question (a `forbidden` or `optional` read, decided in the
 * tenant context, `gateScopeOf`) admits the entries without a company; a company question (a
 * `required` read, decided in the selected company) admits that company's entries.
 */
interface UnitQuestion {
  readonly indexed: OntosSearchIndexedUnit;
  readonly legalEntityScope: LegalEntityScope;
  readonly tenantWide: boolean;
}

/**
 * The list questions of one unit. A `required` unit is asked in the selected company; a `forbidden`
 * unit in the tenant context; an `optional` unit in the tenant context for its entries without a
 * company and, when a company is selected, also in that company for its company entries.
 */
const unitQuestions = (indexed: OntosSearchIndexedUnit, scope: OperationalScope): readonly UnitQuestion[] => {
  const { legalEntityScope } = indexed.carrier;
  if (legalEntityScope === 'required') {
    return [{ indexed, legalEntityScope, tenantWide: false }];
  }
  const tenant: UnitQuestion = { indexed, legalEntityScope, tenantWide: true };
  return legalEntityScope === 'optional' && scope.legalEntityId !== undefined
    ? [tenant, { indexed, legalEntityScope: 'required', tenantWide: false }]
    : [tenant];
};

/** One question's answers: its row admission and the decision of each of its unit's field read gates. */
interface QuestionAnswers {
  readonly fieldGrants: readonly boolean[];
  readonly row: UnitListAccess;
}

/**
 * The caller's answer to one question. A predicate the unit cannot evaluate is reported, never
 * widened or dropped; a company question without a selected company is reported as needing one;
 * any other refusal excludes the question's entries. An admission covers exactly the question's
 * coverage: the selected company's entries, or the entries without a company. A denied field read
 * gate hides the title and the weight classes it governs.
 */
const decideQuestion = (
  { indexed, tenantWide }: UnitQuestion,
  { fieldGrants, row }: QuestionAnswers,
  scope: OperationalScope,
): UnitDecision => {
  const { carrier, unit } = indexed;
  if (row.unsupportedDimensions.length > 0) {
    return {
      kind: 'report',
      report: unitReport(
        unit,
        'caller-unsupported',
        `the caller’s list access depends on ${row.unsupportedDimensions.join(', ')}, which the unit does not project`,
      ),
    };
  }
  const { legalEntityId } = scope;
  if (isScopeMismatch(row.decision) || (!tenantWide && legalEntityId === undefined)) {
    return { kind: 'report', report: unitReport(unit, 'selection-required', SELECTION_REASON) };
  }
  if (Option.isNone(row.predicate)) {
    return { kind: 'excluded' };
  }
  const denied = carrier.fieldGates.filter((_gate, index) => fieldGrants[index] !== true);
  const hiddenWeightClasses: readonly CoreSearchWeightClass[] = [...new Set(denied.flatMap(({ classes }) => classes))];
  return {
    kind: 'authorized',
    unit: {
      hiddenTitle: denied.some(({ title }) => title),
      hiddenWeightClasses,
      legalEntityIds: tenantWide || legalEntityId === undefined ? [] : [legalEntityId],
      predicate: row.predicate.value,
      tenantWide,
      unit,
    },
  };
};

/**
 * The one batched access decision: every question of every active indexed unit (its LIST
 * declaration and every field read gate of its indexed text, in the question's company scope),
 * asked at once at the operation's trusted time. Any answer Core Access cannot give makes the whole
 * discovery unavailable: a field authority that is not resolved never shows the text it governs.
 * An `optional` unit searched without a selected company is reported: its company entries were not
 * searched.
 */
const decideUnits = Effect.fn('OntosSearch.decideUnits')(function* decideUnits(
  access: OntosSearchDependencies['access'],
  units: readonly OntosSearchIndexedUnit[],
  { now, scope }: OntosSearchOperation,
) {
  const asked = units.flatMap((indexed) => unitQuestions(indexed, scope));
  const questions = asked.flatMap(({ indexed, legalEntityScope }): ListManyInput[] => {
    const question = (accessDeclaration: ListManyInput['carrier']['accessDeclaration']): ListManyInput => ({
      carrier: { accessDeclaration },
      legalEntityScope,
      now,
      projectedDimensions: indexed.projectedDimensions,
      scope,
    });
    return [
      question(indexed.carrier.accessDeclaration),
      ...indexed.carrier.fieldGates.map(({ group }) => question(group)),
    ];
  });
  const answers = yield* access.listMany(questions);
  if (answers.length !== questions.length || answers.some(({ decision }) => decision.outcome === 'UNAVAILABLE')) {
    return yield* unavailable('access');
  }
  const decisions = asked.flatMap((question, index) => {
    const start = asked.slice(0, index).reduce((sum, { indexed }) => sum + 1 + indexed.carrier.fieldGates.length, 0);
    const [row, ...gates] = answers.slice(start, start + 1 + question.indexed.carrier.fieldGates.length);
    return row === undefined
      ? []
      : [
          decideQuestion(
            question,
            { fieldGrants: gates.map(({ decision }) => decision.outcome === 'ALLOWED'), row },
            scope,
          ),
        ];
  });
  const unselected = units.flatMap(({ carrier, unit }): UnitDecision[] =>
    carrier.legalEntityScope === 'optional' && scope.legalEntityId === undefined
      ? [{ kind: 'report', report: unitReport(unit, 'selection-required', OPTIONAL_SELECTION_REASON) }]
      : [],
  );
  return [...decisions, ...unselected];
});

/** The indexed units whose module the tenant's state admits for a read (one statement). */
const activeUnits = Effect.fn('OntosSearch.activeUnits')(function* activeUnits(
  moduleStates: OntosSearchDependencies['moduleStates'],
  indexed: readonly OntosSearchIndexedUnit[],
  tenantId: string,
) {
  const moduleIds = [...new Set(indexed.map(({ moduleId }) => moduleId))].toSorted(compareCoreSearchText);
  const states = yield* moduleStates
    .getTenantModuleStates(tenantId, moduleIds)
    .pipe(Effect.mapError((failure) => unavailable(failure._tag)));
  const keys = states.map(({ moduleKey }) => moduleKey);
  const known = new Set(moduleIds);
  if (new Set(keys).size !== keys.length || keys.some((moduleKey) => !known.has(moduleKey))) {
    return yield* unavailable('module-states');
  }
  const stateByModule = new Map(states.map(({ moduleKey, state }) => [moduleKey, state]));
  return indexed.filter(
    ({ moduleId }) => decideModuleStateAccess(stateByModule.get(moduleId) ?? null, LIST_READ_ACCESS) === 'allow',
  );
});

/** The hits of a page, each a hit of an authorized unit of the caller's tenant; anything else is a contract breach. */
const releasedHits = (
  page: CoreSearchStaffPage,
  authorized: readonly CoreSearchStaffAuthorizedUnit[],
  tenantId: string,
): Effect.Effect<OntosSearchResponseInput['results'], ShellProviderUnavailableError> => {
  const authorizedKeys = new Set(authorized.map(({ unit }) => `${unit.moduleId}\u0000${unit.resourceType}`));
  const results = page.hits.map(({ document: { ref, title } }) => {
    const hitRef = {
      moduleId: ref.moduleId,
      resourceId: ref.resourceId,
      resourceType: ref.resourceType,
      tenantId: ref.tenantId,
    };
    return title === ''
      ? { kind: 'resource' as const, ref: hitRef }
      : { kind: 'resource' as const, ref: hitRef, title };
  });
  const released = results.every(
    ({ ref }) => ref.tenantId === tenantId && authorizedKeys.has(`${ref.moduleId}\u0000${ref.resourceType}`),
  );
  return released ? Effect.succeed(results) : Effect.fail(unavailable('foreign-hit'));
};

const decodeResponse = Schema.decodeUnknownEffect(OntosSearchResponseSchema, { onExcessProperty: 'error' });

/** A page of released hits: the results, the exact total and the continuation after the last hit. */
interface ReleasedPage {
  readonly next: Option.Option<string>;
  readonly results: OntosSearchResponseInput['results'];
  readonly total: number;
}

const NO_PAGE: ReleasedPage = { next: Option.none(), results: [], total: 0 };

/** The answer: the released page and every report, partial exactly when a report names something searchable. */
const respond = (
  adoption: OntosSearchAdoption,
  callerReports: readonly OntosSearchUnitReportInput[],
  page: ReleasedPage,
): Effect.Effect<OntosSearchResponse, ShellProviderUnavailableError> => {
  const answer: OntosSearchResponseInput = {
    partial: adoption.partial || callerReports.length > 0,
    reports: [...adoption.reports, ...callerReports],
    results: page.results,
    total: page.total,
  };
  return decodeResponse(
    Option.match(page.next, { onNone: () => answer, onSome: (next) => ({ ...answer, next }) }),
  ).pipe(Effect.mapError((failure) => unavailable(failure._tag)));
};

/** The authorized units Core reports as serving nothing yet: not ready, never an empty match. */
const notReadyReports = (page: CoreSearchStaffPage): readonly OntosSearchUnitReportInput[] =>
  page.unavailableUnits.map((unit) => unitReport(unit, 'not-ready', NOT_READY_REASON));

type DiscoverArguments = readonly [
  dependencies: OntosSearchDependencies,
  operation: OntosSearchOperation,
  request: OntosSearchRequest,
];

/** One discovery request, from the request text to the released hits and the reports. */
export const discoverOntosSearch = Effect.fn('OntosSearch.discover')(function* discover(
  ...[dependencies, operation, request]: DiscoverArguments
): Effect.fn.Return<OntosSearchResponse, OntosSearchRequestRejected | ShellProviderUnavailableError> {
  const { scope } = operation;
  const admitted = yield* admitRequest(request);
  const catalog = yield* dependencies.catalog.pipe(Effect.mapError((failure) => unavailable(failure._tag)));
  const adoption = ontosSearchAdoption(catalog);
  if ((admitted.terms.length === 0 && Option.isNone(admitted.code)) || adoption.indexed.length === 0) {
    return yield* respond(adoption, [], NO_PAGE);
  }
  const active = yield* activeUnits(dependencies.moduleStates, adoption.indexed, scope.tenantId);
  if (active.length === 0) {
    return yield* respond(adoption, [], NO_PAGE);
  }
  const decisions = yield* decideUnits(dependencies.access, active, operation);
  const callerReports = decisions.flatMap((decision) => (decision.kind === 'report' ? [decision.report] : []));
  const authorized = decisions.flatMap((decision) => (decision.kind === 'authorized' ? [decision.unit] : []));
  if (authorized.length === 0) {
    return yield* respond(adoption, callerReports, NO_PAGE);
  }
  const fingerprint = yield* ontosSearchProfileFingerprint.pipe(
    Effect.mapError((failure) => unavailable(failure._tag)),
  );
  const corpus = yield* dependencies.corpus.forTenant(scope.tenantId);
  const invalid = () =>
    Option.isNone(admitted.after) ? Effect.fail(unavailable('projection-invalid')) : reject('cursor');
  const page = yield* corpus
    .queryPage(pageRequest(admitted, fingerprint, scope.tenantId), { units: authorized }, scope)
    .pipe(
      Effect.catchTags({
        CoreSearchProjectionInvalid: invalid,
        CoreSearchProjectionUnavailable: () => Effect.fail(unavailable('projection-unavailable')),
        LexicalAnalyzerUnavailable: () => Effect.fail(unavailable('analyzer-unavailable')),
        LexicalInvalid: () => reject('terms'),
        LexicalTooComplex: () => reject('terms'),
        LexicalUnsupported: () => reject('terms'),
      }),
    );
  const authorizedKeys = new Set(authorized.map(({ unit }) => coreSearchStaffUnitKey(unit)));
  if (page.unavailableUnits.some((unit) => !authorizedKeys.has(coreSearchStaffUnitKey(unit)))) {
    return yield* unavailable('foreign-unit');
  }
  if (page.total === undefined) {
    return yield* unavailable('total');
  }
  const { total } = page;
  const results = yield* releasedHits(page, authorized, scope.tenantId);
  const next =
    page.next === undefined
      ? Option.none()
      : Option.some(yield* encodeContinuation(page.next).pipe(Effect.mapError((failure) => unavailable(failure._tag))));
  return yield* respond(adoption, [...callerReports, ...notReadyReports(page)], { next, results, total });
});
