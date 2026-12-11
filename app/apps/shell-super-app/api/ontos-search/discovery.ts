import { decideModuleStateAccess } from '@app/core-runtime';
import type { LegalEntityScope, OperationalScope, TenantModuleStateServiceContract } from '@app/core-runtime';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import type {
  AccessDecisionService,
  ListAccessDimension,
  ListManyInput,
  UnitListAccess,
} from '@app/core-runtime/access/enforcement';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffAuthorizedUnit,
  CoreSearchStaffPage,
  CoreSearchStaffUnitInput,
} from '@app/core-runtime/search/foundation/contracts';
import {
  coreSearchStaffRegistrationFingerprint,
  coreSearchStaffUnitKey,
} from '@app/core-runtime/search/foundation/contracts';
import { coreSearchStaffVisibilityKey } from '@app/core-runtime/search/foundation/staff-visibility';
import type { CoreSearchStaffVisibilityRefInput } from '@app/core-runtime/search/foundation/staff-visibility';
import {
  ontosSearchCorpusUnit,
  ontosSearchLexicalScope,
  ontosSearchProfileFingerprint,
} from '@app/core-runtime/search/foundation/staff-corpus';
import type { LexicalRequestInput } from '@app/core-runtime/search/lexical/contracts';
import { tokenizeLexicalText } from '@app/core-runtime/search/lexical/text';
import {
  compareCoreSearchText,
  coreSearchStableJson,
  CoreSearchStructuredCursorSchema,
  isCoreSearchPostgresText,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredCursorInput,
  CoreSearchStructuredPageRequestInput,
  CoreSearchWeightClass,
} from '@app/core-runtime/search/structured/contracts';
import { Effect, Match, Option, Schema } from 'effect';

import {
  ONTOS_SEARCH_MAX_SUGGESTIONS,
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
} from '../../shared/browser-api.ts';
import type {
  OntosSearchRequest,
  OntosSearchResponse,
  OntosSearchSuggestionsResponse,
} from '../../shared/browser-api.ts';
import type {
  InstalledModuleCatalogUnavailableError,
  ShellInstalledCatalog,
} from '../modules/installed-module-catalog.ts';
import { ontosSearchAdoption } from './adoption.ts';
import type {
  OntosSearchAdoption,
  OntosSearchAdoptionReport,
  OntosSearchIndexedUnit,
  OntosSearchOwnerCheck,
  OntosSearchVisibility,
} from './adoption.ts';
import {
  ONTOS_SEARCH_BINDING,
  ONTOS_SEARCH_LEXICAL_POLICY,
  ONTOS_SEARCH_MAX_TERMS,
  ONTOS_SEARCH_ORDER,
  ONTOS_SEARCH_PAGE_SIZE,
} from './configuration.ts';
import { OntosSearchRequestRejected } from './contracts.ts';
import type { OntosSearchResponseInput, OntosSearchUnitReportInput } from './contracts.ts';
import type { OntosSearchCorpusService } from './corpus.ts';
import { ShellProviderUnavailableError } from './provider-contracts.ts';

/*
 * One staff discovery request (F-4), in two sequential phases owned by the governed `{ run }` read
 * (decision 3): no SQL connection is held by the first while the second runs.
 *
 * 1. Admission (`prepareOntosSearch`), inside the read's fenced READ COMMITTED governed transaction:
 *    the request is validated; one statement reads the tenant states of every module the answer can
 *    concern; one batched access decision (`listMany`) asks, at the read's trusted operation time,
 *    every unit's own LIST declaration and every field read gate of its indexed text, in the company
 *    context its company scope decides (F-8). It returns only immutable data: a complete short
 *    answer, or the admitted page request, authorization, scope and caller reports. Never an
 *    executor, a gate or a deferred query bound to the transaction.
 * 2. The page (`pageOntosSearch`), after that transaction ended: one Core page over the unified
 *    staff corpus in the one REPEATABLE READ READ ONLY snapshot Core owns. The caller's authorized
 *    units, row predicates, legal entities and hidden title and weight classes decide the visible
 *    population before matching, typo statistics, ordering, counting and limiting.
 *
 * An owner is called only for an owner-checked unit: its batched visibility read admits the page's
 * candidates of that unit before release. A unit the caller may not list is not searched and not reported. A report
 * names only coverage the caller has: a unit of a module readable in the tenant whose records the
 * caller's own list access shows, but that discovery cannot (fully) search for this caller.
 */

/** An indexed unit with the fingerprint of the registration it is indexed under, in the neutral profile. */
export interface OntosSearchReleaseUnit extends OntosSearchIndexedUnit {
  readonly registrationFingerprint: string;
}

/**
 * What discovery needs of one installed release and nothing of a caller: its adoption and the
 * fingerprints every decision is bound to. A release's catalog is immutable, so this is computed
 * once per composition revision (`OntosSearchFactoryLive`), never once per request.
 */
export interface OntosSearchRelease {
  readonly indexed: readonly OntosSearchReleaseUnit[];
  readonly profileFingerprint: string;
  readonly reports: OntosSearchAdoption['reports'];
}

