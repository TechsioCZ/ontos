import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import { ExplainAccessResponseSchema } from '../../apps/shell-super-app/shared/access-admin-api.ts';
import {
  CurrentSessionSchema,
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
  ShellAuthenticationRequiredProblemSchema,
  ShellCompositionSchema,
  ShellSelectionRequiredProblemSchema,
  ShellTargetForbiddenProblemSchema,
  SignInResponseSchema,
  SignOutResponseSchema,
  ShellAuthenticationApi,
  shellAuthenticationApiContract,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import type {
  OntosSearchResponse,
  OntosSearchResult,
  OntosSearchSuggestionsResponse,
  SafeTenantIdentity,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import { PROOF_ACCOUNT_KEYS } from './config.mts';
import type { DevProofConfig, ProofAccount, ProofAccountKey } from './config.mts';
import {
  consistentFirstPage,
  decodeAnswer,
  httpStatusField,
  openShellBrowser,
  problemOf,
  shellGet,
  shellPost,
  statusField,
} from './http.mts';
import type { Exchange, ShellBrowser } from './http.mts';
import { seedRetiringMarket, seedSuspendingMarket } from './market.mts';
import { check, needOnDev, record } from './report.mts';
import type { ProofFields, ProofPhase, ProofRecorder } from './report.mts';
import { LIST_ACCESS, ownerStep, seedRun } from './seed.mts';
import type { ListAccess, ProofRecord, SeededProduct, SeedResult } from './seed.mts';

/*
 * OntOS Search on DEV, exactly as the Shell's own browser asks it: each service account signs in through the Shell
 * (`/auth/sign-in`, session cookie, `/auth/session`, `/shell/composition`) and searches through the Shell's
 * discovery (`POST /shell/search`) and typeahead (`POST /shell/search-suggestions`) reads.
 * Whether a record must be visible is not assumed: the
 * Shell's own access explanation (`POST /shell/access/explain`, asked by demo-owner about each person) answers whether
 * the person holds the owner's LIST capability. A person without it, demo-norole and the other tenant's account must
 * get no hit or suggestion of that record. Then one record is renamed and one archived through their owners, and the
 * very next search must already show it: there is no polling here.
 */

const SIGN_IN = 'sign-in';
const ACCESS = 'access';
const SEARCH = 'staff-search';

/** One account signed in through the Shell, as its browser would be. */
export interface StaffBrowser {
  readonly account: ProofAccount;
  readonly browser: ShellBrowser;
  /** The composition revision the Shell serves this session; none while its access is blocked. */
  readonly compositionRevision: Option.Option<string>;
  readonly legalEntityId: Option.Option<string>;
}

const matchesAccount = (identity: SafeTenantIdentity, account: ProofAccount) =>
  identity.tenantId === account.tenantId &&
  identity.principalId === account.principalId &&
  identity.email === account.email &&
  identity.impersonating !== true;

export const signInAccount = (shellOrigin: string, account: ProofAccount, ownerCompany?: string) =>
  Effect.gen(function* signInOne() {
    const step = `${account.email} signs in`;
    const browser = yield* openShellBrowser(shellOrigin);
    // The jar may already contain a session even when reading the sign-in body fails.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* signOut() {
        const result = yield* shellPost(browser, '/auth/sign-out', {}).pipe(Effect.timeoutOption('10 seconds'));
        if (
          Option.isNone(result) ||
          result.value.status !== 200 ||
          Option.isNone(decodeAnswer(SignOutResponseSchema, result.value))
        ) {
          yield* record(
            check('cleanup', `${account.email} signs out`, 'FAIL', { expected: 'confirmed session sign-out' }),
          );
        }
      }),
    );
    const signedIn = yield* shellPost(browser, '/auth/sign-in', {
      email: account.email,
      password: Redacted.value(account.password),
    });
    const signIn = decodeAnswer(SignInResponseSchema, signedIn);
    if (signedIn.status !== 200 || Option.isNone(signIn) || !matchesAccount(signIn.value.identity, account)) {
      yield* record(
        check(SIGN_IN, step, 'FAIL', {
          expected: 'HTTP 200 with the configured tenant and principal',
          fields: { problem: 'Sign-in failed' },
          ...statusField(signedIn),
        }),
      );
      return Option.none<StaffBrowser>();
    }
    if (ownerCompany !== undefined) {
      const selected = yield* shellPost(browser, '/auth/legal-entity/switch', { legalEntityId: ownerCompany });
      if (selected.status !== 200) {
        yield* record(
          check(SIGN_IN, step, 'FAIL', { expected: 'the configured owner company', ...statusField(selected) }),
        );
        return Option.none<StaffBrowser>();
      }
    }
    const sessionAnswer = yield* shellGet(browser, '/auth/session');
    const session = decodeAnswer(CurrentSessionSchema, sessionAnswer);
    const compositionAnswer = yield* shellGet(browser, '/shell/composition');
    const composition = decodeAnswer(ShellCompositionSchema, compositionAnswer);
    const state = Option.match(session, { onNone: () => 'undecodable', onSome: ({ state: current }) => current });
    const tenantId = Option.match(session, {
      onNone: () => null,
      onSome: (current) => ('identity' in current ? current.identity.tenantId : null),
    });
    const legalEntityId = session.pipe(
      Option.flatMap((current) =>
        current.state === 'authenticated' ? Option.some(current.identity.legalEntityId) : Option.none(),
      ),
    );
    const compositionRevision = composition.pipe(
      Option.flatMap((current) =>
        current.state === 'available' ? Option.some(current.compositionRevision) : Option.none(),
      ),
    );
    const compositionState = Option.match(composition, {
      onNone: () => `HTTP ${String(compositionAnswer.status)}`,
      onSome: (current) => current.state,
    });
    const passes =
      (ownerCompany === undefined || Option.contains(legalEntityId, ownerCompany)) &&
      state === account.expectedState &&
      Option.isSome(session) &&
      'identity' in session.value &&
      matchesAccount(session.value.identity, account) &&
      (account.expectedState === 'access_blocked' || Option.isSome(compositionRevision));
    yield* record(
      check(SIGN_IN, step, passes ? 'PASS' : 'FAIL', {
        expected: `${account.expectedState} in tenant ${account.tenantId} as the configured principal`,
        fields: {
          composition: compositionState,
          legalEntityId: Option.getOrNull(legalEntityId),
          principalMatches: Option.exists(
            session,
            (current) => 'identity' in current && current.identity.principalId === account.principalId,
          ),
          state,
          tenantId,
        },
        httpStatus: signedIn.status,
      }),
    );
    return passes
      ? Option.some<StaffBrowser>({ account, browser, compositionRevision, legalEntityId })
      : Option.none<StaffBrowser>();
  });

