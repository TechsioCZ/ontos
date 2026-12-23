import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import { ExplainAccessResponseSchema } from '../../apps/shell-super-app/shared/access-admin-api.ts';
import {
  CurrentSessionSchema,
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
  ShellAuthenticationApi,
  ShellAuthenticationRequiredProblemSchema,
  ShellCompositionSchema,
  ShellSelectionRequiredProblemSchema,
  ShellTargetForbiddenProblemSchema,
  SignInResponseSchema,
  SignOutResponseSchema,
  shellAuthenticationApiContract,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import type {
  OntosSearchResponse,
  OntosSearchResult,
  OntosSearchSuggestionsResponse,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import { PROOF_ACCOUNT_KEYS } from './config.mts';
import type { DevProofConfig, ProofAccount, ProofAccountKey } from './config.mts';
import {
  decodeAnswer,
  httpStatusField,
  openShellBrowser,
  problemOf,
  shellGet,
  shellPost,
  statusField,
} from './http.mts';
import type { Exchange, ShellBrowser } from './http.mts';
import { seedRetiringMarket } from './market.mts';
import { check, needOnDev, record } from './report.mts';
import type { ProofFields, ProofRecorder } from './report.mts';
import { LIST_ACCESS, ownerStep, seedRun } from './seed.mts';
import type { ListAccess, ProofRecord, SeededProduct, SeedResult } from './seed.mts';

/*
 * OntOS Search on DEV, exactly as the Shell's own browser asks it: each service account signs in through the Shell
 * (`/auth/sign-in`, session cookie, `/auth/session`, `/shell/composition`) and searches through both Shell
 * reads: the full word at POST /shell/search and its prefix at POST /shell/search-suggestions.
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

const signInAccount = (shellOrigin: string, account: ProofAccount) =>
  Effect.gen(function* signInOne() {
    const step = `${account.key} account signs in`;
    const browser = yield* Effect.acquireRelease(openShellBrowser(shellOrigin), (opened) =>
      Effect.gen(function* signOut() {
        const reply = yield* shellPost(opened, '/auth/sign-out', {}).pipe(Effect.timeoutOption('10 seconds'));
        if (Option.isNone(reply) || Option.isNone(decodeAnswer(SignOutResponseSchema, reply.value))) {
          yield* record(
            check('cleanup', `${account.key} account signs out`, 'FAIL', { expected: 'confirmed sign-out' }),
          );
        }
      }),
    );
    const signedIn = yield* shellPost(browser, '/auth/sign-in', {
      email: account.email,
      password: Redacted.value(account.password),
    });
    const signIn = decodeAnswer(SignInResponseSchema, signedIn);
    if (
      signedIn.status !== 200 ||
      Option.isNone(signIn) ||
      signIn.value.identity.tenantId !== account.tenantId ||
      signIn.value.identity.principalId !== account.principalId
    ) {
      yield* record(
        check(SIGN_IN, step, 'FAIL', {
          expected: 'HTTP 200 with the configured tenant and principal',
          fields: { problem: problemOf(signedIn) },
          ...statusField(signedIn),
        }),
      );
      return Option.none<StaffBrowser>();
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
    const principalId = Option.match(session, {
      onNone: () => null,
      onSome: (current) => ('identity' in current ? current.identity.principalId : null),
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
      state === account.expectedState &&
      tenantId === account.tenantId &&
      principalId === account.principalId &&
      (account.expectedState === 'access_blocked' || Option.isSome(compositionRevision));
    yield* record(
      check(SIGN_IN, step, passes ? 'PASS' : 'FAIL', {
        expected: `${account.expectedState} in tenant ${account.tenantId} as the configured principal`,
        fields: {
          composition: compositionState,
          legalEntityId: Option.getOrNull(legalEntityId),
          principalMatches: principalId === account.principalId,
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
      const browser = yield* signInAccount(config.shellOrigin, config.accounts[key]);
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
type SearchedRecord = Pick<ProofRecord, 'moduleId' | 'resourceId' | 'resourceType'>;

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
  records: readonly SearchedRecord[],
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

const strictBody = <A, I>(schema: Schema.Codec<A, I>) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema), { onExcessProperty: 'error' });
const decodeFull = strictBody(OntosSearchResponseSchema);
const decodeSuggestions = strictBody(OntosSearchSuggestionsResponseSchema);
const decodeRefusal = strictBody(
  Schema.Union([
    ShellAuthenticationRequiredProblemSchema,
    ShellTargetForbiddenProblemSchema,
    ShellSelectionRequiredProblemSchema,
  ]),
);

const inTenant = (rows: readonly OntosSearchResult[], tenantId: string) =>
  rows.every(({ ref }) => ref.tenantId === tenantId);

const VISIBLE = 'visible';
const NOT_VISIBLE = 'not-visible';
const ABSENT = 'absent';
const ExpectationSchema = Schema.Literals([NOT_VISIBLE, VISIBLE, ABSENT]);
type Expectation = typeof ExpectationSchema.Type;

interface SearchJudgement {
  readonly fields: ProofFields;
  readonly passes: boolean;
}

const evidenceOf = (page: OntosSearchResponse | OntosSearchSuggestionsResponse): ProofFields =>
  'results' in page
    ? {
        partial: page.partial,
        reports: page.reports.map((report) => `${report.moduleId}:${report.state}`).join(',') || 'none',
        results: page.results.length,
        total: page.total ?? null,
      }
    : { suggestions: page.suggestions.length };

const emptyPage = (page: OntosSearchResponse | OntosSearchSuggestionsResponse) =>
  'results' in page
    ? page.results.length === 0 && (page.total ?? 0) === 0 && page.next === undefined
    : page.suggestions.length === 0;

const denied = (answer: Exchange): SearchJudgement => {
  const refusal = decodeRefusal(answer.body);
  return {
    fields: { problem: Option.isSome(refusal) ? refusal.value._tag : 'invalid refusal' },
    passes:
      Option.isSome(refusal) &&
      refusal.value.status === answer.status &&
      (answer.status !== 409 || refusal.value.type === 'https://ontos.dev/problems/legal-entity-selection-required'),
  };
};

/** A refusal can prove access denial, never a successful search after an owner change. */
export const judgeStaffAnswer = (
  mode: StaffSearchMode,
  answer: Exchange,
  target: SearchedRecord,
  expectation: Expectation,
  exactCount: boolean,
  tenantId: string,
): SearchJudgement => {
  if (answer.status !== 200) {
    return expectation === NOT_VISIBLE ? denied(answer) : { fields: { problem: 'search not answered' }, passes: false };
  }
  const decoded: Option.Option<OntosSearchResponse | OntosSearchSuggestionsResponse> =
    mode === 'full' ? decodeFull(answer.body) : decodeSuggestions(answer.body);
  if (Option.isNone(decoded)) {
    return { fields: { problem: `invalid ${mode} answer` }, passes: false };
  }
  const page = decoded.value;
  const rows = 'results' in page ? page.results : page.suggestions;
  if (!inTenant(rows, tenantId)) {
    return { fields: { problem: 'foreign tenant' }, passes: false };
  }
  if (
    expectation === ABSENT &&
    'reports' in page &&
    page.reports.some(
      (report) =>
        report.moduleId === target.moduleId &&
        (report.resourceType === undefined || report.resourceType === target.resourceType),
    )
  ) {
    return { fields: { problem: 'target not searched' }, passes: false };
  }
  const hit = rows.find(
    ({ ref }) =>
      ref.moduleId === target.moduleId &&
      ref.resourceType === target.resourceType &&
      ref.resourceId === target.resourceId,
  );
  return {
    fields: { ...evidenceOf(page), hit: hit !== undefined, title: hit?.title ?? null },
    passes: expectation === VISIBLE ? hit !== undefined : hit === undefined && (!exactCount || emptyPage(page)),
  };
};

const searchCheck = (
  mode: StaffSearchMode,
  staff: StaffBrowser,
  ownerRevision: string,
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
  { resourceId, resourceType }: SearchedRecord,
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
        'full',
        staff,
        input.ownerRevision,
        `${who} ${verb} ${input.label} (full search)`,
        input.query,
        input,
        expectation.value,
        exactCount,
      );
      const suggestions = yield* searchCheck(
        'suggestions',
        staff,
        input.ownerRevision,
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

/**
 * Records that already exist in the OntOS Demo tenant: demo-owner's first hit of each query is the record, and every
 * other account is later judged on that record. A query without a hit is a FAIL: DEV lacks the record.
 */
const findExisting = (queries: readonly string[], owner: StaffBrowser, ownerRevision: string) =>
  Effect.gen(function* existing() {
    const found: ExistingRecord[] = [];
    for (const query of queries) {
      const answer = yield* staffSearchRequest(owner, ownerRevision, query, 'full');
      const decoded = decodeFull(answer.body).pipe(
        Option.filter((page) => answer.status === 200 && inTenant(page.results, owner.account.tenantId)),
      );
      const first = decoded.pipe(Option.flatMap((page) => Option.fromUndefinedOr(page.results[0])));
      yield* record(
        check(SEARCH, `existing record for "${query}"`, Option.isSome(first) ? 'PASS' : 'FAIL', {
          expected: 'a record of the OntOS Demo tenant that demo-owner finds',
          fields: Option.match(first, {
            onNone: () => ({ problem: problemOf(answer) }),
            onSome: (hit) => ({ ref: `${hit.ref.resourceType}/${hit.ref.resourceId}`, title: hit.title ?? null }),
          }),
          ...statusField(answer),
        }),
      );
      if (Option.isSome(first)) {
        const { moduleId, resourceId, resourceType } = first.value.ref;
        found.push({ moduleId, query, resourceId, resourceType });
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
  readonly enter: (phase: 'seed' | 'access' | 'staff-search') => void;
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
  readonly timedRecord: Option.Option<ProofRecord>;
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
    const seeded = yield* seedRun({ runId: input.runId, session: actor, token: input.token });
    if (seeded.records.length < 4) {
      yield* needOnDev(MODULE_ACTIVATION_NEED);
    }
    input.enter(SEARCH);
    const existing = yield* findExisting(input.existingQueries, owner, revision);
    input.enter(ACCESS);
    const oracle = yield* explainListAccess(input.config, owner, [...existing, ...seeded.records]);
    yield* partyRoleChecks(input.config, oracle, seeded.records);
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
    const witnessed = new Set<ProofRecord>();
    for (const proofRecord of seeded.records) {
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
    const party = seeded.records.find(({ kind }) => kind === 'party');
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
          'full',
          owner,
          revision,
          `renamed party found by "${renamed}" (full search)`,
          renamed,
          party,
          VISIBLE,
          false,
        );
        yield* searchCheck(
          'suggestions',
          owner,
          revision,
          `renamed party found by "${typedPrefix(renamed)}" (suggestions)`,
          typedPrefix(renamed),
          party,
          VISIBLE,
          false,
        );
        yield* searchCheck(
          'full',
          owner,
          revision,
          `old title "${party.marker}" no longer finds the party (full search)`,
          party.marker,
          party,
          ABSENT,
          false,
        );
        yield* searchCheck(
          'suggestions',
          owner,
          revision,
          `old title "${typedPrefix(party.marker)}" no longer finds the party (suggestions)`,
          typedPrefix(party.marker),
          party,
          ABSENT,
          false,
        );
      }
    }

    // Archive in the same commit: the Project leaves staff search with its owner's commit.
    const project = seeded.records.find(({ kind }) => kind === 'project');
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
          'full',
          owner,
          revision,
          `archived project gone for "${project.marker}" (full search)`,
          project.marker,
          project,
          ABSENT,
          false,
        );
        yield* searchCheck(
          'suggestions',
          owner,
          revision,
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
        'full',
        owner,
        revision,
        `market retiring ${DateTime.formatIso(market.value.retiresAt)} found today by "${market.value.marker}" (full search)`,
        market.value.marker,
        market.value,
        VISIBLE,
        false,
      );
      yield* searchCheck(
        'suggestions',
        owner,
        revision,
        `market retiring ${DateTime.formatIso(market.value.retiresAt)} found today by "${typedPrefix(market.value.marker)}" (suggestions)`,
        typedPrefix(market.value.marker),
        market.value,
        VISIBLE,
        false,
      );
    }
    const timedRecord = Option.fromUndefinedOr(seeded.records.find(({ kind }) => kind === 'product'));
    return Option.some<StaffProofResult>({
      actor,
      owner,
      ownerRevision: revision,
      product: seeded.product,
      renameCategory: seeded.renameCategory,
      timedRecord,
    });
  });