/** What the governed admission phase reads, all bound to its one transaction. */
export interface OntosSearchAdmissionDependencies {
  /** The one batched list question of the request's access gate. */
  readonly access: Pick<AccessDecisionService, 'listMany'>;
  readonly catalog: Effect.Effect<
    Pick<ShellInstalledCatalog, 'composition' | 'contracts'>,
    InstalledModuleCatalogUnavailableError
  >;
  readonly moduleStates: Pick<TenantModuleStateServiceContract, 'getTenantModuleStates'>;
  /** The release view of the request's catalog (`ontosSearchRelease`, once per composition revision). */
  readonly release: (
    catalog: Pick<ShellInstalledCatalog, 'composition' | 'contracts'>,
  ) => Effect.Effect<OntosSearchRelease, ShellProviderUnavailableError>;
}

/** The governed operation one discovery runs in: its trusted scope and its trusted operation time. */
export interface OntosSearchOperation {
  /** The post-wait trusted time of the governed read; every access decision is taken at it. */
  readonly now: Date;
  readonly scope: OperationalScope;
}

/** An authorized owner-checked unit: its candidates are released only as its owner's visibility read admits them. */
export interface OntosSearchOwnerCheckedUnit extends OntosSearchOwnerCheck {
  readonly moduleId: string;
  readonly resourceType: string;
}

/** An admitted request whose answer needs one Core page. Immutable data only. */
export interface OntosSearchPageAdmission {
  readonly authorization: CoreSearchStaffAuthorization;
  /** The installed composition the admission classified the units under. */
  readonly compositionRevision: string;
  readonly kind: 'page';
  /** The authorized owner-checked units; empty when Core decides every candidate. */
  readonly ownerChecked: readonly OntosSearchOwnerCheckedUnit[];
  /** The caller's coverage reports, decided in the admission. */
  readonly reports: readonly OntosSearchUnitReportInput[];
  readonly request: CoreSearchStructuredPageRequestInput;
  readonly scope: OperationalScope;
}

/** The admission's result: a complete short answer, or the one page it admits. */
export type OntosSearchAdmission =
  | {
      readonly compositionRevision: string;
      readonly kind: 'answered';
      readonly response: OntosSearchResponse;
    }
  | OntosSearchPageAdmission;

const unavailable = (kind?: string): ShellProviderUnavailableError =>
  new ShellProviderUnavailableError(kind === undefined ? {} : { cause: { kind } });
const reject = (code: OntosSearchRequestRejected['code']) => Effect.fail(new OntosSearchRequestRejected({ code }));

/** The release view of one installed catalog: its adoption, the profile fingerprint and each unit's fingerprint. */
export const ontosSearchRelease = Effect.fn('OntosSearch.release')(function* release(
  catalog: Pick<ShellInstalledCatalog, 'contracts'>,
): Effect.fn.Return<OntosSearchRelease, ShellProviderUnavailableError> {
  const profileFingerprint = yield* ontosSearchProfileFingerprint.pipe(
    Effect.mapError((failure) => unavailable(failure._tag)),
  );
  const { indexed, reports } = ontosSearchAdoption(catalog);
  return {
    indexed: indexed.map((unit) => ({
      ...unit,
      registrationFingerprint: coreSearchStaffRegistrationFingerprint(unit.registration, profileFingerprint),
    })),
    profileFingerprint,
    reports,
  };
});

/** Core's longest exact code value, in Unicode scalars. */
const MAX_CODE_SCALARS = 240;
const UNICODE_SCALAR = /[\s\S]/gu;
const scalarCount = (text: string): number => text.match(UNICODE_SCALAR)?.length ?? 0;
/** A governed list read: the module state admits it as a read. */
const LIST_READ_ACCESS = 'read';
const CALLER_UNSUPPORTED = 'caller-unsupported';
const SELECTION_REQUIRED = 'selection-required';
const NOTHING_TO_SEARCH = 'nothing-to-search';
const OPTIONAL_SELECTION_REASON =
  'the unit lists its company records per company and no company is selected; only its records without a company are searched';
const NOT_READY_REASON = 'the unit has no serving corpus generation yet';
export const NARROWER_FIELD_REASON =
  'the caller’s field access to text of the unit is narrower than its list access; that text is not searched';