/** Every proof account signed in; an account whose sign-in failed is absent and its FAIL recorded. */
export const signInAll = (config: DevProofConfig) =>
  Effect.gen(function* signInEvery() {
    const signedIn: Partial<Record<ProofAccountKey, StaffBrowser>> = {};
    for (const key of PROOF_ACCOUNT_KEYS) {
      const browser = yield* signInAccount(
        config.shellOrigin,
        config.accounts[key],
        key === 'owner' ? config.demoTenant.legalEntityId : undefined,
      );
      if (Option.isSome(browser)) {
        signedIn[key] = browser.value;
      }
    }
    return signedIn;
  });

/** Shell only explains live members; the no-role account is checked by its blocked session and search responses. */
const DEMO_ACCOUNTS = ['owner', 'sales', 'finance', 'warehouse'] as const;
type DemoAccountKey = (typeof DEMO_ACCOUNTS)[number];

/** Account → access question → whether the Shell says the person may run it. */
export type AccessOracle = ReadonlyMap<DemoAccountKey, ReadonlyMap<string, boolean>>;

/** One record staff search is judged on. */
interface RecordKey {
  readonly resourceId: string;
  readonly resourceType: string;
}

interface SearchedRecord extends RecordKey {
  readonly moduleId: string;
}

const seedModules = {
  category: 'commerce.catalog',
  party: 'party.registry',
  product: 'commerce.catalog',
  project: 'projects.core',
} satisfies Record<ProofRecord['kind'], string>;

/** One access question: the capability alone, or, when it selects records, the capability on one record. */
interface AccessQuestion {
  readonly access: ListAccess;
  readonly key: string;
  readonly resourceId?: string;
}

const questionOf = (access: ListAccess, resourceId: string): AccessQuestion =>
  access.recordModuleKey === undefined
    ? { access, key: access.capabilityKey }
    : { access, key: `${access.capabilityKey} on ${resourceId}`, resourceId };

const explainOne = (
  owner: StaffBrowser,
  account: ProofAccount,
  { access, resourceId }: AccessQuestion,
  legalEntityId: string,
  self: boolean,
) => {
  const capability = {
    capabilityKey: access.capabilityKey,
    mode: 'run',
    scope: access.scope === 'tenant' ? { kind: 'tenant' } : { kind: 'company', legalEntityId },
  };
  const question =
    access.recordModuleKey === undefined || resourceId === undefined
      ? capability
      : { ...capability, target: { moduleKey: access.recordModuleKey, recordKey: resourceId } };
  // Absent, the subject is the asker; naming another person needs demo-owner's read-subject capability.
  return shellPost(
    owner.browser,
    '/shell/access/explain',
    self ? question : { ...question, subjectPrincipalId: account.principalId },
  );
};

