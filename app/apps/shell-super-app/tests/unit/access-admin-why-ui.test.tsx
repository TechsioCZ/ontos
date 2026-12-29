import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Layer, Effect, Option, Schema } from 'effect';
import { afterEach, beforeEach, expect, it, rstest, test } from 'effect-rstest';
import type { ReactNode } from 'react';

import {
  AccessAdminForbiddenProblemSchema,
  AccessAdminUnavailableProblemSchema,
  ExplainAccessResponseSchema,
  ListAccessPeopleResponseSchema,
} from '../../shared/access-admin-api.ts';
import type { ExplainAccessResponse } from '../../shared/access-admin-api.ts';
import {
  checkWhySearch,
  decodeWhySearch,
  loadWhyPageModel,
  loadWhySubjects,
  mergeWhySubjects,
  whyDecisionView,
  whySearchFromRequest,
} from '../../src/routes/[lang]/access/why/why-page-model.ts';
import { WhyResult, WhySubjectPicker, WhyView } from '../../src/routes/access-admin/why/why-view.tsx';
import {
  completeWhyCheck,
  emptyWhySearch,
  hiddenWhySubjects,
  whyReasonKey,
} from '../../src/routes/access-admin/why/why-view-model.ts';
import type { WhySearchDraft, WhySubjectOptions } from '../../src/routes/access-admin/why/why-view-model.ts';
import { AuthenticationUnavailableProblemSchema, CurrentSessionSchema } from '../../shared/browser-api.ts';
import { adaSelectingCompany, adaSignedIn, makeShellBff, signedInShellReads } from '../support/shell-bff-double.ts';
import type { ShellBffScript } from '../support/shell-bff-double.ts';
import { ShellI18n, shellLocaleCopy } from '../support/shell-i18n.tsx';
import type { ShellLanguage } from '../support/shell-i18n.tsx';

/** The language a test selects before rendering. */
interface SelectedLanguage {
  value: ShellLanguage;
}
const locale: SelectedLanguage = { value: 'en' };
const copies = { cs: shellLocaleCopy('cs'), en: shellLocaleCopy('en') };
/** The Shell's real i18n context, in whichever language the test selected before rendering. */
const ShellCopy = ({ children }: { readonly children: ReactNode }) => (
  <ShellI18n translations={copies[locale.value]}>{children}</ShellI18n>
);
const renderCopy = (ui: Parameters<typeof render>[0]) => render(ui, { wrapper: ShellCopy });
const control = (selector: string) => {
  const matches = document.querySelectorAll<HTMLElement>(selector);
  if (matches.length !== 1 || !matches[0]) {
    throw new Error(`Expected exactly one ${selector}, found ${matches.length}`);
  }
  return matches[0];
};
const submit = () => control('form button[type="submit"]');
const pickerSelector = 'fieldset > div:first-of-type [role="combobox"]';
const noop = () => {};
const query: WhySearchDraft = {
  ...emptyWhySearch,
  capabilityKey: 'commerce.order.order.read',
  currency: 'CZK',
  minor: '12500',
  recordKey: 'order-1',
  targetModule: 'commerce.order',
};
const outcomeReasons = {
  ALLOWED: 'allow.granted',
  DENIED: 'deny.insufficient_grant',
  NEEDS_APPROVAL: 'approval.required',
} as const;
const response = (
  outcome: ExplainAccessResponse['outcome'] = 'ALLOWED',
  authorityMetadata: ExplainAccessResponse['authorityMetadata'] = 'withheld',
): ExplainAccessResponse =>
  Schema.decodeUnknownSync(ExplainAccessResponseSchema)({
    authority: [],
    authorityMetadata,
    grantableBy: [],
    outcome,
    reasonCodes: [outcomeReasons[outcome]],
  });

/**
 * The Shell BFF of Ada signed in with her company selected: explanations answer ALLOWED and the
 * governed people list refuses, unless a test scripts otherwise.
 */
const whyBff = (overrides: ShellBffScript = {}) =>
  makeShellBff({
    ...signedInShellReads(adaSignedIn),
    explainAccess: () => Effect.succeed(response()),
    listAccessPeople: () =>
      Effect.fail(
        Schema.decodeUnknownSync(AccessAdminForbiddenProblemSchema)({
          _tag: 'AccessAdminForbidden',
          detail: 'redacted',
          status: 403,
          title: 'Forbidden',
          type: 'about:blank',
        }),
      ),
    ...overrides,
  });