/** The client-held continuation: Core's cursor as URL-safe Base64 of its JSON form. */
const ContinuationSchema = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(Schema.fromJsonString(Schema.toEncoded(CoreSearchStructuredCursorSchema))),
);
const decodeContinuation = Schema.decodeUnknownEffect(ContinuationSchema);
const encodeContinuation = Schema.encodeEffect(ContinuationSchema);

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
  // Only the request's explicit fields are filters. The query itself is always text.
  if (request.includeArchived !== undefined || request.role !== undefined) {
    return yield* reject('filter');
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
  | { readonly kind: 'report'; readonly report: OntosSearchUnitReportInput };

const unitReport = (
  unit: CoreSearchStaffUnitInput,
  state: OntosSearchUnitReportInput['state'],
  reason: string,
): UnitDecision => ({
  kind: 'report',
  report: { moduleId: unit.moduleId, reason, resourceType: unit.resourceType, state },
});

/**
 * One company context a unit's list read is asked in, and the company coverage its admission grants
 * (F-8). A tenant question (a `forbidden` or `optional` read, decided in the tenant context,
 * `gateScopeOf`) admits the entries without a company; a company question (asked as `required`,
 * decided in the selected company) admits that company's entries.
 */
interface ScopeQuestion {
  readonly legalEntityScope: LegalEntityScope;
  readonly tenantWide: boolean;
}

/**
 * The company contexts of a unit's list read. A `required` read is asked in the selected company
 * and not at all without one: no answer in another context could establish that the caller sees
 * any of its records. A `forbidden` read is asked in the tenant context; an `optional` read in the
 * tenant context for its entries without a company and, when a company is selected, also in that
 * company for its company entries.
 */
const scopeQuestions = (legalEntityScope: LegalEntityScope, scope: OperationalScope): readonly ScopeQuestion[] => {
  const company: ScopeQuestion = { legalEntityScope: 'required', tenantWide: false };
  if (legalEntityScope === 'required') {
    return scope.legalEntityId === undefined ? [] : [company];
  }
  const tenant: ScopeQuestion = { legalEntityScope, tenantWide: true };
  return legalEntityScope === 'optional' && scope.legalEntityId !== undefined ? [tenant, company] : [tenant];
};

/** One list question of one indexed unit, in one company context. */
interface UnitQuestion extends ScopeQuestion {
  readonly indexed: OntosSearchReleaseUnit;
}

/**
 * The questions of one indexed unit. A unit whose entries name no company while its read is decided
 * in the selected company (`unrecordedLegalEntity`) asks that company question, and its admission
 * covers the entries without a company.
 */
const unitQuestions = (indexed: OntosSearchReleaseUnit, scope: OperationalScope): readonly UnitQuestion[] =>
  scopeQuestions(indexed.carrier.legalEntityScope, scope).map((question) => ({
    ...question,
    indexed,
    tenantWide: question.tenantWide || indexed.carrier.unrecordedLegalEntity,
  }));

/** One question's answers: its row admission and the whole answer of each of its unit's field read gates. */
interface QuestionAnswers {
  readonly fields: readonly UnitListAccess[];
  readonly row: UnitListAccess;
}

type ListAccessGroup = ListAccessPredicate['groups'][number];
type ListAccessClause = ListAccessGroup['clauses'][number];
type ListAccessCondition = ListAccessClause['conditions'][number];

/** The whole scope as one group: what a predicate without groups admits. */
const ALL_IN_SCOPE: ListAccessGroup = { clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] };

const isSubset = (narrow: readonly string[], wide: readonly string[]): boolean => {
  const members = new Set(wide);
  return narrow.every((member) => members.has(member));
};

/** Whether every row meeting the row condition provably meets the field condition. */
const conditionImplies = (row: ListAccessCondition, field: ListAccessCondition): boolean =>
  Match.value(field).pipe(
    Match.tag('AllInScope', () => true),
    Match.tag('RecordKeyIn', ({ recordKeys }) =>
      Match.value(row).pipe(
        Match.tag('RecordKeyIn', (narrow) => isSubset(narrow.recordKeys, recordKeys)),
        Match.orElse(() => false),
      ),
    ),
    Match.tag('TeamMemberOf', ({ teamIds }) =>
      Match.value(row).pipe(
        Match.tag('TeamMemberOf', (narrow) => isSubset(narrow.teamIds, teamIds)),
        Match.orElse(() => false),
      ),
    ),
    Match.tag('AmountWithinCeiling', ({ ceiling }) =>
      Match.value(row).pipe(
        Match.tag(
          'AmountWithinCeiling',
          (narrow) => narrow.ceiling.currency === ceiling.currency && narrow.ceiling.limitMinor <= ceiling.limitMinor,
        ),
        Match.orElse(() => false),
      ),
    ),
    Match.orElse(() => coreSearchStableJson(row) === coreSearchStableJson(field)),
  );

/** A clause (AND) implies another when each of the other's conditions follows from one of its own. */
const clauseImplies = (row: ListAccessClause, field: ListAccessClause): boolean =>
  field.conditions.every((fieldCondition) =>
    row.conditions.some((rowCondition) => conditionImplies(rowCondition, fieldCondition)),
  );

/** A group (OR) implies another when each of its clauses implies one of the other's clauses. */
const groupImplies = (row: ListAccessGroup, field: ListAccessGroup): boolean =>
  row.clauses.every((rowClause) => field.clauses.some((fieldClause) => clauseImplies(rowClause, fieldClause)));

/**
 * Whether the row predicate provably implies the field predicate (both AND of OR groups): each
 * field group follows from one row group. The proof is sound, not complete; an implication it
 * cannot prove counts as none.
 */