/**
 * Asks the Shell, as demo-owner, whether each Demo account holds each LIST capability: a capability that selects
 * records on each searched record of its type. A question whose answer is not a decodable 200 stays unknown, and
 * every check that needs it is BLOCKED rather than guessed.
 */
export const explainListAccess = (
  config: DevProofConfig,
  owner: StaffBrowser,
  records: readonly RecordKey[],
): Effect.Effect<AccessOracle, never, HttpClient.HttpClient | ProofRecorder> =>
  Effect.gen(function* explain() {
    const oracle = new Map<DemoAccountKey, Map<string, boolean>>();
    const unselected = [...LIST_ACCESS.values()]
      .filter((access) => access.recordModuleKey === undefined)
      .map((access) => questionOf(access, ''));
    const perRecord = records.flatMap(({ resourceId, resourceType }) => {
      const access = LIST_ACCESS.get(resourceType);
      return access?.recordModuleKey === undefined ? [] : [questionOf(access, resourceId)];
    });
    const questions = [...new Map([...unselected, ...perRecord].map((question) => [question.key, question])).values()];
    for (const key of DEMO_ACCOUNTS) {
      const account = config.accounts[key];
      const answers = new Map<string, boolean>();
      const fields: Record<string, string> = {};
      let worstStatus: number | null = 200;
      for (const question of questions) {
        const answer = yield* explainOne(owner, account, question, config.demoTenant.legalEntityId, key === 'owner');
        const decoded = decodeAnswer(ExplainAccessResponseSchema, answer);
        if (Option.isSome(decoded)) {
          answers.set(question.key, decoded.value.outcome === 'ALLOWED');
          fields[question.key] = decoded.value.outcome;
        } else {
          worstStatus = answer.status;
          fields[question.key] = `unknown (${problemOf(answer)})`;
        }
      }
      oracle.set(key, answers);
      const complete = answers.size === questions.length;
      yield* record(
        check(ACCESS, `LIST access of ${account.email}`, complete ? 'PASS' : 'FAIL', {
          expected: 'an explanation of every LIST capability',
          fields,
          ...httpStatusField(worstStatus),
        }),
      );
    }
    return oracle;
  });

const StaffSearchModeSchema = Schema.Literals(['full', 'suggestions']);
export type StaffSearchMode = typeof StaffSearchModeSchema.Type;

export const staffQuestion = (mode: StaffSearchMode, compositionRevision: string, query: string) =>
  mode === 'suggestions'
    ? ({ body: { compositionRevision, purpose: 'suggestions', query }, path: '/shell/search-suggestions' } as const)
    : ({ body: { compositionRevision, query }, path: '/shell/search' } as const);

/** A session without a composition uses the owner's revision. */
export const staffSearchRequest = (
  staff: StaffBrowser,
  ownerRevision: string,
  query: string,
  mode: StaffSearchMode,
  invalidLanguage = false,
) => {
  const base = { compositionRevision: Option.getOrElse(staff.compositionRevision, () => ownerRevision), query };
  const request = invalidLanguage ? { ...base, languageTag: '!' } : base;
  return mode === 'suggestions'
    ? shellPost(staff.browser, '/shell/search-suggestions', { ...request, purpose: mode })
    : shellPost(staff.browser, '/shell/search', request);
};

const strict = { onExcessProperty: 'error' } as const;
const decodeFull = Schema.decodeUnknownOption(Schema.fromJsonString(OntosSearchResponseSchema), strict);
const fullAnswer = (body: string) =>
  decodeFull(body).pipe(Option.filter((page) => consistentFirstPage(page.results.length, page.total, page.next)));
const suggestionsAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(OntosSearchSuggestionsResponseSchema),
  strict,
);
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      ShellAuthenticationRequiredProblemSchema,
      ShellTargetForbiddenProblemSchema,
      ShellSelectionRequiredProblemSchema,
    ]),
  ),
  strict,
);
export const decodeStaffAnswer = (
  mode: StaffSearchMode,
  answer: Exchange,
): Option.Option<OntosSearchResponse | OntosSearchSuggestionsResponse> => {
  if (answer.status !== 200) {
    return Option.none();
  }
  return mode === 'suggestions' ? suggestionsAnswer(answer.body) : fullAnswer(answer.body);
};

const noReportedHits = (page: OntosSearchResponse) =>
  (page.total ?? 0) === 0 && page.results.length === 0 && page.next === undefined;

const VISIBLE = 'visible';
const NOT_VISIBLE = 'not-visible';
const ABSENT = 'absent';
const ExpectationSchema = Schema.Literals([NOT_VISIBLE, VISIBLE, ABSENT]);
type Expectation = typeof ExpectationSchema.Type;

interface SearchJudgement {
  readonly fields: ProofFields;
  readonly passes: boolean;
}

