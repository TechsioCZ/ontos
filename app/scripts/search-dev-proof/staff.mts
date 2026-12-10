import { Effect, Option, Redacted, Schema } from 'effect';
import type { HttpClient } from 'effect/http';

import { ExplainAccessResponseSchema } from '../../apps/shell-super-app/shared/access-admin-api.ts';
import {
  CurrentSessionSchema,
  OntosSearchResponseSchema,
  ShellCompositionSchema,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import type { OntosSearchResponse } from '../../apps/shell-super-app/shared/browser-api.ts';
import { recordMarker } from '../search-local/seed-data.mts';
import { signIn } from '../search-local/session.mts';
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
import { check, needOnDev, record } from './report.mts';
import type { ProofFields, ProofRecorder } from './report.mts';
import { LIST_ACCESS, ownerStep, seedRun } from './seed.mts';
import type { ListAccess, ProofRecord, SeededProduct } from './seed.mts';

/*
 * OntOS Search on DEV, exactly as the Shell's own browser asks it: each service account signs in through the Shell
 * (`/auth/sign-in`, session cookie, `/auth/session`, `/shell/composition`) and searches through the Shell's one
 * discovery read (`POST /shell/search`): the full word for the result page, the word's prefix for the as-you-type
 * suggestions (staff search has no separate suggestion read). Whether a record must be visible is not assumed: the
 * Shell's own access explanation (`POST /shell/access/explain`, asked by demo-owner about each person) answers whether
 * the person holds the owner's LIST capability. A person without it, demo-norole and the other tenant's account must
 * get no hit, no count and no suggestion. Then one record is renamed and one archived through their owners, and the
 * very next search must already show it: there is no polling here.
 */

const SIGN_IN = 'sign-in';
const ACCESS = 'access';
const SEARCH = 'staff-search';
/** A refusal that reveals nothing: the request was not answered with search results at all. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([401, 403]);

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
    const step = `${account.email} signs in`;
    const browser = yield* openShellBrowser(shellOrigin);
    const signedIn = yield* shellPost(browser, '/auth/sign-in', {
      email: account.email,
      password: Redacted.value(account.password),
    });
    if (signedIn.status !== 200) {
      yield* record(
        check(SIGN_IN, step, 'FAIL', {
          expected: 'HTTP 200',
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
      (account.expectedState === 'access_blocked' || Option.isSome(compositionRevision));
    yield* record(
      check(SIGN_IN, step, passes ? 'PASS' : 'FAIL', {
        expected: `${account.expectedState} in tenant ${account.tenantId}`,
        fields: {
          composition: compositionState,
          legalEntityId: Option.getOrNull(legalEntityId),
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

/** The accounts of the OntOS Demo tenant whose LIST access the Shell explains. */
const DEMO_ACCOUNTS = ['owner', 'sales', 'finance', 'warehouse', 'norole'] as const;
type DemoAccountKey = (typeof DEMO_ACCOUNTS)[number];

/** Account → capability key → whether the Shell says the person may run it. */
export type AccessOracle = ReadonlyMap<DemoAccountKey, ReadonlyMap<string, boolean>>;

const explainOne = (
  owner: StaffBrowser,
  account: ProofAccount,
  access: ListAccess,
  legalEntityId: string,
  self: boolean,
) => {
  const question = {
    capabilityKey: access.capabilityKey,
    mode: 'run',
    scope: access.scope === 'tenant' ? { kind: 'tenant' } : { kind: 'company', legalEntityId },
  };
  // Absent, the subject is the asker; naming another person needs demo-owner's read-subject capability.
  return shellPost(
    owner.browser,
    '/shell/access/explain',
    self ? question : { ...question, subjectPrincipalId: account.principalId },
  );
};

/**
 * Asks the Shell, as demo-owner, whether each Demo account holds each LIST capability. A capability whose answer is not
 * a decodable 200 stays unknown, and every check that needs it is BLOCKED rather than guessed.
 */
export const explainListAccess = (
  config: DevProofConfig,
  owner: StaffBrowser,
): Effect.Effect<AccessOracle, never, HttpClient.HttpClient | ProofRecorder> =>
  Effect.gen(function* explain() {
    const oracle = new Map<DemoAccountKey, Map<string, boolean>>();
    const accesses = [...new Map([...LIST_ACCESS.values()].map((access) => [access.capabilityKey, access])).values()];
    for (const key of DEMO_ACCOUNTS) {
      const account = config.accounts[key];
      const answers = new Map<string, boolean>();
      const fields: Record<string, string> = {};
      let worstStatus: number | null = 200;
      for (const access of accesses) {
        const answer = yield* explainOne(owner, account, access, config.demoTenant.legalEntityId, key === 'owner');
        const decoded = decodeAnswer(ExplainAccessResponseSchema, answer);
        if (Option.isSome(decoded)) {
          answers.set(access.capabilityKey, decoded.value.outcome === 'ALLOWED');
          fields[access.capabilityKey] = decoded.value.outcome;
        } else {
          worstStatus = answer.status;
          fields[access.capabilityKey] = `unknown (${problemOf(answer)})`;
        }
      }
      oracle.set(key, answers);
      const complete = answers.size === accesses.length;
      const noroleClean = key !== 'norole' || [...answers.values()].every((allowed) => !allowed);
      yield* record(
        check(ACCESS, `LIST access of ${account.email}`, complete && noroleClean ? 'PASS' : 'FAIL', {
          expected: complete ? 'no LIST access for demo-norole' : 'an explanation of every LIST capability',
          fields,
          ...httpStatusField(worstStatus),
        }),
      );
    }
    return oracle;
  });

/** One staff search as this browser; a session without a composition uses the owner's revision. */
const search = (staff: StaffBrowser, ownerRevision: string, query: string) =>
  shellPost(staff.browser, '/shell/search', {
    compositionRevision: Option.getOrElse(staff.compositionRevision, () => ownerRevision),
    query,
  });

const hitOf = (answer: OntosSearchResponse, resourceId: string) =>
  answer.results.find((result) => result.ref.resourceId === resourceId);

const VISIBLE = 'visible';
const NOT_VISIBLE = 'not-visible';
const ExpectationSchema = Schema.Literals([NOT_VISIBLE, VISIBLE]);
type Expectation = typeof ExpectationSchema.Type;

interface SearchJudgement {
  readonly fields: ProofFields;
  readonly passes: boolean;
}

/**
 * A visible record is a hit of the answer. A not-visible one is no hit and, when `exactCount`, no count either (the
 * word is the run's own, so any count at all would be this record); a 401/403 refusal also reveals nothing.
 */
const judge = (
  answer: Exchange,
  resourceId: string,
  expectation: Expectation,
  exactCount: boolean,
): SearchJudgement => {
  const decoded = decodeAnswer(OntosSearchResponseSchema, answer);
  if (Option.isNone(decoded)) {
    const refused = answer.status !== null && REFUSAL_STATUSES.has(answer.status);
    return { fields: { problem: problemOf(answer) }, passes: expectation === NOT_VISIBLE && refused };
  }
  const page = decoded.value;
  const hit = hitOf(page, resourceId);
  const fields = {
    hit: hit !== undefined,
    partial: page.partial,
    reports: page.reports.map((report) => `${report.moduleId}:${report.state}`).join(',') || 'none',
    results: page.results.length,
    title: hit?.title ?? null,
    total: page.total,
  };
  return {
    fields,
    passes:
      expectation === VISIBLE
        ? hit !== undefined
        : hit === undefined && (!exactCount || (page.total === 0 && page.results.length === 0)),
  };
};

const searchCheck = (
  staff: StaffBrowser,
  ownerRevision: string,
  step: string,
  query: string,
  resourceId: string,
  expectation: Expectation,
  exactCount: boolean,
) =>
  Effect.gen(function* searchOnce() {
    const answer = yield* search(staff, ownerRevision, query);
    const { fields, passes } = judge(answer, resourceId, expectation, exactCount);
    yield* record(
      check(SEARCH, step, passes ? 'PASS' : 'FAIL', {
        expected: expectation === VISIBLE ? `${resourceId} among the hits` : 'no hit, no count and no suggestion of it',
        fields: { ...fields, query },
        ...statusField(answer),
      }),
    );
    return passes;
  });

/** The prefix a person has typed when the suggestions should already name the record: the word less its last letter. */
export const typedPrefix = (word: string) => word.slice(0, -1);

/** What a person must see of a record of this resource type: from the oracle, or by tenant for the other tenant. */
const expectationOf = (
  oracle: AccessOracle,
  key: ProofAccountKey,
  resourceType: string,
): Option.Option<Expectation> => {
  if (key === 'otherTenant' || key === 'norole') {
    return Option.some(NOT_VISIBLE);
  }
  const access = LIST_ACCESS.get(resourceType);
  const allowed = access === undefined ? undefined : oracle.get(key)?.get(access.capabilityKey);
  return allowed === undefined ? Option.none() : Option.some(allowed ? VISIBLE : NOT_VISIBLE);
};

interface VisibilityInput {
  /** Whether a not-visible answer must also have no count: true for the run's own words. */
  readonly exactCount: boolean;
  readonly label: string;
  readonly oracle: AccessOracle;
  readonly ownerRevision: string;
  /** The query a person types for the full search; its prefix is the suggestions query. */
  readonly query: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly signedIn: Partial<Record<ProofAccountKey, StaffBrowser>>;
}

/** Full search and suggestions of one record for every signed-in account. */
const visibilityChecks = (input: VisibilityInput) =>
  Effect.gen(function* visibility() {
    for (const key of PROOF_ACCOUNT_KEYS) {
      const staff = input.signedIn[key];
      const expectation = expectationOf(input.oracle, key, input.resourceType);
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
      const verb = expectation.value === VISIBLE ? 'finds' : 'does not find';
      yield* searchCheck(
        staff,
        input.ownerRevision,
        `${who} ${verb} ${input.label} (full search)`,
        input.query,
        input.resourceId,
        expectation.value,
        input.exactCount,
      );
      yield* searchCheck(
        staff,
        input.ownerRevision,
        `${who} ${verb} ${input.label} (suggestions)`,
        typedPrefix(input.query),
        input.resourceId,
        expectation.value,
        input.exactCount,
      );
    }
  });

/**
 * Records that already exist in the OntOS Demo tenant: demo-owner's first hit of each query is the record, and every
 * other account is then judged on that record. A query without a hit is a FAIL: DEV lacks the record.
 */
const existingChecks = (
  queries: readonly string[],
  signedIn: Partial<Record<ProofAccountKey, StaffBrowser>>,
  owner: StaffBrowser,
  ownerRevision: string,
  oracle: AccessOracle,
) =>
  Effect.gen(function* existing() {
    for (const query of queries) {
      const answer = yield* search(owner, ownerRevision, query);
      const decoded = decodeAnswer(OntosSearchResponseSchema, answer);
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
        yield* visibilityChecks({
          exactCount: false,
          label: `existing ${first.value.ref.resourceType} "${query}"`,
          oracle,
          ownerRevision,
          query,
          resourceId: first.value.ref.resourceId,
          resourceType: first.value.ref.resourceType,
          signedIn,
        });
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
  });

export interface StaffProofInput {
  readonly config: DevProofConfig;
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
  /** The record the timings search for (the run's Product, else any run record). */
  readonly timedRecord: Option.Option<ProofRecord>;
}

export const MODULE_ACTIVATION_NEED =
  'The search contributors and their dependencies active in the OntOS Demo tenant: party.registry, commerce.catalog, ' +
  'projects.core, commerce.search (and for the storefront commerce.storefront-registry, commerce.market-catalog, ' +
  'commerce.assortment, commerce.customer-context, commerce.storefront-api), with demo-owner holding their governed ' +
  'Actions and the Obchod / Sklad / Finance roles granted the LIST reads each person should search.';

export const runStaffProof = (input: StaffProofInput) =>
  Effect.gen(function* staffProof() {
    const { owner } = input.signedIn;
    const ownerRevision = owner?.compositionRevision;
    if (owner === undefined || ownerRevision === undefined || Option.isNone(ownerRevision)) {
      yield* record(check(SEARCH, 'OntOS staff search', 'BLOCKED', { expected: 'demo-owner signed in' }));
      return Option.none<StaffProofResult>();
    }
    const { value: revision } = ownerRevision;
    const account = input.config.accounts.owner;
    const actor = yield* ownerStep(
      'seed',
      `${account.email} governed-Action session`,
      signIn('seed', input.config.shellOrigin, { email: account.email, password: account.password }),
      (session) => ({ compositionRevision: session.compositionRevision, principalId: session.principalId }),
    );
    if (Option.isNone(actor)) {
      return Option.none<StaffProofResult>();
    }
    const seeded = yield* seedRun({ runId: input.runId, session: actor.value, token: input.token });
    if (seeded.records.length < 4) {
      yield* needOnDev(MODULE_ACTIVATION_NEED);
    }
    const oracle = yield* explainListAccess(input.config, owner);
    yield* existingChecks(input.existingQueries, input.signedIn, owner, revision, oracle);
    for (const proofRecord of seeded.records) {
      yield* visibilityChecks({
        exactCount: true,
        label: `run ${proofRecord.kind} "${proofRecord.marker}"`,
        oracle,
        ownerRevision: revision,
        query: proofRecord.marker,
        resourceId: proofRecord.resourceId,
        resourceType: proofRecord.resourceType,
        signedIn: input.signedIn,
      });
    }

    // Rename in the same commit: the Party's new word finds it at once, its old word no longer does.
    const party = seeded.records.find(({ kind }) => kind === 'party');
    if (party === undefined || Option.isNone(seeded.renameParty)) {
      yield* record(check(SEARCH, 'rename reaches staff search', 'BLOCKED', { expected: 'the run Party' }));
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
          `renamed party found by "${renamed}" (full search)`,
          renamed,
          party.resourceId,
          VISIBLE,
          false,
        );
        yield* searchCheck(
          owner,
          revision,
          `renamed party found by "${typedPrefix(renamed)}" (suggestions)`,
          typedPrefix(renamed),
          party.resourceId,
          VISIBLE,
          false,
        );
        yield* searchCheck(
          owner,
          revision,
          `old title "${party.marker}" no longer finds the party`,
          party.marker,
          party.resourceId,
          NOT_VISIBLE,
          true,
        );
      }
    }

    // Archive in the same commit: the Project leaves staff search with its owner's commit.
    const project = seeded.records.find(({ kind }) => kind === 'project');
    if (project === undefined || Option.isNone(seeded.archiveProject)) {
      yield* record(check(SEARCH, 'archive leaves staff search', 'BLOCKED', { expected: 'the run Project' }));
    } else {
      const done = yield* ownerStep(SEARCH, `archive project "${project.marker}"`, seeded.archiveProject.value, () => ({
        resourceId: project.resourceId,
      }));
      if (Option.isSome(done)) {
        yield* searchCheck(
          owner,
          revision,
          `archived project gone for "${project.marker}" (full search)`,
          project.marker,
          project.resourceId,
          NOT_VISIBLE,
          true,
        );
        yield* searchCheck(
          owner,
          revision,
          `archived project gone for "${typedPrefix(project.marker)}" (suggestions)`,
          typedPrefix(project.marker),
          project.resourceId,
          NOT_VISIBLE,
          true,
        );
      }
    }
    const timedRecord = Option.orElse(
      Option.fromUndefinedOr(seeded.records.find(({ kind }) => kind === 'product')),
      () => Option.fromUndefinedOr(seeded.records.find(({ kind }) => kind !== 'project' && kind !== 'party')),
    );
    return Option.some<StaffProofResult>({
      actor: actor.value,
      owner,
      ownerRevision: revision,
      product: seeded.product,
      timedRecord,
    });
  });

export { search as staffSearchRequest };