const predicateImplies = (rows: ListAccessPredicate, field: ListAccessPredicate): boolean => {
  const rowGroups = rows.groups.length === 0 ? [ALL_IN_SCOPE] : rows.groups;
  return field.groups.every((fieldGroup) => rowGroups.some((rowGroup) => groupImplies(rowGroup, fieldGroup)));
};

/**
 * Whether a field read gate's answer covers every row the question's row answer admits: allowed,
 * evaluable over the unit's projection, and a predicate every admitted row provably meets (the
 * whole scope, the row predicate itself in any order, or a superset of record keys, teams or an
 * amount ceiling). Any other answer (a denial, an unsupported, narrower or unprovable predicate) is
 * never a blanket field grant: the text it governs stays hidden.
 */
const coversAdmittedRows = (field: UnitListAccess, rows: ListAccessPredicate): boolean =>
  field.decision.outcome === 'ALLOWED' &&
  field.unsupportedDimensions.length === 0 &&
  Option.exists(field.predicate, (predicate) => predicateImplies(rows, predicate));

/**
 * The caller's answer to one question. A row predicate the unit cannot evaluate is reported, never
 * widened or dropped; any refusal excludes the question's entries without a report. An admission
 * covers exactly the question's coverage: the selected company's entries, or the entries without a
 * company. A field read gate whose answer does not cover the admitted rows hides the title and the
 * weight classes it governs; when that answer admitted some rows, the narrower coverage is reported.
 */
const decideQuestion = (
  { indexed, tenantWide }: UnitQuestion,
  { fields, row }: QuestionAnswers,
  scope: OperationalScope,
): readonly UnitDecision[] => {
  const { carrier, unit } = indexed;
  if (row.unsupportedDimensions.length > 0) {
    return [
      unitReport(
        unit,
        CALLER_UNSUPPORTED,
        `the caller’s list access depends on ${row.unsupportedDimensions.join(', ')}, which the unit does not project`,
      ),
    ];
  }
  const { legalEntityId } = scope;
  if (Option.isNone(row.predicate) || (!tenantWide && legalEntityId === undefined)) {
    return [];
  }
  const predicate = row.predicate.value;
  const covered = carrier.fieldGates.map((_gate, index) => {
    const field = fields[index];
    return field !== undefined && coversAdmittedRows(field, predicate);
  });
  const denied = carrier.fieldGates.filter((_gate, index) => covered[index] !== true);
  const hiddenWeightClasses: readonly CoreSearchWeightClass[] = [...new Set(denied.flatMap(({ classes }) => classes))];
  const authorized: UnitDecision = {
    kind: 'authorized',
    unit: {
      hiddenTitle: denied.some(({ title }) => title),
      hiddenWeightClasses,
      legalEntityIds: tenantWide || legalEntityId === undefined ? [] : [legalEntityId],
      predicate,
      registrationFingerprint: indexed.registrationFingerprint,
      tenantWide,
      unit,
    },
  };
  const narrowed = fields.some((field, index) => covered[index] !== true && field.decision.outcome === 'ALLOWED');
  return narrowed ? [authorized, unitReport(unit, CALLER_UNSUPPORTED, NARROWER_FIELD_REASON)] : [authorized];
};

/** An installed unit discovery does not search, with the owner list read its visibility is asked under. */
interface VisibleReport {
  readonly report: OntosSearchAdoptionReport;
  readonly visibility: OntosSearchVisibility;
}

/** The report as the caller sees it: the classification without the owner list read. */
const callerReportOf = ({ report }: VisibleReport): OntosSearchUnitReportInput => {
  const { visibility: _visibility, ...shown } = report;
  return shown;
};

/** What the one batched access decision admits: the authorized units and the caller's coverage reports. */
interface UnitDecisions {
  readonly authorized: readonly CoreSearchStaffAuthorizedUnit[];
  readonly reports: readonly OntosSearchUnitReportInput[];
}

/**
 * The one batched access decision: every question of every active indexed unit (its LIST
 * declaration and every field read gate of its indexed text, in the question's company scope) and
 * the owner list read of every active unit discovery does not search, asked at once at the
 * operation's trusted time. Any answer Core Access cannot give makes the whole discovery
 * unavailable: an authority that is not resolved never shows the text it governs. A unit discovery
 * does not search is reported exactly when its list read admits rows for the caller in one of the
 * company contexts an indexed unit of its company scope is asked in. An `optional` unit searched
 * without a selected company is reported only when the caller may list its records without a
 * company: its company entries were not searched. A `required` unit without a selected company is
 * asked nothing and reported to no one: no answer establishes that the caller sees its records.
 */
type DecideArguments = readonly [
  access: OntosSearchAdmissionDependencies['access'],
  units: readonly OntosSearchReleaseUnit[],
  visible: readonly VisibleReport[],
  operation: OntosSearchOperation,
];