/** A refusal reveals nothing only as one of the Shell's own refusal problems, at its status, naming no record. */
const denied = (answer: Exchange, target: RecordKey): SearchJudgement => {
  const refusal = decodeRefusal(answer.body);
  return {
    fields: { problem: Option.isSome(refusal) ? refusal.value._tag : 'invalid refusal' },
    passes:
      Option.isSome(refusal) &&
      refusal.value.status === answer.status &&
      (answer.status !== 409 || refusal.value.type === 'https://ontos.dev/problems/legal-entity-selection-required') &&
      !answer.body.includes(target.resourceId),
  };
};

/** Decode an answer in the given mode; only a claimed visible hit needs `fullAnswer`'s consistent count. */
const decodeJudgedAnswer = (
  mode: StaffSearchMode,
  expectation: Expectation,
  body: string,
): Option.Option<OntosSearchResponse | OntosSearchSuggestionsResponse> => {
  if (mode === 'suggestions') {
    return suggestionsAnswer(body);
  }
  return expectation === VISIBLE ? fullAnswer(body) : decodeFull(body);
};

/** The first row naming the target; a visible expectation also requires the target's module to be the row's. */
const findTargetHit = (rows: readonly OntosSearchResult[], target: SearchedRecord, expectation: Expectation) =>
  rows.find(
    ({ ref }) =>
      (expectation !== VISIBLE || ref.moduleId === target.moduleId) &&
      ref.resourceId === target.resourceId &&
      ref.resourceType === target.resourceType,
  );

/** Whether an absent expectation's page reports that the target's module searched it (or did not search). */
const targetSearched = (page: OntosSearchResponse | OntosSearchSuggestionsResponse, target: SearchedRecord) =>
  'reports' in page &&
  page.reports.some(
    (report) =>
      report.moduleId === target.moduleId &&
      (report.resourceType === undefined || report.resourceType === target.resourceType),
  );

/** The judgement of a typeahead answer: hit or no hit, and no row at all when `exactCount` denies the word. */
const suggestionsJudgement = (
  rows: readonly OntosSearchResult[],
  hit: OntosSearchResult | undefined,
  expectation: Expectation,
  exactCount: boolean,
): SearchJudgement => ({
  fields: { hit: hit !== undefined, suggestions: rows.length, title: hit?.title ?? null },
  passes: expectation === VISIBLE ? hit !== undefined : hit === undefined && (!exactCount || rows.length === 0),
});

/**
 * A visible record is a hit of the answer, on a page whose count agrees with its rows. A not-visible one is no hit
 * and, when `exactCount`, no count either (the word is the run's own, so any count at all would be this record); a
 * Shell refusal also reveals nothing. An absent one is the owner's answered search after a change: a refusal or an
 * answer whose owner module did not search proves nothing.
 */
export const judgeStaffAnswer = (
  mode: StaffSearchMode,
  answer: Exchange,
  target: SearchedRecord,
  expectation: Expectation,
  exactCount: boolean,
  tenantId: string,
): SearchJudgement => {
  if (answer.status !== 200) {
    return expectation === NOT_VISIBLE
      ? denied(answer, target)
      : { fields: { problem: problemOf(answer) }, passes: false };
  }
  // Only a claimed hit needs a consistent count; a denied account's count is judged by `exactCount` alone.
  const decoded = decodeJudgedAnswer(mode, expectation, answer.body);
  if (Option.isNone(decoded)) {
    return { fields: { problem: problemOf(answer) }, passes: false };
  }
  const page = decoded.value;
  const rows = 'suggestions' in page ? page.suggestions : page.results;
  if (rows.some(({ ref }) => ref.tenantId !== tenantId)) {
    return { fields: { foreignReference: true }, passes: false };
  }
  if (expectation === ABSENT && targetSearched(page, target)) {
    return { fields: { problem: 'target not searched' }, passes: false };
  }
  const hit = findTargetHit(rows, target, expectation);
  if ('suggestions' in page) {
    return suggestionsJudgement(rows, hit, expectation, exactCount);
  }
  const fields = {
    hit: hit !== undefined,
    partial: page.partial,
    reports: page.reports.map((report) => `${report.moduleId}:${report.state}`).join(',') || 'none',
    results: page.results.length,
    title: hit?.title ?? null,
    total: page.total ?? null,
  };
  return {
    fields,
    passes: expectation === VISIBLE ? hit !== undefined : hit === undefined && (!exactCount || noReportedHits(page)),
  };
};

