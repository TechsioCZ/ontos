import { decideModuleStateAccess, isConnectionReadAllowed } from '@app/core-runtime';
import type { LegalEntityScope, OperationalScope, TenantModuleStateServiceContract } from '@app/core-runtime';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { isPendingFieldGroup } from '@app/core-runtime/access/enforcement';
import type {
  AccessDecisionService,
  ListAccessDimension,
  ListManyInput,
  ReleasedSearchPathsService,
  ReleasedSearchUnit,
  UnitListAccess,
} from '@app/core-runtime/access/enforcement';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffAuthorizedUnit,
  CoreSearchStaffReferencePage,
  CoreSearchStaffUnitInput,
} from '@app/core-runtime/search/foundation/contracts';
import {
  coreSearchStaffRegistrationFingerprint,
  coreSearchStaffUnitKey,
} from '@app/core-runtime/search/foundation/contracts';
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
  splitCoreSearchHitTitle,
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
import {
  aliasContinuityProven,
  listReadContinuityProven,
  ontosSearchAdoption,
  releasedSearchGates,
  UNKNOWN_FIELD_PATHS,
  UNISOLATED_FIELD_GATES,
  UNKNOWN_LIST_READ,
  UNRECORDED_SEARCH_ALIASES,
} from './adoption.ts';
import type {
  OntosSearchAdoption,
  OntosSearchAdoptionReport,
  OntosSearchIndexedUnit,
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
 * An owner-checked unit's owner visibility function is a conjunct of Core's page statement: its records
 * are admitted in the page's own snapshot, so the total is exact and no owner is called. A unit the
 * caller may not list is not searched and not reported. A report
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
  readonly releasedFieldPaths: ReleasedSearchPathsService;
}

/** The governed operation one discovery runs in: its trusted scope and its trusted operation time. */
export interface OntosSearchOperation {
  /** The post-wait trusted time of the governed read; every access decision is taken at it. */
  readonly now: Date;
  readonly scope: OperationalScope;
}

/** An admitted request whose answer needs one Core page. Immutable data only. */
export interface OntosSearchPageAdmission {
  readonly authorization: CoreSearchStaffAuthorization;
  /** The installed composition the admission classified the units under. */
  readonly compositionRevision: string;
  readonly kind: 'page';
  /** The caller's coverage reports, decided in the admission. */
  readonly reports: readonly OntosSearchUnitReportInput[];
  readonly request: CoreSearchStructuredPageRequestInput;
  readonly scope: OperationalScope;
}