const decideUnits = Effect.fn('OntosSearch.decideUnits')(function* decideUnits(
  ...[access, units, visible, { now, scope }]: DecideArguments
): Effect.fn.Return<UnitDecisions, ShellProviderUnavailableError> {
  const question = (
    accessDeclaration: ListManyInput['carrier']['accessDeclaration'],
    legalEntityScope: LegalEntityScope,
    projectedDimensions: readonly ListAccessDimension[],
  ): ListManyInput => ({ carrier: { accessDeclaration }, legalEntityScope, now, projectedDimensions, scope });
  const asked = units.flatMap((indexed) => unitQuestions(indexed, scope));
  const unitAsks = asked.map(({ indexed, legalEntityScope }) => [
    question(indexed.carrier.accessDeclaration, legalEntityScope, indexed.projectedDimensions),
    ...indexed.carrier.fieldGates.map(({ group }) => question(group, legalEntityScope, indexed.projectedDimensions)),
  ]);
  // A unit discovery does not search is asked in the same company contexts as an indexed one.
  const visibilityAsks = visible.flatMap(({ visibility }, owner) =>
    scopeQuestions(visibility.legalEntityScope, scope).map(({ legalEntityScope }) => ({
      input: question(visibility.accessDeclaration, legalEntityScope, visibility.projectedDimensions),
      owner,
    })),
  );
  // Each unit question's own answers are the ones asked for it: its row, then its field gates.
  const owned = unitAsks.flatMap((asks, owner) => asks.map((input) => ({ input, owner })));
  const questions = [...owned.map(({ input }) => input), ...visibilityAsks.map(({ input }) => input)];
  if (questions.length === 0) {
    return { authorized: [], reports: [] };
  }
  const answers = yield* access.listMany(questions);
  if (answers.length !== questions.length || answers.some(({ decision }) => decision.outcome === 'UNAVAILABLE')) {
    return yield* unavailable('access');
  }
  const unitAnswers = answers.slice(0, owned.length);
  const decisions = asked.flatMap((unitQuestion, index) => {
    const [row, ...fields] = unitAnswers.filter((_answer, position) => owned[position]?.owner === index);
    if (row === undefined) {
      return [];
    }
    const decided = decideQuestion(unitQuestion, { fields, row }, scope);
    const { carrier, unit } = unitQuestion.indexed;
    return carrier.legalEntityScope === 'optional' &&
      scope.legalEntityId === undefined &&
      decided.some(({ kind }) => kind === 'authorized')
      ? [...decided, unitReport(unit, SELECTION_REQUIRED, OPTIONAL_SELECTION_REASON)]
      : decided;
  });
  const visibilityAnswers = answers.slice(owned.length);
  // A report is shown once when any of its unit's company contexts establishes visibility.
  const shown = visible.flatMap((report, index) =>
    visibilityAsks.some(
      ({ owner }, position) => owner === index && visibilityAnswers[position]?.decision.outcome === 'ALLOWED',
    )
      ? [callerReportOf(report)]
      : [],
  );
  const reports = [...shown, ...decisions.flatMap((decision) => (decision.kind === 'report' ? [decision.report] : []))];
  // Two company contexts of one unit can give the same reason: it is reported once.
  const distinct = new Map(
    reports.map((report) => [
      coreSearchStableJson([report.moduleId, report.resourceType ?? '', report.state, report.reason ?? '']),
      report,
    ]),
  );
  return {
    authorized: decisions.flatMap((decision) => (decision.kind === 'authorized' ? [decision.unit] : [])),
    reports: [...distinct.values()],
  };
});