const searchCheck = (
  staff: StaffBrowser,
  ownerRevision: string,
  mode: StaffSearchMode,
  step: string,
  query: string,
  target: SearchedRecord,
  expectation: Expectation,
  exactCount: boolean,
) =>
  Effect.gen(function* searchOnce() {
    const answer = yield* staffSearchRequest(staff, ownerRevision, query, mode);
    const { fields, passes } = judgeStaffAnswer(mode, answer, target, expectation, exactCount, staff.account.tenantId);
    yield* record(
      check(SEARCH, step, passes ? 'PASS' : 'FAIL', {
        expected:
          expectation === VISIBLE ? `${target.resourceId} among the hits` : 'no hit or suggestion of that record',
        fields: { ...fields, mode, query },
        ...statusField(answer),
      }),
    );
    return passes;
  });

/** The prefix a person has typed when the suggestions should already name the record: the word less its last letter. */
export const typedPrefix = (word: string) => word.slice(0, -1);

const MARKET_MODULE = 'commerce.market-catalog';
const MARKET_RESOURCE_TYPE = 'commerce.market-catalog.market';
const PARTY_RESOURCE_TYPE = 'party.registry.party';

/**
 * The owner's demo decision for Parties, which belong to no company: sales and finance find every Party of the
 * tenant (their tenant Party search role), warehouse does not. This is required, not read from the Shell's
 * explanation: a role drift on DEV fails the search checks instead of silently changing what is expected.
 */
const REQUIRED_PARTY_VISIBILITY = {
  finance: VISIBLE,
  owner: VISIBLE,
  sales: VISIBLE,
  warehouse: NOT_VISIBLE,
} as const satisfies Readonly<Record<DemoAccountKey, Expectation>>;

/**
 * What a person must see of a record of this resource type: the required Party visibility, else from the oracle, or
 * by tenant for the other tenant and the no-role account.
 */
const expectationOf = (
  oracle: AccessOracle,
  key: ProofAccountKey,
  { resourceId, resourceType }: RecordKey,
): Option.Option<Expectation> => {
  if (key === 'otherTenant' || key === 'norole') {
    return Option.some(NOT_VISIBLE);
  }
  if (resourceType === PARTY_RESOURCE_TYPE) {
    return Option.some(REQUIRED_PARTY_VISIBILITY[key]);
  }
  const access = LIST_ACCESS.get(resourceType);
  const allowed = access === undefined ? undefined : oracle.get(key)?.get(questionOf(access, resourceId).key);
  return allowed === undefined ? Option.none() : Option.some(allowed ? VISIBLE : NOT_VISIBLE);
};

/**
 * Who must find one record: the Demo accounts the Shell's access explanation says may list it, asked on the record
 * itself where its read selects records. demo-norole and the other tenant never do.
 */
export const explainedReaders = (config: DevProofConfig, owner: StaffBrowser, searched: RecordKey) =>
  explainListAccess(config, owner, [searched]).pipe(
    Effect.map(
      (oracle): ReadonlySet<ProofAccountKey> =>
        new Set(
          DEMO_ACCOUNTS.filter((key) =>
            Option.exists(expectationOf(oracle, key, searched), (expectation) => expectation === VISIBLE),
          ),
        ),
    ),
  );

/** The Shell's explanation of Party search on the run's Party agrees with the required visibility of each person. */
const partyRoleChecks = (config: DevProofConfig, oracle: AccessOracle, records: readonly ProofRecord[]) =>
  Effect.gen(function* partyRoles() {
    const party = records.find(({ resourceType }) => resourceType === PARTY_RESOURCE_TYPE);
    const access = LIST_ACCESS.get(PARTY_RESOURCE_TYPE);
    if (party === undefined || access === undefined) {
      return;
    }
    const question = questionOf(access, party.resourceId).key;
    for (const key of DEMO_ACCOUNTS) {
      const allowed = oracle.get(key)?.get(question);
      const required = REQUIRED_PARTY_VISIBILITY[key] === VISIBLE;
      const expected = required ? 'tenant-wide Party search allowed' : 'Party search denied';
      const step = `Party search role of ${config.accounts[key].email}`;
      if (allowed === undefined) {
        yield* record(check(ACCESS, step, 'BLOCKED', { expected, fields: { explained: 'unknown', question } }));
        continue;
      }
      yield* record(
        check(ACCESS, step, allowed === required ? 'PASS' : 'FAIL', {
          expected,
          fields: { explained: allowed ? 'ALLOWED' : 'DENIED', question },
        }),
      );
    }
  });

interface VisibilityInput extends SearchedRecord {
  readonly label: string;
  readonly oracle: AccessOracle;
  readonly ownerRevision: string;
  /** The query a person types for the full search; its prefix is the suggestions query. */
  readonly query: string;
  /** The other tenant can have unrelated matches for ordinary words, but never for this run's own markers. */
  readonly seeded: boolean;
  readonly signedIn: Partial<Record<ProofAccountKey, StaffBrowser>>;
}