const explanations = (bff: ReturnType<typeof whyBff>) =>
  bff.requests.filter((received) => received.endpoint === 'explainAccess').map((received) => received.body);
const peopleReads = (bff: ReturnType<typeof whyBff>) =>
  bff.requests.filter((received) => received.endpoint === 'listAccessPeople').map((received) => received.body);

beforeEach(() => {
  locale.value = 'en';
});
afterEach(cleanup);

for (const language of ['en', 'cs'] as const) {
  test(`offers retry for unavailable but not completed decisions in ${language}`, () => {
    locale.value = language;
    for (const outcome of ['ALLOWED', 'DENIED', 'NEEDS_APPROVAL'] as const) {
      renderCopy(<WhyResult onRetry={noop} result={whyDecisionView(response(outcome), query)} />);

      expect(screen.queryByRole('button')).toBeNull();
      cleanup();
    }
    renderCopy(<WhyResult onRetry={noop} result={{ state: 'unavailable' }} />);

    expect(screen.getByRole('button')).toBeTruthy();
  });
}

test('projects withheld metadata to no people or roles, even from an inconsistent response', () => {
  const detailed = Schema.decodeUnknownSync(ExplainAccessResponseSchema)({
    ...response(),
    authority: [
      {
        capabilityKey: query.capabilityKey,
        mode: 'run',
        roleId: '10000000-0000-4000-8000-000000000001',
        roleName: 'Secret role',
        selector: 'all',
      },
    ],
    grantableBy: [{ displayName: 'Secret administrator', principalId: '20000000-0000-4000-8000-000000000001' }],
  });
  const withheld = whyDecisionView(detailed, query);
  expect(withheld).toMatchObject({ decision: { authority: [], grantableBy: [] } });
  renderCopy(<WhyResult onRetry={noop} result={withheld} />);
  expect(screen.queryByText('Secret role')).toBeNull();
  expect(screen.queryByText('Secret administrator')).toBeNull();
  expect(screen.getByText(copies.en.t('shell.accessAdmin.why.authorityWithheld'))).toBeTruthy();
  cleanup();
  const included = whyDecisionView({ ...detailed, authorityMetadata: 'included' }, query);
  expect(included).toMatchObject({
    decision: { authority: [{ name: 'Secret role' }], grantableBy: [{ name: 'Secret administrator' }] },
  });
  renderCopy(<WhyResult onRetry={noop} result={included} />);
  const roles = screen.getByRole('region', { name: copies.en.t('shell.accessAdmin.why.authority') });
  const people = screen.getByRole('region', { name: copies.en.t('shell.accessAdmin.why.grantableBy') });
  expect(within(roles).getByRole('listitem').textContent).toBe('Secret role');
  expect(within(people).getByRole('listitem').textContent).toBe('Secret administrator');
});

it.effect('keeps metadata loading failure separate from the actual decision and permits retry', () =>
  Effect.gen(function* metadataRetry() {
    const retry = rstest.fn<() => void>();
    renderCopy(<WhyResult onRetry={retry} result={whyDecisionView(response('ALLOWED', 'unavailable'), query)} />);

    yield* Effect.promise(() => userEvent.setup().click(screen.getByRole('button')));
    expect(retry).toHaveBeenCalledTimes(1);
  }),
);

test('names the roles that admit the decision while the people who could grant it stay unknown', () => {
  const unavailable = Schema.decodeUnknownSync(ExplainAccessResponseSchema)({
    ...response('ALLOWED', 'unavailable'),
    authority: [
      {
        capabilityKey: query.capabilityKey,
        mode: 'run',
        roleId: '10000000-0000-4000-8000-000000000001',
        roleName: 'Úpravy produktů z ERP',
        selector: 'all',
      },
    ],
  });
  const result = whyDecisionView(unavailable, query);
  expect(result).toMatchObject({ decision: { authority: [{ name: 'Úpravy produktů z ERP' }], grantableBy: [] } });
  renderCopy(<WhyResult onRetry={noop} result={result} />);
  const roles = screen.getByRole('region', { name: copies.en.t('shell.accessAdmin.why.authority') });
  expect(within(roles).getByRole('listitem').textContent).toBe('Úpravy produktů z ERP');
  expect(screen.queryByRole('region', { name: copies.en.t('shell.accessAdmin.why.grantableBy') })).toBeNull();
  expect(screen.getByText(copies.en.t('shell.accessAdmin.why.authorityUnavailable'))).toBeTruthy();
});