/** The modules of the request the tenant's state admits for a read (one statement for all of them). */
const readableModules = Effect.fn('OntosSearch.readableModules')(function* readableModules(
  moduleStates: OntosSearchAdmissionDependencies['moduleStates'],
  candidates: readonly string[],
  tenantId: string,
): Effect.fn.Return<ReadonlySet<string>, ShellProviderUnavailableError> {
  const moduleIds = [...new Set(candidates)].toSorted(compareCoreSearchText);
  const states = yield* moduleStates
    .getTenantModuleStates(tenantId, moduleIds)
    .pipe(Effect.mapError((failure) => unavailable(failure._tag)));
  const keys = states.map(({ moduleKey }) => moduleKey);
  const known = new Set(moduleIds);
  if (new Set(keys).size !== keys.length || keys.some((moduleKey) => !known.has(moduleKey))) {
    return yield* unavailable('module-states');
  }
  return new Set(
    states.flatMap(({ moduleKey, state }) =>
      decideModuleStateAccess(state, LIST_READ_ACCESS) === 'allow' ? [moduleKey] : [],
    ),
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

/**
 * A page of released hits: the results, the continuation after the last hit and the exact total. The
 * total is absent when the population holds an owner-checked unit: Core counts its candidates, and
 * only the owner knows how many of them the caller may see.
 */
interface ReleasedPage {
  readonly next: Option.Option<string>;
  readonly results: OntosSearchResponseInput['results'];
  readonly total?: number;
}

const NO_PAGE: ReleasedPage = { next: Option.none(), results: [], total: 0 };

/** The answer: the released page and the caller's reports, partial exactly when one names missing coverage. */
const respond = (
  reports: readonly OntosSearchUnitReportInput[],
  page: ReleasedPage,
): Effect.Effect<OntosSearchResponse, ShellProviderUnavailableError> => {
  const counted: OntosSearchResponseInput = {
    partial: reports.some(({ state }) => state !== NOTHING_TO_SEARCH),
    reports,
    results: page.results,
  };
  const answer = page.total === undefined ? counted : { ...counted, total: page.total };
  return decodeResponse(
    Option.match(page.next, { onNone: () => answer, onSome: (next) => ({ ...answer, next }) }),
  ).pipe(Effect.mapError((failure) => unavailable(failure._tag)));
};

/** The authorized units Core reports as serving nothing yet: not ready, never an empty match. */
const notReadyReports = (
  unavailableUnits: CoreSearchStaffPage['unavailableUnits'],
): readonly OntosSearchUnitReportInput[] =>
  [...new Map(unavailableUnits.map((unit) => [coreSearchStaffUnitKey(unit), unit])).values()].map((unit) => ({
    moduleId: unit.moduleId,
    reason: NOT_READY_REASON,
    resourceType: unit.resourceType,
    state: 'not-ready' as const,
  }));

type PrepareArguments = readonly [
  dependencies: OntosSearchAdmissionDependencies,
  operation: OntosSearchOperation,
  request: OntosSearchRequest,
];

/**
 * The governed admission of one discovery request, from the request text to the admitted page or a
 * complete short answer. Every request without a searchable population (a blank query, or no
 * indexed, active or authorized unit) is answered here: an empty first page, or, for a
 * continuation, the `cursor` refusal that restarts from the first page, never an empty success
 * that looks like the end of the results. A nonempty population leaves the continuation to Core's
 * own basis checks.
 */
export const prepareOntosSearch = Effect.fn('OntosSearch.prepare')(function* prepare(
  ...[dependencies, operation, request]: PrepareArguments
): Effect.fn.Return<OntosSearchAdmission, OntosSearchRequestRejected | ShellProviderUnavailableError> {
  const { scope } = operation;
  const admitted = yield* admitRequest(request);
  const catalog = yield* dependencies.catalog.pipe(Effect.mapError((failure) => unavailable(failure._tag)));
  const compositionRevision = catalog.composition.revision;
  const noPopulation = (reports: readonly OntosSearchUnitReportInput[]) =>
    Option.isSome(admitted.after)
      ? reject('cursor')
      : respond(reports, NO_PAGE).pipe(
          Effect.map((response): OntosSearchAdmission => ({ compositionRevision, kind: 'answered', response })),
        );
  if (admitted.terms.length === 0 && Option.isNone(admitted.code)) {
    return yield* noPopulation([]);
  }
  const adoption = yield* dependencies.release(catalog);
  const visible = adoption.reports.flatMap((report): VisibleReport[] =>
    report.visibility === undefined ? [] : [{ report, visibility: report.visibility }],
  );
  if (adoption.indexed.length === 0 && visible.length === 0) {
    return yield* noPopulation([]);
  }
  const readable = yield* readableModules(
    dependencies.moduleStates,
    [...adoption.indexed.map(({ moduleId }) => moduleId), ...visible.map(({ report }) => report.moduleId)],
    scope.tenantId,
  );
  const active = adoption.indexed.filter(({ moduleId }) => readable.has(moduleId));
  const activeReports = visible.filter(({ report }) => readable.has(report.moduleId));
  if (active.length === 0 && activeReports.length === 0) {
    return yield* noPopulation([]);
  }
  const { authorized, reports } = yield* decideUnits(dependencies.access, active, activeReports, operation);
  if (authorized.length === 0) {
    return yield* noPopulation(reports);
  }
  const authorizedKeys = new Set(authorized.map(({ unit }) => coreSearchStaffUnitKey(unit)));
  const ownerChecked = active.flatMap(({ moduleId, ownerCheck, unit, unitKey }): OntosSearchOwnerCheckedUnit[] =>
    ownerCheck === undefined || !authorizedKeys.has(unitKey)
      ? []
      : [{ ...ownerCheck, moduleId, resourceType: unit.resourceType }],
  );
  return {
    authorization: { units: authorized },
    compositionRevision,
    kind: 'page',
    ownerChecked,
    reports,
    request: pageRequest(admitted, adoption.profileFingerprint, scope.tenantId),
    scope,
  };
});

/** Core's page of an admitted request, its refusals mapped to the module's, and checked for foreign units. */
type CorePageArguments = readonly [
  corpusService: OntosSearchCorpusService,
  admission: OntosSearchPageAdmission,
  request: CoreSearchStructuredPageRequestInput,
];

const queryCorePage = Effect.fn('OntosSearch.queryCorePage')(function* queryCorePage(
  ...[corpusService, admission, request]: CorePageArguments
): Effect.fn.Return<CoreSearchStaffPage, OntosSearchRequestRejected | ShellProviderUnavailableError> {
  const { authorization, scope } = admission;
  const corpus = yield* corpusService.forTenant(scope.tenantId);
  const invalid = () =>
    request.after === undefined ? Effect.fail(unavailable('projection-invalid')) : reject('cursor');
  const corePage = yield* corpus.queryPage(request, authorization, scope).pipe(
    Effect.catchTags({
      CoreSearchProjectionInvalid: invalid,
      CoreSearchProjectionUnavailable: () => Effect.fail(unavailable('projection-unavailable')),
      LexicalAnalyzerUnavailable: () => Effect.fail(unavailable('analyzer-unavailable')),
      LexicalInvalid: () => reject('terms'),
      LexicalTooComplex: () => reject('terms'),
      LexicalUnsupported: () => reject('terms'),
    }),
  );
  const authorizedKeys = new Set(authorization.units.map(({ unit }) => coreSearchStaffUnitKey(unit)));
  if (corePage.unavailableUnits.some((unit) => !authorizedKeys.has(coreSearchStaffUnitKey(unit)))) {
    return yield* unavailable('foreign-unit');
  }
  return corePage;
});

/**
 * The owners' batched staff visibility reads, asked as the searching caller after Core's page: one
 * question per owner read per page, naming only that page's candidates of the owner's owner-checked
 * units. The answer is the visibility keys (`coreSearchStaffVisibilityKey`) of the asked records the
 * caller may see; an owner that cannot answer makes the discovery unavailable, never a wider page.
 */
export interface OntosSearchOwnerVisibility {
  readonly visible: (request: {
    readonly appId: string;
    readonly compositionRevision: string;
    readonly path: string;
    readonly refs: readonly CoreSearchStaffVisibilityRefInput[];
    readonly scope: OperationalScope;
  }) => Effect.Effect<ReadonlySet<string>, ShellProviderUnavailableError>;
}

/** Core pages one discovery reads at most to fill its page with owner-admitted hits. */
const OWNER_CHECK_ROUNDS = 3;
/** Owner visibility questions of one Core page asked at once. */
const OWNER_CHECK_CONCURRENCY = 4;

type Results = OntosSearchResponseInput['results'];

const ownerCheckKey = (moduleId: string, resourceType: string): string => `${moduleId}\u0000${resourceType}`;

/**
 * The released hits the owners admit: every hit of an owner-checked unit is asked of its owner's
 * visibility read (one question per owner read), and only an admitted one is kept. Hits of units
 * Core decides alone pass unchanged, in Core's order.
 */
const ownerAdmitted = Effect.fn('OntosSearch.ownerAdmitted')(function* ownerAdmitted(
  owners: OntosSearchOwnerVisibility,
  admission: OntosSearchPageAdmission,
  results: Results,
): Effect.fn.Return<Results, ShellProviderUnavailableError> {
  const checks = new Map(
    admission.ownerChecked.map((unit) => [ownerCheckKey(unit.moduleId, unit.resourceType), unit] as const),
  );
  const asked = new Map<
    string,
    { readonly check: OntosSearchOwnerCheck; readonly refs: CoreSearchStaffVisibilityRefInput[] }
  >();
  for (const { ref } of results) {
    const check = checks.get(ownerCheckKey(ref.moduleId, ref.resourceType));
    if (check !== undefined) {
      const owner = coreSearchStableJson([check.appId, check.path]);
      const question = asked.get(owner) ?? { check, refs: [] };
      question.refs.push({ resourceId: ref.resourceId, resourceType: ref.resourceType });
      asked.set(owner, question);
    }
  }
  if (asked.size === 0) {
    return results;
  }
  const answers = yield* Effect.forEach(
    [...asked.values()],
    ({ check, refs }) =>
      owners.visible({
        appId: check.appId,
        compositionRevision: admission.compositionRevision,
        path: check.path,
        refs,
        scope: admission.scope,
      }),
    // One question per owner read of the page: a handful of owner modules at most.
    { concurrency: OWNER_CHECK_CONCURRENCY },
  );
  const visible = new Set(answers.flatMap((keys) => [...keys]));
  return results.filter(
    ({ ref }) =>
      !checks.has(ownerCheckKey(ref.moduleId, ref.resourceType)) ||
      visible.has(coreSearchStaffVisibilityKey({ resourceId: ref.resourceId, resourceType: ref.resourceType })),
  );
});

/** What the Core pages of one answer gathered: the owner-admitted hits, the last Core page and every unit not ready. */
interface Gathered {
  readonly last: CoreSearchStaffPage;
  readonly results: Results;
  readonly unavailableUnits: CoreSearchStaffPage['unavailableUnits'];
}

type GatherArguments = readonly [
  corpusService: OntosSearchCorpusService,
  owners: OntosSearchOwnerVisibility,
  admission: OntosSearchPageAdmission,
  request: CoreSearchStructuredPageRequestInput,
  wanted: number,
];

/**
 * The owner-admitted hits of an admitted request. Without an owner-checked unit this is exactly one
 * Core page. With one, Core's pages are candidate sets: the next Core page is read after the last
 * (its continuation) until `wanted` hits are admitted, Core has no further page or
 * `OWNER_CHECK_ROUNDS` pages were read; a short answer then keeps Core's continuation, so more hits
 * may follow on the next page, and no hidden candidate is counted or shown.
 */
const gatherPages = (
  ...[corpusService, owners, admission, request, wanted]: GatherArguments
): Effect.Effect<Gathered, OntosSearchRequestRejected | ShellProviderUnavailableError> => {
  const round = (
    roundRequest: CoreSearchStructuredPageRequestInput,
    index: number,
    before: Omit<Gathered, 'last'>,
  ): Effect.Effect<Gathered, OntosSearchRequestRejected | ShellProviderUnavailableError> =>
    queryCorePage(corpusService, admission, roundRequest).pipe(
      Effect.flatMap((corePage) =>
        releasedHits(corePage, admission.authorization.units, admission.scope.tenantId).pipe(
          Effect.flatMap((released) => ownerAdmitted(owners, admission, released)),
          Effect.map((admitted): Gathered => ({
            last: corePage,
            results: [...before.results, ...admitted],
            unavailableUnits: [...before.unavailableUnits, ...corePage.unavailableUnits],
          })),
        ),
      ),
      Effect.flatMap((gathered) =>
        admission.ownerChecked.length === 0 ||
        gathered.results.length >= wanted ||
        gathered.last.next === undefined ||
        index + 1 >= OWNER_CHECK_ROUNDS
          ? Effect.succeed(gathered)
          : round({ ...roundRequest, after: gathered.last.next }, index + 1, gathered),
      ),
    );
  return round(request, 0, { results: [], unavailableUnits: [] });
};

/**
 * The page of an admitted discovery, run after the admission's transaction ended, in the corpus's own
 * snapshot: the released hits, the continuation, every report and, when Core decides every candidate,
 * the exact total. A population with an owner-checked unit asks Core for no total and answers none.
 */
type PageArguments = readonly [
  corpusService: OntosSearchCorpusService,
  owners: OntosSearchOwnerVisibility,
  admission: OntosSearchPageAdmission,
];

export const pageOntosSearch = Effect.fn('OntosSearch.page')(function* page(
  ...[corpusService, owners, admission]: PageArguments
): Effect.fn.Return<OntosSearchResponse, OntosSearchRequestRejected | ShellProviderUnavailableError> {
  const { reports, request } = admission;
  const ownerChecked = admission.ownerChecked.length > 0;
  const gathered = yield* gatherPages(
    corpusService,
    owners,
    admission,
    ownerChecked ? { ...request, include: { ...request.include, total: false } } : request,
    ONTOS_SEARCH_PAGE_SIZE,
  );
  const { total } = gathered.last;
  if (!ownerChecked && total === undefined) {
    return yield* unavailable('total');
  }
  const next =
    gathered.last.next === undefined
      ? Option.none()
      : Option.some(
          yield* encodeContinuation(gathered.last.next).pipe(Effect.mapError((failure) => unavailable(failure._tag))),
        );
  const released: ReleasedPage = { next, results: gathered.results };
  return yield* respond(
    [...reports, ...notReadyReports(gathered.unavailableUnits)],
    ownerChecked || total === undefined ? released : { ...released, total },
  );
});

const decodeSuggestions = Schema.decodeUnknownEffect(OntosSearchSuggestionsResponseSchema, {
  onExcessProperty: 'error',
});

/** A typeahead answer of the given released hits. */
export const ontosSearchSuggestions = (
  results: OntosSearchResponseInput['results'],
): Effect.Effect<OntosSearchSuggestionsResponse, ShellProviderUnavailableError> =>
  decodeSuggestions({ suggestions: results }).pipe(Effect.mapError((failure) => unavailable(failure._tag)));

/**
 * The typeahead answer of an admitted request: the first suggestions of the same Core page over the
 * same authorized population (the caller's units, row predicates, companies and hidden text decide
 * it before matching, typo statistics and ordering), without the exact total, the continuation or
 * the coverage reports a discovery page carries. A typeahead request has no continuation.
 */
export const suggestOntosSearch = Effect.fn('OntosSearch.suggest')(function* suggest(
  ...[corpusService, owners, admission]: PageArguments
): Effect.fn.Return<OntosSearchSuggestionsResponse, OntosSearchRequestRejected | ShellProviderUnavailableError> {
  const { after: _after, ...first } = admission.request;
  const gathered = yield* gatherPages(
    corpusService,
    owners,
    admission,
    { ...first, include: { matchedMembers: 0, total: false }, pageSize: ONTOS_SEARCH_MAX_SUGGESTIONS },
    ONTOS_SEARCH_MAX_SUGGESTIONS,
  );
  return yield* ontosSearchSuggestions(gathered.results.slice(0, ONTOS_SEARCH_MAX_SUGGESTIONS));
});