/** Check all accounts. Only two positive owner hits establish a baseline for a subsequent change. */
export const visibilityChecks = (input: VisibilityInput) =>
  Effect.gen(function* visibility() {
    let ownerFound = false;
    for (const key of PROOF_ACCOUNT_KEYS) {
      const staff = input.signedIn[key];
      const expectation = expectationOf(input.oracle, key, input);
      const who = staff?.account.email ?? key;
      if (staff === undefined || Option.isNone(expectation)) {
        yield* record(
          check(SEARCH, `${who}: ${input.label}`, 'BLOCKED', {
            expected: staff === undefined ? 'a signed-in session' : 'an explained LIST access',
            fields: { resourceType: input.resourceType },
          }),
        );
        continue;
      }
      const exactCount = key === 'norole' || (key === 'otherTenant' && input.seeded);
      const verb = expectation.value === VISIBLE ? 'finds' : 'does not find';
      const full = yield* searchCheck(
        staff,
        input.ownerRevision,
        'full',
        `${who} ${verb} ${input.label} (full search)`,
        input.query,
        input,
        expectation.value,
        exactCount,
      );
      const suggestions = yield* searchCheck(
        staff,
        input.ownerRevision,
        'suggestions',
        `${who} ${verb} ${input.label} (suggestions)`,
        typedPrefix(input.query),
        input,
        expectation.value,
        exactCount,
      );
      if (key === 'owner') {
        ownerFound = expectation.value === VISIBLE && full && suggestions;
      }
    }
    return ownerFound;
  });

/** One record already in the OntOS Demo tenant: demo-owner's first hit of the query. */
interface ExistingRecord extends SearchedRecord {
  readonly query: string;
}

const listOwners = new Map([
  ['commerce.catalog.product', seedModules.product],
  ['commerce.catalog.product-category', seedModules.category],
  ['projects.project', seedModules.project],
  ['integration.symmy.import-job', 'integration.symmy'],
]);

export const existingHit = (answer: Exchange, tenantId: string) => {
  const decoded = answer.status === 200 ? fullAnswer(answer.body) : Option.none();
  if (Option.isNone(decoded)) {
    return { problem: problemOf(answer) };
  }
  const [first] = decoded.value.results;
  if (first === undefined) {
    return { problem: 'no matching record' };
  }
  const { moduleId, resourceType, tenantId: actualTenant } = first.ref;
  const access = LIST_ACCESS.get(resourceType);
  const owner = access?.recordModuleKey ?? listOwners.get(resourceType);
  if (access === undefined || owner === undefined || owner !== moduleId || actualTenant !== tenantId) {
    return { problem: 'unexpected record type, module or tenant' };
  }
  return { hit: first };
};

/**
 * Records that already exist in the OntOS Demo tenant: demo-owner's first hit of each query is the record, and every
 * other account is later judged on that record. A query without a hit is a FAIL: DEV lacks the record.
 */
const findExisting = (queries: readonly string[], owner: StaffBrowser, ownerRevision: string) =>
  Effect.gen(function* existing() {
    const found: ExistingRecord[] = [];
    for (const query of queries) {
      const answer = yield* staffSearchRequest(owner, ownerRevision, query, 'full');
      const { hit, problem } = existingHit(answer, owner.account.tenantId);
      yield* record(
        check(SEARCH, `existing record for "${query}"`, hit === undefined ? 'FAIL' : 'PASS', {
          expected: 'a record of the OntOS Demo tenant that demo-owner finds',
          fields:
            problem === undefined
              ? { ref: `${hit.ref.resourceType}/${hit.ref.resourceId}`, title: hit.title ?? null }
              : { problem },
          ...statusField(answer),
        }),
      );
      if (hit !== undefined) {
        found.push({ query, ...hit.ref });
      }
    }
    if (queries.length === 0) {
      yield* record(
        check(SEARCH, 'existing OntOS Demo records', 'MISSING', {
          expected: 'at least one --existing-query that finds a Party, Product, Category or Project of OntOS Demo',
        }),
      );
      yield* needOnDev(
        'Searchable records of their own in the OntOS Demo tenant (Party Registry, Catalog, Projects) and the words that ' +
          'find them, passed as --existing-query; the Demo tenant today runs only the demo modules.',
      );
    }
    return found;
  });

export interface StaffProofInput {
  readonly config: DevProofConfig;
  readonly enter: (stage: ProofPhase) => void;
  readonly existingQueries: readonly string[];
  readonly runId: string;
  readonly signedIn: Partial<Record<ProofAccountKey, StaffBrowser>>;
  readonly token: string;
}

export interface StaffProofResult {
  /** demo-owner's governed-Action session, for the storefront phase's owner Actions. */
  readonly actor: StaffSession;
  readonly owner: StaffBrowser;
  readonly ownerRevision: string;
  readonly product: Option.Option<SeededProduct>;
  readonly renameCategory: SeedResult['renameCategory'];
  /** The run Product's base name remains indexed after the storefront's localized rename. */
  readonly timedRecord: Option.Option<ProofRecord & SearchedRecord>;
}