test('never renders raw unknown reason codes or diagnostics', () => {
  expect(whyReasonKey('private.db.failure user@example.test')).toBe('shell.accessAdmin.why.unknownReason');
  expect(whyReasonKey('deny.insufficient_grant')).toBe('shell.accessAdmin.reason.deny.insufficient_grant');
  for (const basis of ['owner', 'access_admin', 'access_admin_any', 'delegation']) {
    expect(whyReasonKey(`structural.${basis}`)).toBe(`shell.accessAdmin.reason.structural.${basis}`);
  }
});

test('request access remains disabled', () => {
  renderCopy(<WhyView draft={query} onCheck={noop} onRetry={noop} pending={false} result={{ state: 'idle' }} />);
  const request = screen.getByRole('button', {
    description: copies.en.t('shell.accessAdmin.why.requestAccessUnavailable'),
    name: copies.en.t('shell.accessAdmin.why.requestAccess'),
  });
  expect(request.hasAttribute('disabled')).toBe(true);
});

test('pending checks hide the previous decision and authority metadata', () => {
  renderCopy(
    <WhyView draft={query} onCheck={noop} onRetry={noop} pending result={whyDecisionView(response(), query)} />,
  );

  expect(submit().hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('region', { name: copies.en.t('shell.accessAdmin.outcome.label') })).toBeNull();
  expect(control('[aria-live="polite"][aria-busy="true"]').textContent).toContain(
    copies.en.t('shell.accessAdmin.common.loading'),
  );
});

it.effect('submits a bounded exact context with no administrator or subject flags', () =>
  Effect.gen(function* submitContext() {
    const check = rstest.fn<(draft: WhySearchDraft) => void>();
    renderCopy(<WhyView draft={query} onCheck={check} onRetry={noop} pending={false} result={{ state: 'idle' }} />);
    yield* Effect.promise(() => userEvent.setup().click(submit()));
    expect(check).toHaveBeenCalledWith(query);
  }),
);

it.effect(
  'refuses partial records, partial amounts, unsafe integers and unsupported modes before calling the BFF',
  () => {
    const bff = whyBff();
    return Effect.flatMap(Layer.build(bff.layer), (fixtureServices) =>
      Effect.provideContext(
        Effect.gen(function* invalidContexts() {
          for (const invalid of [
            { ...query, targetModule: '' },
            { ...query, recordKey: '' },
            { ...query, currency: '' },
            { ...query, minor: '' },
            { ...query, minor: '-1' },
            { ...query, minor: '1.5' },
            { ...query, minor: '9007199254740992' },
            { ...query, mode: 'approve' },
            { ...query, companyId: 'not-a-uuid' },
          ]) {
            expect(Option.isNone(decodeWhySearch(invalid))).toBe(true);
            expect(yield* checkWhySearch(invalid)).toEqual({ state: 'invalid' });
          }
          expect(bff.requests).toEqual([]);
          expect(Option.isSome(decodeWhySearch({ ...emptyWhySearch, capabilityKey: query.capabilityKey }))).toBe(true);
          expect(Option.isSome(decodeWhySearch({ ...query, minor: '0' }))).toBe(true);
        }),
        fixtureServices,
      ),
    );
  },
);

it.effect('maps a 503 to unavailable and 403 surface refusal to forbidden, without retaining an old result', () =>
  Effect.gen(function* transportFailures() {
    const unavailable = whyBff({
      explainAccess: () =>
        Effect.fail(
          Schema.decodeUnknownSync(AccessAdminUnavailableProblemSchema)({
            _tag: 'AccessAdminUnavailable',
            detail: 'redacted',
            retryable: true,
            status: 503,
            title: 'Unavailable',
            type: 'about:blank',
          }),
        ),
    });
    expect(yield* checkWhySearch(query).pipe(Effect.provideContext(yield* Layer.build(unavailable.layer)))).toEqual({
      state: 'unavailable',
    });
    const forbidden = whyBff({
      explainAccess: () =>
        Effect.fail(
          Schema.decodeUnknownSync(AccessAdminForbiddenProblemSchema)({
            _tag: 'AccessAdminForbidden',
            detail: 'redacted',
            status: 403,
            title: 'Forbidden',
            type: 'about:blank',
          }),
        ),
    });
    expect(yield* checkWhySearch(query).pipe(Effect.provideContext(yield* Layer.build(forbidden.layer)))).toEqual({
      state: 'forbidden',
    });
  }),
);