/** The admission's result: a complete short answer, or the one page it admits. */
export type OntosSearchAdmission = (
  | {
      readonly compositionRevision: string;
      readonly kind: 'answered';
      readonly response: OntosSearchResponse;
    }
  | OntosSearchPageAdmission
) & {
  /** The caller admission the request was admitted from, when the caller's access was decided for it. */
  readonly caller?: OntosSearchCallerAdmission;
};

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
  Schema.decodeTo(CoreSearchStructuredCursorSchema.pipe(Schema.toEncoded, Schema.fromJsonString)),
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
 * independent identifier alternative, found exactly or as the start of an identifier while it is
 * typed (`KVX20` finds `KVX2025-0001`). A query without words but with a code value is a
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
    onSome: (code) => ({ ...lexical, codes: { compatibility: 'strict', prefix: true, probes: [code] } }),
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
  const covered = carrier.fieldGates.map(({ group }, index) => {
    if (isPendingFieldGroup(group)) {
      return false;
    }
    const field = fields[index];
    return field !== undefined && coversAdmittedRows(field, predicate);
  });
  const denied = carrier.fieldGates.filter((_gate, index) => covered[index] !== true);
  const hiddenWeightClasses: readonly CoreSearchWeightClass[] = [...new Set(denied.flatMap(({ classes }) => classes))];
  const decided: CoreSearchStaffAuthorizedUnit = {
    hiddenTitle: denied.some(({ title }) => title),
    hiddenWeightClasses,
    legalEntityIds: tenantWide || legalEntityId === undefined ? [] : [legalEntityId],
    predicate,
    registrationFingerprint: indexed.registrationFingerprint,
    tenantWide,
    unit,
  };
  // An owner-checked unit's records are admitted by its owner's function inside Core's page statement.
  const authorized: UnitDecision = {
    kind: 'authorized',
    unit: indexed.ownerCheck === undefined ? decided : { ...decided, ownerFunction: indexed.ownerCheck.sqlFunction },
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

/** One active unit that asks the release history, with its list read and the question it asks. */
interface AskedRelease {
  readonly indexed: OntosSearchReleaseUnit;
  readonly listRead: NonNullable<OntosSearchReleaseUnit['registration']['listRead']>;
  readonly released: ReleasedSearchUnit;
}

/** One indexed unit under the released field history: searchable with its gates, or withheld and reported. */
interface GovernedUnit {
  readonly units: readonly OntosSearchReleaseUnit[];
  readonly withheld: readonly VisibleReport[];
}

/**
 * A unit whose released history cannot prove what governs its text. It is missing coverage, so a caller
 * whose list access shows its records is told why, never answered as if there were nothing.
 */
const withheldUnit = (indexed: OntosSearchReleaseUnit, reason: string): GovernedUnit => {
  const { carrier, moduleId, projectedDimensions, unit } = indexed;
  const visibility: OntosSearchVisibility = {
    accessDeclaration: carrier.accessDeclaration,
    legalEntityScope: carrier.legalEntityScope,
    projectedDimensions,
  };
  return {
    units: [],
    withheld: [
      {
        report: { moduleId, reason, resourceType: unit.resourceType, state: 'blocked', visibility },
        visibility,
      },
    ],
  };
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
  page: CoreSearchStaffReferencePage,
  authorized: readonly CoreSearchStaffAuthorizedUnit[],
  tenantId: string,
): Effect.Effect<OntosSearchResponseInput['results'], ShellProviderUnavailableError> => {
  const authorizedKeys = new Set(authorized.map(({ unit }) => `${unit.moduleId}\u0000${unit.resourceType}`));
  const results = page.references.map(({ ref, title }) => {
    const hitRef = {
      moduleId: ref.moduleId,
      resourceId: ref.resourceId,
      resourceType: ref.resourceType,
      tenantId: ref.tenantId,
    };
    if (title === '') {
      return { kind: 'resource' as const, ref: hitRef };
    }
    const { context, title: hitTitle } = splitCoreSearchHitTitle(title);
    return context === undefined
      ? { kind: 'resource' as const, ref: hitRef, title: hitTitle }
      : { context, kind: 'resource' as const, ref: hitRef, title: hitTitle };
  });
  const released = results.every(
    ({ ref }) => ref.tenantId === tenantId && authorizedKeys.has(`${ref.moduleId}\u0000${ref.resourceType}`),
  );
  return released ? Effect.succeed(results) : Effect.fail(unavailable('foreign-hit'));
};

const decodeResponse = Schema.decodeUnknownEffect(OntosSearchResponseSchema, { onExcessProperty: 'error' });

/** A page of released hits: the results, the continuation after the last hit and the exact total. */
interface ReleasedPage {
  readonly next: Option.Option<string>;
  readonly results: OntosSearchResponseInput['results'];
  readonly total: number;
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
  const answer = { ...counted, total: page.total };
  return page.next.pipe(
    Option.match({ onNone: () => answer, onSome: (next) => ({ ...answer, next }) }),
    decodeResponse,
    Effect.mapError((failure) => unavailable(failure._tag)),
  );
};

/** The authorized units Core reports as serving nothing yet: not ready, never an empty match. */
const notReadyReports = (
  unavailableUnits: CoreSearchStaffReferencePage['unavailableUnits'],
): readonly OntosSearchUnitReportInput[] =>
  [...new Map(unavailableUnits.map((unit) => [coreSearchStaffUnitKey(unit), unit])).values()].map((unit) => ({
    moduleId: unit.moduleId,
    reason: NOT_READY_REASON,
    resourceType: unit.resourceType,
    state: 'not-ready' as const,
  }));

/**
 * The query-independent half of a discovery admission: everything the caller's access decides (the
 * authorized units with their predicates, companies and hidden text, and the caller's reports), under
 * one composition revision and index profile. A request of the same caller is admitted from it by
 * `admitOntosSearchRequest` alone, so a process may keep it while nothing it was decided from changed.
 */
export interface OntosSearchCallerAdmission {
  readonly authorization: CoreSearchStaffAuthorization;
  readonly compositionRevision: string;
  readonly profileFingerprint: string;
  readonly reports: readonly OntosSearchUnitReportInput[];
}

const NO_CALLER = (compositionRevision: string): OntosSearchCallerAdmission => ({
  authorization: { units: [] },
  compositionRevision,
  profileFingerprint: '',
  reports: [],
});

type CallerArguments = readonly [
  dependencies: OntosSearchAdmissionDependencies,
  catalog: Pick<ShellInstalledCatalog, 'composition' | 'contracts'>,
  operation: OntosSearchOperation,
];

/** The caller admission: the module states and the one batched access decision of every unit (`decideUnits`). */
const admitCaller = Effect.fn('OntosSearch.admitCaller')(function* admitCaller(
  ...[dependencies, catalog, operation]: CallerArguments
): Effect.fn.Return<OntosSearchCallerAdmission, ShellProviderUnavailableError> {
  const compositionRevision = catalog.composition.revision;
  const adoption = yield* dependencies.release(catalog);
  // A connected application (MCP) searches as its acting principal, narrowed to the modules its grant names.
  const granted = (moduleId: string, { key }: { readonly key: string }) =>
    isConnectionReadAllowed(operation.scope, { owningModuleKey: moduleId, readKey: key });
  const grantedUnits = adoption.indexed.filter(({ carrier, moduleId }) => granted(moduleId, carrier.accessDeclaration));
  const visible = adoption.reports.flatMap((report): VisibleReport[] =>
    report.visibility === undefined || !granted(report.moduleId, report.visibility.accessDeclaration)
      ? []
      : [{ report, visibility: report.visibility }],
  );
  const none = { ...NO_CALLER(compositionRevision), profileFingerprint: adoption.profileFingerprint };
  if (grantedUnits.length === 0 && visible.length === 0) {
    return none;
  }
  const readable = yield* readableModules(
    dependencies.moduleStates,
    [...grantedUnits.map(({ moduleId }) => moduleId), ...visible.map(({ report }) => report.moduleId)],
    operation.scope.tenantId,
  );
  const active = grantedUnits.filter(({ moduleId }) => readable.has(moduleId));
  const activeReports = visible.filter(({ report }) => readable.has(report.moduleId));
  if (active.length === 0 && activeReports.length === 0) {
    return none;
  }
  // Publication can advance independently of the cached composition. Rebind the
  // field gates in this admission's transaction, keeping the owner's fingerprint: ONE
  // read of the release history answers every unit exactly as its own `governed` and
  // `otherReadGates` reads would, refusals included.
  const asks = active.flatMap((indexed): readonly AskedRelease[] => {
    const { listRead } = indexed.registration;
    return listRead === undefined
      ? []
      : [
          {
            indexed,
            listRead,
            released: {
              groups: listRead.accessFieldGroups,
              unit: {
                lineage: listRead.accessDeclaration.lineage,
                moduleId: indexed.unit.moduleId,
                parentKey: listRead.accessDeclaration.key,
                resourceType: indexed.unit.resourceType,
              },
            },
          },
        ];
  });
  const gatesOf = yield* dependencies.releasedFieldPaths.gatesOf(asks.map(({ released }) => released)).pipe(
    Effect.withSpan('OntosSearch.releasedPaths'),
    Effect.mapError((error) => unavailable(error._tag)),
  );
  const governed = yield* Effect.forEach(
    asks,
    ({ indexed, listRead, released }): Effect.Effect<GovernedUnit, ShellProviderUnavailableError> =>
      gatesOf(released).pipe(
        Effect.map(({ governed: groups, otherReads }): GovernedUnit => {
          if (!aliasContinuityProven(listRead, groups)) {
            return withheldUnit(indexed, UNRECORDED_SEARCH_ALIASES);
          }
          if (!listReadContinuityProven(listRead, groups, otherReads)) {
            return withheldUnit(indexed, UNKNOWN_LIST_READ);
          }
          const fieldGates = releasedSearchGates(indexed.registration, listRead, groups);
          return fieldGates === undefined
            ? withheldUnit(indexed, UNISOLATED_FIELD_GATES)
            : { units: [{ ...indexed, carrier: { ...indexed.carrier, fieldGates } }], withheld: [] };
        }),
        Effect.catch((error) =>
          error.unknownFieldMapping === true
            ? Effect.succeed(withheldUnit(indexed, UNKNOWN_FIELD_PATHS))
            : Effect.fail(unavailable(error._tag)),
        ),
      ),
    { concurrency: 1 },
  );
  const { authorized, reports } = yield* decideUnits(
    dependencies.access,
    governed.flatMap(({ units }) => units),
    [...activeReports, ...governed.flatMap(({ withheld }) => withheld)],
    operation,
  );
  return { ...none, authorization: { units: authorized }, reports };
});

/** A validated request of a caller whose admission is decided: a complete short answer, or its one page. */
const admitWithCaller = (
  admitted: AdmittedRequest,
  caller: OntosSearchCallerAdmission,
  scope: OperationalScope,
): Effect.Effect<OntosSearchAdmission, OntosSearchRequestRejected | ShellProviderUnavailableError> => {
  const { compositionRevision } = caller;
  const blank = admitted.terms.length === 0 && Option.isNone(admitted.code);
  if (blank || caller.authorization.units.length === 0) {
    const reports = blank ? [] : caller.reports;
    return Option.isSome(admitted.after)
      ? reject('cursor')
      : respond(reports, NO_PAGE).pipe(
          Effect.map((response): OntosSearchAdmission => ({ compositionRevision, kind: 'answered', response })),
        );
  }
  return Effect.succeed({
    authorization: caller.authorization,
    compositionRevision,
    kind: 'page',
    reports: caller.reports,
    request: pageRequest(admitted, caller.profileFingerprint, scope.tenantId),
    scope,
  });
};

/** One request of a caller admitted earlier (`OntosSearchCallerAdmission`): no module state or access decision is asked. */
export const admitOntosSearchRequest = Effect.fn('OntosSearch.admitRequestOfCaller')(function* admitRequestOfCaller(
  caller: OntosSearchCallerAdmission,
  scope: OperationalScope,
  request: OntosSearchRequest,
): Effect.fn.Return<OntosSearchAdmission, OntosSearchRequestRejected | ShellProviderUnavailableError> {
  return yield* admitWithCaller(yield* admitRequest(request), caller, scope);
});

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
  const admitted = yield* admitRequest(request);
  const catalog = yield* dependencies.catalog.pipe(Effect.mapError((failure) => unavailable(failure._tag)));
  if (admitted.terms.length === 0 && Option.isNone(admitted.code)) {
    return yield* admitWithCaller(admitted, NO_CALLER(catalog.composition.revision), operation.scope);
  }
  const caller = yield* admitCaller(dependencies, catalog, operation);
  const admission = yield* admitWithCaller(admitted, caller, operation.scope);
  return { ...admission, caller };
});