export const MODULE_ACTIVATION_NEED =
  'The search contributors and their dependencies active in the OntOS Demo tenant: party.registry, commerce.catalog, ' +
  'projects.core, commerce.search (and for the storefront commerce.storefront-registry, commerce.market-catalog, ' +
  'commerce.assortment, commerce.customer-context, commerce.storefront-api), with demo-owner holding their governed ' +
  'Actions, the Obchod / Sklad / Finance roles granted the LIST reads each person should search, and demo-sales and ' +
  'demo-finance holding tenant-wide party.registry.party.search and party.registry.party-search-identity.read.';

/** Share the authenticated browser's cookie jar: the sign-in scope owns the session. */
export const ownerSession = ({ account, browser }: StaffBrowser, compositionRevision: string) =>
  HttpApiClient.makeWith(ShellAuthenticationApi, {
    baseUrl: `${browser.origin}${shellAuthenticationApiContract.apiPrefix}`,
    httpClient: browser.client,
  }).pipe(
    Effect.map((client): StaffSession => ({
      client,
      compositionRevision,
      email: account.email,
      principalId: account.principalId,
      shellOrigin: browser.origin,
      tenantId: account.tenantId,
    })),
  );

export const runStaffProof = (input: StaffProofInput) =>
  Effect.gen(function* staffProof() {
    const { owner } = input.signedIn;
    const ownerRevision = owner?.compositionRevision;
    if (owner === undefined || ownerRevision === undefined || Option.isNone(ownerRevision)) {
      yield* record(check(SEARCH, 'OntOS staff search', 'BLOCKED', { expected: 'demo-owner signed in' }));
      return Option.none<StaffProofResult>();
    }
    const { value: revision } = ownerRevision;
    const actor = yield* ownerSession(owner, revision);
    input.enter('seed');
    const seeded = yield* seedRun({
      grantGuestCategoryFacet: Option.isSome(input.config.storefrontClient),
      runId: input.runId,
      session: actor,
      token: input.token,
    });
    const records = seeded.records.map((seed) => ({ ...seed, moduleId: seedModules[seed.kind] }));
    if (records.length < 4) {
      yield* needOnDev(MODULE_ACTIVATION_NEED);
    }
    input.enter(SEARCH);
    const existing = yield* findExisting(input.existingQueries, owner, revision);
    input.enter(ACCESS);
    const oracle = yield* explainListAccess(input.config, owner, [...existing, ...records]);
    yield* partyRoleChecks(input.config, oracle, records);
    input.enter(SEARCH);
    for (const existingRecord of existing) {
      yield* visibilityChecks({
        label: `existing ${existingRecord.resourceType} "${existingRecord.query}"`,
        moduleId: existingRecord.moduleId,
        oracle,
        ownerRevision: revision,
        query: existingRecord.query,
        resourceId: existingRecord.resourceId,
        resourceType: existingRecord.resourceType,
        seeded: false,
        signedIn: input.signedIn,
      });
    }
    const witnessed = new Set<(typeof records)[number]>();
    for (const proofRecord of records) {
      const ownerFound = yield* visibilityChecks({
        label: `run ${proofRecord.kind} "${proofRecord.marker}"`,
        moduleId: proofRecord.moduleId,
        oracle,
        ownerRevision: revision,
        query: proofRecord.marker,
        resourceId: proofRecord.resourceId,
        resourceType: proofRecord.resourceType,
        seeded: true,
        signedIn: input.signedIn,
      });
      if (ownerFound) {
        witnessed.add(proofRecord);
      }
    }

    // Rename in the same commit: the Party's new word finds it at once, its old word no longer does.
    const party = records.find(({ kind }) => kind === 'party');
    if (party === undefined || !witnessed.has(party) || Option.isNone(seeded.renameParty)) {
      yield* record(
        check(SEARCH, 'rename reaches staff search', 'BLOCKED', {
          expected: 'the owner finds the run Party in both reads before rename',
        }),
      );
    } else {
      const renamed = recordMarker(input.token, 0, true);
      const done = yield* ownerStep(
        SEARCH,
        `rename party "${party.marker}" → "${renamed}"`,
        seeded.renameParty.value(renamed),
        () => ({
          resourceId: party.resourceId,
        }),
      );
      if (Option.isSome(done)) {
        yield* searchCheck(
          owner,
          revision,
          'full',
          `renamed party found by "${renamed}" (full search)`,
          renamed,
          party,
          VISIBLE,
          false,
        );
        yield* searchCheck(
          owner,
          revision,
          'suggestions',
          `renamed party found by "${typedPrefix(renamed)}" (suggestions)`,
          typedPrefix(renamed),
          party,
          VISIBLE,
          false,
        );
        yield* searchCheck(
          owner,
          revision,
          'full',
          `old title "${party.marker}" no longer finds the party (full search)`,
          party.marker,
          party,
          ABSENT,
          false,
        );
        yield* searchCheck(
          owner,
          revision,
          'suggestions',
          `old title "${typedPrefix(party.marker)}" no longer finds the party (suggestions)`,
          typedPrefix(party.marker),
          party,
          ABSENT,
          false,
        );
      }
    }

    // Archive in the same commit: the Project leaves staff search with its owner's commit.
    const project = records.find(({ kind }) => kind === 'project');
    if (project === undefined || !witnessed.has(project) || Option.isNone(seeded.archiveProject)) {
      yield* record(
        check(SEARCH, 'archive leaves staff search', 'BLOCKED', {
          expected: 'the owner finds the run Project in both reads before archive',
        }),
      );
    } else {
      const done = yield* ownerStep(SEARCH, `archive project "${project.marker}"`, seeded.archiveProject.value, () => ({
        resourceId: project.resourceId,
      }));
      if (Option.isSome(done)) {
        yield* searchCheck(
          owner,
          revision,
          'full',
          `archived project gone for "${project.marker}" (full search)`,
          project.marker,
          project,
          ABSENT,
          false,
        );
        yield* searchCheck(
          owner,
          revision,
          'suggestions',
          `archived project gone for "${typedPrefix(project.marker)}" (suggestions)`,
          typedPrefix(project.marker),
          project,
          ABSENT,
          false,
        );
      }
    }
    // Scheduled retirement: a Market retiring tomorrow is still current today, so staff search keeps finding it.
    input.enter('seed');
    const market = yield* seedRetiringMarket({
      legalEntityId: input.config.demoTenant.legalEntityId,
      runId: input.runId,
      session: actor,
      token: input.token,
    });
    input.enter(SEARCH);
    if (Option.isNone(market)) {
      yield* record(
        check(SEARCH, 'market retiring tomorrow is found today', 'BLOCKED', { expected: 'the run Market' }),
      );
    } else {
      yield* searchCheck(
        owner,
        revision,
        'full',
        `market retiring ${DateTime.formatIso(market.value.retiresAt)} found today by "${market.value.marker}" (full search)`,
        market.value.marker,
        {
          moduleId: MARKET_MODULE,
          resourceId: market.value.resourceId,
          resourceType: MARKET_RESOURCE_TYPE,
        },
        VISIBLE,
        false,
      );
      yield* searchCheck(
        owner,
        revision,
        'suggestions',
        `market retiring ${DateTime.formatIso(market.value.retiresAt)} found today by "${typedPrefix(market.value.marker)}" (suggestions)`,
        typedPrefix(market.value.marker),
        {
          moduleId: MARKET_MODULE,
          resourceId: market.value.resourceId,
          resourceType: MARKET_RESOURCE_TYPE,
        },
        VISIBLE,
        false,
      );
    }
    input.enter('seed');
    const suspending = yield* seedSuspendingMarket({
      legalEntityId: input.config.demoTenant.legalEntityId,
      runId: input.runId,
      session: actor,
      token: input.token,
    });
    input.enter(SEARCH);
    if (Option.isNone(suspending)) {
      yield* record(
        check(SEARCH, 'market suspending tomorrow is found today', 'BLOCKED', { expected: 'the run Market' }),
      );
    } else {
      yield* searchCheck(
        owner,
        revision,
        'full',
        `market suspending ${DateTime.formatIso(suspending.value.suspendsAt)} found today by "${suspending.value.marker}" (full search)`,
        suspending.value.marker,
        {
          moduleId: MARKET_MODULE,
          resourceId: suspending.value.resourceId,
          resourceType: MARKET_RESOURCE_TYPE,
        },
        VISIBLE,
        false,
      );
      yield* searchCheck(
        owner,
        revision,
        'suggestions',
        `market suspending ${DateTime.formatIso(suspending.value.suspendsAt)} found today by "${typedPrefix(suspending.value.marker)}" (suggestions)`,
        typedPrefix(suspending.value.marker),
        {
          moduleId: MARKET_MODULE,
          resourceId: suspending.value.resourceId,
          resourceType: MARKET_RESOURCE_TYPE,
        },
        VISIBLE,
        false,
      );
    }
    const timedRecord = Option.fromUndefinedOr(records.find(({ kind }) => kind === 'product'));
    return Option.some<StaffProofResult>({
      actor,
      owner,
      ownerRevision: revision,
      product: seeded.product,
      renameCategory: seeded.renameCategory,
      timedRecord,
    });
  });