it.effect(
  'loads contextual explanations without a selected company and never substitutes the selected company into tenant scope',
  () =>
    Effect.gen(function* tenantContext() {
      const bff = whyBff(signedInShellReads(adaSelectingCompany));
      const model = yield* loadWhyPageModel(
        new Request(`https://example.test/en/access/why?capabilityKey=${query.capabilityKey}`),
      ).pipe(Effect.provideContext(yield* Layer.build(bff.layer)));
      expect(model.shell).toMatchObject({ contextState: 'selection_required', state: 'authenticated' });
      expect(model.result.state).toBe('decision');
      expect(explanations(bff)).toEqual([
        {
          capabilityKey: query.capabilityKey,
          mode: 'run',
          scope: { kind: 'tenant' },
        },
      ]);
    }),
);

it.effect('never requests an explanation for an anonymous or unavailable session', () =>
  Effect.gen(function* unauthenticatedContexts() {
    const anonymous = whyBff({
      currentSession: () => Effect.succeed(Schema.decodeUnknownSync(CurrentSessionSchema)({ state: 'anonymous' })),
    });
    const unavailable = whyBff({
      currentSession: () =>
        Effect.fail(
          Schema.decodeUnknownSync(AuthenticationUnavailableProblemSchema)({
            _tag: 'AuthenticationUnavailableProblem',
            detail: 'redacted',
            status: 503,
            title: 'Unavailable',
            type: 'about:blank',
          }),
        ),
    });
    for (const [state, bff] of [
      ['anonymous', anonymous],
      ['unavailable', unavailable],
    ] as const) {
      const model = yield* loadWhyPageModel(
        new Request(`https://example.test/en/access/why?capabilityKey=${query.capabilityKey}`),
      ).pipe(Effect.provideContext(yield* Layer.build(bff.layer)));
      expect(model.shell.state).toBe(state);
      expect(explanations(bff)).toEqual([]);
    }
  }),
);

test('context URL cannot supply a decision, authority metadata, tenant or acting person', () => {
  const draft = Option.getOrThrow(
    whySearchFromRequest(
      new Request(
        `https://example.test/en/access/why?capabilityKey=${query.capabilityKey}&mode=approve&outcome=ALLOWED&administrator=true&principalId=someone-else&tenantId=other`,
      ),
    ),
  );
  expect(draft.mode).toBe('approve');
  expect(Option.isNone(decodeWhySearch(draft))).toBe(true);
  expect(Object.keys(draft).toSorted()).toEqual(Object.keys(emptyWhySearch).toSorted());
});

const personId = '20000000-0000-4000-8000-000000000001';
const peopleResponse = () =>
  Schema.decodeUnknownSync(ListAccessPeopleResponseSchema)({
    items: [
      {
        assignments: [],
        delegations: [],
        displayName: 'Ada Lovelace',
        memberships: [],
        ownership: { administersScopes: [], soleAdministratorScopes: [] },
        principalId: personId,
        suspended: false,
        teams: [],
      },
    ],
    nextCursor: 'next-page',
    revision: 'revision-1',
  });

it.effect('hides the person picker on a governed list denial and does not guess administrator status', () =>
  Effect.gen(function* forbiddenPicker() {
    const options = yield* loadWhySubjects().pipe(Effect.provideContext(yield* Layer.build(whyBff().layer)));
    expect(options).toEqual({ state: 'hidden' });
    renderCopy(<WhySubjectPicker options={options} pending={false} />);
    expect(screen.queryByRole('combobox')).toBeNull();
  }),
);

test('unbacked person lookup shows unavailability, not an enabled picker or fake directory', () => {
  renderCopy(<WhySubjectPicker options={{ state: 'unavailable' }} pending={false} />);

  expect(screen.queryByRole('combobox')).toBeNull();
});

it.effect('admin picker uses only governed tenant members and loads another page only on explicit request', () =>
  Effect.gen(function* memberPicker() {
    const bff = whyBff({ listAccessPeople: () => Effect.succeed(peopleResponse()) });
    const services = yield* Layer.build(bff.layer);
    const options = yield* loadWhySubjects().pipe(Effect.provideContext(services));
    const more = rstest.fn<() => void>();
    renderCopy(
      <WhyView
        draft={query}
        onCheck={noop}
        onMorePeople={more}
        onRetry={noop}
        pending={false}
        result={{ state: 'idle' }}
        subjects={options}
      />,
    );
    expect(control(pickerSelector)).toBeTruthy();
    expect(peopleReads(bff)).toEqual([{ limit: 100 }]);
    expect(more).not.toHaveBeenCalled();
    yield* Effect.promise(() =>
      userEvent
        .setup()
        .click(control('fieldset > div:has([role="combobox"]) > button[type="button"]:not([role="combobox"])')),
    );
    expect(more).toHaveBeenCalledTimes(1);
    yield* loadWhySubjects(undefined, 'next-page').pipe(Effect.provideContext(services));
    expect(peopleReads(bff).at(-1)).toEqual({ cursor: 'next-page', limit: 100 });
  }),
);