/** Core's page of an admitted request, its refusals mapped to the module's, and checked for foreign units. */
type CorePageArguments = readonly [
  corpusService: OntosSearchCorpusService,
  admission: OntosSearchPageAdmission,
  request: CoreSearchStructuredPageRequestInput,
];

const queryCorePage = Effect.fn('OntosSearch.queryCorePage')(function* queryCorePage(
  ...[corpusService, admission, request]: CorePageArguments
): Effect.fn.Return<CoreSearchStaffReferencePage, OntosSearchRequestRejected | ShellProviderUnavailableError> {
  const { authorization, scope } = admission;
  const corpus = yield* corpusService.forTenant(scope.tenantId);
  const invalid = () =>
    request.after === undefined ? Effect.fail(unavailable('projection-invalid')) : reject('cursor');
  const corePage = yield* corpus.queryReferencePage(request, authorization, scope).pipe(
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
 * The page of an admitted discovery, run after the admission's transaction ended, in the corpus's own
 * snapshot: the released hits, the continuation, every report and the exact total.
 */
type PageArguments = readonly [corpusService: OntosSearchCorpusService, admission: OntosSearchPageAdmission];

export const pageOntosSearch = Effect.fn('OntosSearch.page')(function* page(
  ...[corpusService, admission]: PageArguments
): Effect.fn.Return<OntosSearchResponse, OntosSearchRequestRejected | ShellProviderUnavailableError> {
  const { reports, request } = admission;
  const corePage = yield* queryCorePage(corpusService, admission, request);
  const results = yield* releasedHits(corePage, admission.authorization.units, admission.scope.tenantId);
  const { total } = corePage;
  if (total === undefined) {
    return yield* unavailable('total');
  }
  const next =
    corePage.next === undefined
      ? Option.none()
      : Option.some(
          yield* encodeContinuation(corePage.next).pipe(Effect.mapError((failure) => unavailable(failure._tag))),
        );
  return yield* respond([...reports, ...notReadyReports(corePage.unavailableUnits)], { next, results, total });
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
  ...[corpusService, admission]: PageArguments
): Effect.fn.Return<OntosSearchSuggestionsResponse, OntosSearchRequestRejected | ShellProviderUnavailableError> {
  const { after: _after, ...first } = admission.request;
  const corePage = yield* queryCorePage(corpusService, admission, {
    ...first,
    include: { matchedMembers: 0, total: false },
    pageSize: ONTOS_SEARCH_MAX_SUGGESTIONS,
  });
  const results = yield* releasedHits(corePage, admission.authorization.units, admission.scope.tenantId);
  return yield* ontosSearchSuggestions(results.slice(0, ONTOS_SEARCH_MAX_SUGGESTIONS));
});