it.effect('selects a tenant member by keyboard and preserves the entered context after submit', () =>
  Effect.gen(function* selectSubject() {
    const bff = whyBff({ listAccessPeople: () => Effect.succeed(peopleResponse()) });
    const subjects = yield* loadWhySubjects().pipe(Effect.provideContext(yield* Layer.build(bff.layer)));
    const check = rstest.fn<(draft: WhySearchDraft) => void>();
    renderCopy(
      <WhyView
        draft={query}
        onCheck={check}
        onRetry={noop}
        pending={false}
        result={{ state: 'idle' }}
        subjects={subjects}
      />,
    );
    const user = userEvent.setup();
    const picker = control(pickerSelector);
    picker.focus();
    yield* Effect.promise(() => user.keyboard('{ArrowDown}{ArrowDown}{Enter}'));
    expect(picker.getAttribute('aria-expanded')).toBe('false');
    yield* Effect.promise(() => user.clear(control('#why-capabilityKey')));
    yield* Effect.promise(() => user.type(control('#why-capabilityKey'), 'commerce.order.order.edit'));
    yield* Effect.promise(() => user.click(submit()));
    expect(check).toHaveBeenCalledWith({ ...query, capabilityKey: 'commerce.order.order.edit', subject: personId });
    expect(control('#why-capabilityKey')).toHaveProperty('value', 'commerce.order.order.edit');
  }),
);

it.effect('binds admin checks to a returned person id and rejects a fabricated or unavailable subject', () =>
  Effect.gen(function* boundSubject() {
    const bff = whyBff({ listAccessPeople: () => Effect.succeed(peopleResponse()) });
    const services = yield* Layer.build(bff.layer);
    const subjects = yield* loadWhySubjects().pipe(Effect.provideContext(services));
    const result = yield* checkWhySearch({ ...query, subject: personId }, undefined, subjects).pipe(
      Effect.provideContext(services),
    );
    expect(explanations(bff)).toEqual([expect.objectContaining({ subjectPrincipalId: personId })]);
    expect(result.state).toBe('decision');
    renderCopy(<WhyResult onRetry={noop} result={result} />);

    const refusedBff = whyBff();
    const refusedServices = yield* Layer.build(refusedBff.layer);
    const refusedCheck = (subject: string, options: typeof subjects) =>
      checkWhySearch({ ...query, subject }, undefined, options).pipe(Effect.provideContext(refusedServices));
    expect(yield* refusedCheck('20000000-0000-4000-8000-000000000099', subjects)).toEqual({ state: 'invalid' });
    expect(yield* refusedCheck(personId, { state: 'unavailable' })).toEqual({ state: 'unavailable' });
    expect(yield* refusedCheck(personId, { state: 'hidden' })).toEqual({ state: 'forbidden' });
    expect(refusedBff.requests).toEqual([]);
  }),
);

test('a subject-question 403 clears the selection and keeps the picker hidden until a fresh page admission', () => {
  const previous = { draft: query, result: { state: 'idle' as const }, subjectsDenied: false };
  const refused = completeWhyCheck(previous, { ...query, subject: personId }, { state: 'forbidden' });
  expect(refused.draft.subject).toBe('');
  expect(refused.subjectsDenied).toBe(true);
  renderCopy(
    <WhyView
      draft={refused.draft}
      onCheck={noop}
      onRetry={noop}
      pending={false}
      result={refused.result}
      subjects={hiddenWhySubjects}
    />,
  );
  expect(document.querySelector(pickerSelector)).toBeNull();
  expect(screen.getAllByRole('combobox')).toHaveLength(1);
  expect(completeWhyCheck(refused, query, whyDecisionView(response(), query)).subjectsDenied).toBe(true);
  expect(completeWhyCheck(previous, query, { state: 'forbidden' }).subjectsDenied).toBe(false);
});

test('does not merge people from different list revisions or retain names after a denial', () => {
  const previous = {
    nextCursor: 'next',
    people: [{ label: 'Old member', value: personId }],
    revision: 'r1',
    state: 'ready' as const,
  };
  const next = {
    nextCursor: null,
    people: [{ label: 'New member', value: '20000000-0000-4000-8000-000000000002' }],
    revision: 'r2',
    state: 'ready' as const,
  };
  expect(mergeWhySubjects(previous, next)).toEqual(next);
  expect(mergeWhySubjects(previous, { state: 'hidden' })).toEqual({ state: 'hidden' });
  expect(mergeWhySubjects(previous, { ...next, revision: 'r1' })).toMatchObject({
    people: [...previous.people, ...next.people],
  });
});

/** The Why view as a person sees it for a given picker state, reporting checks to `check`. */
const checkingView = (check: (draft: WhySearchDraft) => void, options: WhySubjectOptions) => (
  <WhyView draft={query} onCheck={check} onRetry={noop} pending={false} result={{ state: 'idle' }} subjects={options} />
);

it.effect('a picked person a new people list no longer offers must be chosen again before a check', () =>
  Effect.gen(function* withdrawnSubject() {
    const bff = whyBff({ listAccessPeople: () => Effect.succeed(peopleResponse()) });
    const subjects = yield* loadWhySubjects().pipe(Effect.provideContext(yield* Layer.build(bff.layer)));
    const check = rstest.fn<(draft: WhySearchDraft) => void>();
    const view = (options: WhySubjectOptions) => checkingView(check, options);
    const rendered = renderCopy(view(subjects));
    const user = userEvent.setup();
    const picker = control(pickerSelector);
    picker.focus();
    yield* Effect.promise(() => user.keyboard('{ArrowDown}{ArrowDown}{Enter}'));
    expect(picker.getAttribute('aria-expanded')).toBe('false');
    rendered.rerender(
      view({
        nextCursor: null,
        people: [{ label: 'Grace Hopper', value: '20000000-0000-4000-8000-000000000002' }],
        revision: 'r2',
        state: 'ready',
      }),
    );
    yield* Effect.promise(() => user.click(submit()));
    yield* Effect.promise(() => waitFor(() => expect(picker.getAttribute('aria-invalid')).toBe('true')));
    expect(check).not.toHaveBeenCalled();
  }),
);
it.effect('refuses a picked person once the picker is unavailable and lets the person check their own access', () =>
  Effect.gen(function* unavailablePicker() {
    const check = rstest.fn<(draft: WhySearchDraft) => void>();
    const subjects = {
      nextCursor: 'next',
      people: [{ label: 'Ada Lovelace', value: '20000000-0000-4000-8000-000000000001' }],
      revision: 'r1',
      state: 'ready',
    } as const;
    const view = (options: WhySubjectOptions) => checkingView(check, options);
    const rendered = renderCopy(view(subjects));
    const user = userEvent.setup();
    const picker = control(pickerSelector);
    picker.focus();
    yield* Effect.promise(() => user.keyboard('{ArrowDown}{ArrowDown}{Enter}'));
    rendered.rerender(view({ state: 'unavailable' }));

    yield* Effect.promise(() => user.click(submit()));
    expect(check).not.toHaveBeenCalled();
    yield* Effect.promise(() =>
      user.click(control('fieldset > div > button[type="button"]:not([role="combobox"]):not([disabled])')),
    );

    yield* Effect.promise(() => user.click(submit()));
    expect(check).toHaveBeenCalledWith({ ...query, subject: '' });
  }),
);

it.effect('Check without a capability key asks for one and keeps the previous result', () =>
  Effect.gen(function* missingCapability() {
    const check = rstest.fn<(draft: WhySearchDraft) => void>();
    renderCopy(
      <WhyView
        draft={{ ...query, capabilityKey: '' }}
        onCheck={check}
        onRetry={noop}
        pending={false}
        result={whyDecisionView(response(), query)}
      />,
    );
    const user = userEvent.setup();
    const capabilityKey = control('#why-capabilityKey');
    yield* Effect.promise(() => user.type(capabilityKey, '   '));
    yield* Effect.promise(() => user.click(submit()));
    yield* Effect.promise(() => waitFor(() => expect(capabilityKey.getAttribute('aria-invalid')).toBe('true')));

    expect(check).not.toHaveBeenCalled();
    yield* Effect.promise(() => user.type(capabilityKey, 'commerce.order.order.read'));
    yield* Effect.promise(() => user.click(submit()));
    expect(check).toHaveBeenCalledWith(query);
  }),
);
