import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DateTime, Effect, Predicate, Schema } from 'effect';
import { afterEach, expect, it, rstest, test } from 'effect-rstest';
import type { ReactNode } from 'react';

import cs from '../../locales/cs/shell.json';
import en from '../../locales/en/shell.json';
import {
  AccessAdminConflictProblemSchema,
  AccessAdminForbiddenProblemSchema,
  AccessAdminUnavailableProblemSchema,
  AccessPeopleMutationResponseSchema,
  ListAccessPeopleOptionsResponseSchema,
  ListAccessPeopleResponseSchema,
} from '../../shared/access-admin-api.ts';
import { loadPeopleData } from '../../src/routes/[lang]/access/people/people-page-model.ts';
import type { PeopleReadPort, PeopleSnapshot } from '../../src/routes/[lang]/access/people/people-page-model.ts';
import { submitPeopleCommand } from '../../src/routes/access-admin/people/people-commands.ts';
import type { PeopleMutationPort } from '../../src/routes/access-admin/people/people-commands.ts';
import { toPeopleViewModel } from '../../src/routes/access-admin/people/people-presentation.ts';
import { PeopleView } from '../../src/routes/access-admin/people/people-view.tsx';
import type { PeopleCommand } from '../../src/routes/access-admin/people/people-view-model.ts';
import { ShellI18n, shellLocaleCopy } from '../support/shell-i18n.tsx';
import type { ShellLanguage } from '../support/shell-i18n.tsx';
import { authenticatedShellFixture } from './routes/authenticated-shell-fixture.ts';

/** The language a test selects before rendering. */
interface SelectedLanguage {
  current: ShellLanguage;
}
const locale: SelectedLanguage = { current: 'en' };
const copies = { cs: shellLocaleCopy('cs'), en: shellLocaleCopy('en') };
/** The Shell's real i18n context, in whichever language the test selected before rendering. */
const ShellCopy = ({ children }: { readonly children: ReactNode }) => (
  <ShellI18n translations={copies[locale.current]}>{children}</ShellI18n>
);
const flatten = (node: typeof Schema.Json.Type, prefix = ''): [string, string][] => {
  if (Predicate.isString(node)) {
    return [[prefix, node]];
  }
  if (!Schema.is(Schema.JsonObject)(node)) {
    return [];
  }
  return Object.entries(node).flatMap(([key, value]) => flatten(value, prefix.length === 0 ? key : `${prefix}.${key}`));
};
const english = new Map(flatten(en));
const czech = new Map(flatten(cs));
const translate = (key: string, values?: Record<string, string | number>) => {
  let label = (locale.current === 'cs' ? czech : english).get(key) ?? key;
  for (const [name, value] of Object.entries(values ?? {})) {
    label = label.replaceAll(`{{${name}}}`, String(value));
  }
  return label;
};

const personId = '00000000-0000-4000-8000-000000000001';
const managerId = '00000000-0000-4000-8000-000000000002';
const companyId = '00000000-0000-4000-8000-000000000003';
const roleId = '00000000-0000-4000-8000-000000000004';
const roleRevisionId = '00000000-0000-4000-8000-000000000005';
const assignmentId = '00000000-0000-4000-8000-000000000006';
const delegationId = '00000000-0000-4000-8000-000000000007';
const teamId = '00000000-0000-4000-8000-000000000008';
const company = { kind: 'company', legalEntityId: companyId };
const revision = 'people-revision-1';
const capability = 'commerce.order.order.confirm';
const from = '2026-10-01T00:00:00.000Z';
const until = '2026-12-01T10:00:00.000Z';

const fixture = () => {
  const people = Schema.decodeUnknownSync(ListAccessPeopleResponseSchema)({
    items: [
      {
        assignments: [
          {
            incarnationId: assignmentId,
            principalId: personId,
            roleId,
            roleName: 'Buyer',
            scope: company,
            status: 'active',
            validFrom: from,
            validUntil: until,
          },
        ],
        delegations: [
          {
            amountCeiling: { currency: 'CZK', limitMinor: 500_000 },
            capabilityKeys: [capability],
            delegationId,
            managerId,
            people: [personId],
            roleIds: [roleId],
            scope: company,
            status: 'active',
            validFrom: from,
            validUntil: until,
          },
        ],
        displayName: 'Ada Lovelace',
        memberships: [{ kind: 'owner', scope: company, status: 'suspended', validFrom: from, validUntil: null }],
        ownership: { administersScopes: [company], soleAdministratorScopes: [company] },
        principalId: personId,
        suspended: true,
        teams: [{ name: 'Purchasing', scope: company, teamId }],
      },
    ],
    nextCursor: null,
    revision,
  });
  const choice = {
    canTakeOwnershipOfScopes: [],
    displayName: 'Ada Lovelace',
    memberOfScopes: [company],
    principalId: personId,
    soleAdministratorScopes: [company],
  };
  const options = Schema.decodeUnknownSync(ListAccessPeopleOptionsResponseSchema)({
    capabilities: [
      {
        capabilityKey: capability,
        hasAmountInput: true,
        moduleKey: 'commerce.order',
        risk: 'sensitive',
        withinGrantorAuthority: true,
      },
    ],
    managers: [{ ...choice, displayName: 'Grace Hopper', principalId: managerId }],
    people: [choice, { ...choice, displayName: 'Grace Hopper', principalId: managerId }],
    revision,
    roles: [
      {
        capabilityKeys: [capability],
        latestRevisionId: roleRevisionId,
        name: 'Buyer',
        risk: 'sensitive',
        roleId,
        scope: company,
      },
    ],
    scopes: [{ label: 'Alpha s.r.o.', scope: company }],
    teams: [{ name: 'Purchasing', scope: company, teamId }],
    writeAvailability: {
      canAssign: true,
      canDelegate: true,
      canManageTeams: true,
      canRevokeDelegation: true,
      canTransferOwnership: false,
      canUnassign: true,
    },
  });
  const snapshot: PeopleSnapshot = {
    options: Schema.encodeSync(ListAccessPeopleOptionsResponseSchema)(options),
    people: Schema.encodeSync(ListAccessPeopleResponseSchema)(people),
  };
  return { options, people, snapshot };
};

const model = (snapshot = fixture().snapshot) =>
  toPeopleViewModel(snapshot, { locale: locale.current, tenant: 'Tenant', unknown: 'Unknown' });
const readPort = (): PeopleReadPort => {
  const data = fixture();
  return { list: () => Effect.succeed(data.people), options: () => Effect.succeed(data.options) };
};
const mutationPort = () => {
  const response = Schema.decodeUnknownSync(AccessPeopleMutationResponseSchema)({ revision: 'people-revision-2' });
  return {
    assign: rstest.fn<PeopleMutationPort['assign']>(() => Effect.succeed(response)),
    delegate: rstest.fn<PeopleMutationPort['delegate']>(() => Effect.succeed(response)),
    revokeAssignment: rstest.fn<PeopleMutationPort['revokeAssignment']>(() => Effect.succeed(response)),
    revokeDelegation: rstest.fn<PeopleMutationPort['revokeDelegation']>(() => Effect.succeed(response)),
    team: rstest.fn<PeopleMutationPort['team']>(() => Effect.succeed(response)),
  };
};
const commandInput = (command: PeopleCommand, snapshot = fixture().snapshot) => ({
  command,
  expectedRevision: revision,
  options: { idempotencyKey: 'people-ui-test' },
  reason: 'User confirmed the named change',
  snapshot,
});
const renderPeople = (snapshot = fixture().snapshot) => {
  const callbacks = {
    onCommand: rstest.fn<(command: PeopleCommand, revision: string) => void>(),
    onNextPage: rstest.fn<() => void>(),
    onRefresh: rstest.fn<() => void>(),
  };
  const rendered = render(<PeopleView feedback="idle" model={model(snapshot)} {...callbacks} />, {
    wrapper: ShellCopy,
  });
  return { ...rendered, ...callbacks };
};

afterEach(() => {
  cleanup();
  locale.current = 'en';
  rstest.clearAllMocks();
});

it.effect('tenant-only administration reads data without a selected company', () =>
  Effect.gen(function* tenantOnly() {
    const { selectedLegalEntityId: _ignored, ...shell } = authenticatedShellFixture();
    const list = rstest.fn<PeopleReadPort['list']>(readPort().list);
    const result = yield* loadPeopleData({ ...shell, contextState: 'selection_required' }, {}, undefined, {
      ...readPort(),
      list,
    });
    expect(result.state).toBe('ready');
    expect(list).toHaveBeenCalledWith({ limit: 50 }, {});
    if (result.state === 'ready') {
      expect(result.snapshot.people.items[0]?.assignments[0]?.validUntil).toBe(until);
    }
  }),
);

it.effect('anonymous sessions never call the people directory', () =>
  Effect.gen(function* anonymous() {
    const list = rstest.fn<PeopleReadPort['list']>(readPort().list);
    const result = yield* loadPeopleData({ state: 'anonymous' }, {}, undefined, { ...readPort(), list });
    expect(result.state).toBe('unauthenticated');
    expect(list).not.toHaveBeenCalled();
  }),
);

it.effect('read denial and a retryable outage remain distinct and expose no people', () =>
  Effect.gen(function* readFailures() {
    const forbidden = Schema.decodeUnknownSync(AccessAdminForbiddenProblemSchema)({
      _tag: 'AccessAdminForbidden',
      detail: 'Denied',
      status: 403,
      title: 'Forbidden',
      type: 'about:blank',
    });
    const unavailable = Schema.decodeUnknownSync(AccessAdminUnavailableProblemSchema)({
      _tag: 'AccessAdminUnavailable',
      detail: 'Retry',
      retryable: true,
      status: 503,
      title: 'Unavailable',
      type: 'about:blank',
    });
    for (const [failure, expected] of [
      [forbidden, 'forbidden'],
      [unavailable, 'unavailable'],
    ] as const) {
      const result = yield* loadPeopleData(authenticatedShellFixture(), {}, undefined, {
        ...readPort(),
        list: () => Effect.fail(failure),
      });
      expect(result.state).toBe(expected);
      expect('snapshot' in result).toBe(false);
    }
  }),
);

it.effect('mismatched list and choice revisions cannot become an editable snapshot', () =>
  Effect.gen(function* mismatchedRevisions() {
    const options = Schema.decodeUnknownSync(ListAccessPeopleOptionsResponseSchema)({
      ...fixture().snapshot.options,
      revision: 'changed',
    });
    const result = yield* loadPeopleData(authenticatedShellFixture(), {}, undefined, {
      ...readPort(),
      options: () => Effect.succeed(options),
    });
    expect(result.state).toBe('conflict');
    expect('snapshot' in result).toBe(false);
  }),
);

test('shows suspended memberships independently from live role assignments and fixed delegation bounds', () => {
  renderPeople();
  expect(screen.getAllByText('Suspended')).toHaveLength(2);
  expect(screen.getByText(translate('shell.accessAdmin.people.membershipHelp'))).toBeTruthy();
  expect(screen.getByText('Grace Hopper')).toBeTruthy();
  expect(screen.getByText(capability)).toBeTruthy();
  expect(screen.getAllByText(/Alpha s.r.o./u).length).toBeGreaterThan(0);
  expect(screen.getByText(translate('shell.accessAdmin.people.lastOwnerTransfer'))).toBeTruthy();
  expect(screen.getByText(translate('shell.accessAdmin.people.transferUnavailable'))).toBeTruthy();
  expect(screen.queryByRole('button', { name: /agent/iu })).toBeNull();
});

it.effect('removing a role requires an explicit confirmation that preserves membership', () =>
  Effect.gen(function* removalDialog() {
    const view = renderPeople();
    fireEvent.click(
      screen.getByRole('button', {
        name: translate('shell.accessAdmin.accessible.removeRoleNamed', { person: 'Ada Lovelace', role: 'Buyer' }),
      }),
    );
    expect(view.onCommand).not.toHaveBeenCalled();
    const dialog = yield* Effect.promise(() => screen.findByRole('dialog'));
    expect(within(dialog).getByText(translate('shell.accessAdmin.people.membershipHelp'))).toBeTruthy();
    expect(within(dialog).getByText(translate('shell.accessAdmin.people.lastOwnerTransfer'))).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(view.onCommand).toHaveBeenCalledWith({ assignmentId, kind: 'remove-role' }, revision);
  }),
);

it.effect('cancel and stale-preview controls never submit a removal', () =>
  Effect.gen(function* staleDialog() {
    const view = renderPeople();
    const removalName = translate('shell.accessAdmin.accessible.removeRoleNamed', {
      person: 'Ada Lovelace',
      role: 'Buyer',
    });
    fireEvent.click(screen.getByRole('button', { name: removalName }));
    const dialog = yield* Effect.promise(() => screen.findByRole('dialog'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(view.onCommand).not.toHaveBeenCalled();
    const removeAgain = yield* Effect.promise(() => screen.findByRole('button', { name: removalName }));
    fireEvent.click(removeAgain);
    yield* Effect.promise(() => screen.findByRole('dialog'));
    view.rerender(
      <PeopleView
        feedback="idle"
        model={{ ...model(), revision: 'changed' }}
        {...{ onCommand: view.onCommand, onNextPage: view.onNextPage, onRefresh: view.onRefresh }}
      />,
    );
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm' }).hasAttribute('disabled')).toBe(
      true,
    );
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm' }));
    expect(view.onCommand).not.toHaveBeenCalled();
  }),
);

test('unavailable writers leave role, team and delegation mutation affordances disabled', () => {
  const { snapshot } = fixture();
  renderPeople({
    ...snapshot,
    options: {
      ...snapshot.options,
      writeAvailability: {
        canAssign: false,
        canDelegate: false,
        canManageTeams: false,
        canRevokeDelegation: false,
        canTransferOwnership: false,
        canUnassign: false,
      },
    },
  });
  expect(screen.getByText(translate('shell.accessAdmin.people.previewOnly'))).toBeTruthy();
  for (const label of [
    translate('shell.accessAdmin.accessible.removeRoleNamed', { person: 'Ada Lovelace', role: 'Buyer' }),
    translate('shell.accessAdmin.people.teamRemove'),
    translate('shell.accessAdmin.people.delegationRevoke'),
  ]) {
    expect(screen.getByRole('button', { name: label }).hasAttribute('disabled')).toBe(true);
  }
});

it.effect('assignment submits only the chosen scope, pinned revision and expiry to the typed client', () =>
  Effect.gen(function* assignment() {
    const port = mutationPort();
    const result = yield* submitPeopleCommand(
      commandInput({ expiryInput: until, kind: 'assign', personId, roleId, scopeId: companyId }),
      port,
    );
    expect(result).toBe('saved');
    const [payload, options] = port.assign.mock.calls[0] ?? [];
    expect(payload?.expectedRoleRevisionId).toBe(roleRevisionId);
    expect(payload?.expectedRevision).toBe(revision);
    expect(payload?.scope).toEqual(company);
    expect(payload?.validUntil === undefined ? undefined : DateTime.formatIso(payload.validUntil)).toBe(until);
    expect(options).toEqual({ idempotencyKey: 'people-ui-test' });
    expect(payload).not.toHaveProperty('tenantId');
    expect(payload).not.toHaveProperty('isAdministrator');
  }),
);

it.effect('role removal references the immutable assignment, never a membership', () =>
  Effect.gen(function* roleRemoval() {
    const port = mutationPort();
    yield* submitPeopleCommand(commandInput({ assignmentId, kind: 'remove-role' }), port);
    expect(port.revokeAssignment.mock.calls[0]?.[0]).toEqual({
      expectedRevision: revision,
      incarnationId: assignmentId,
      reason: 'User confirmed the named change',
    });
    expect(port.team).not.toHaveBeenCalled();
  }),
);

it.effect('unknown role choices and stale snapshots never reach mutation clients', () =>
  Effect.gen(function* staleChoices() {
    const port = mutationPort();
    const command: PeopleCommand = {
      expiryInput: until,
      kind: 'assign',
      personId,
      roleId: 'unknown',
      scopeId: companyId,
    };
    expect(yield* submitPeopleCommand(commandInput(command), port)).toBe('invalid');
    expect(yield* submitPeopleCommand({ ...commandInput(command), expectedRevision: 'stale' }, port)).toBe('conflict');
    expect(port.assign).not.toHaveBeenCalled();
  }),
);

it.effect('delegation requires named allowed choices and expiry, never arbitrary keys', () =>
  Effect.gen(function* delegation() {
    const port = mutationPort();
    const command: PeopleCommand = {
      amountMinor: '500000',
      capabilities: [capability],
      currency: 'CZK',
      expiryInput: until,
      kind: 'delegate',
      managerId,
      people: [personId],
      roles: [roleId],
      scopeId: companyId,
    };
    expect(yield* submitPeopleCommand(commandInput(command), port)).toBe('saved');
    expect(port.delegate.mock.calls[0]?.[0].amountCeiling).toEqual({ currency: 'CZK', limitMinor: 500_000 });
    expect(
      yield* submitPeopleCommand(commandInput({ ...command, capabilities: ['arbitrary.capability.grant'] }), port),
    ).toBe('invalid');
    expect(yield* submitPeopleCommand(commandInput({ ...command, expiryInput: '' }), port)).toBe('invalid');
    expect(yield* submitPeopleCommand(commandInput({ ...command, amountMinor: '9007199254740993' }), port)).toBe(
      'invalid',
    );
    expect(port.delegate).toHaveBeenCalledTimes(1);
  }),
);

it.effect('mutation conflicts, denials and outages preserve distinct recoverable outcomes', () =>
  Effect.gen(function* mutationFailures() {
    const failures = [
      [
        Schema.decodeUnknownSync(AccessAdminConflictProblemSchema)({
          _tag: 'AccessAdminConflict',
          detail: 'Changed',
          status: 409,
          title: 'Conflict',
          type: 'about:blank',
        }),
        'conflict',
      ],
      [
        Schema.decodeUnknownSync(AccessAdminForbiddenProblemSchema)({
          _tag: 'AccessAdminForbidden',
          detail: 'Denied',
          status: 403,
          title: 'Forbidden',
          type: 'about:blank',
        }),
        'forbidden',
      ],
      [
        Schema.decodeUnknownSync(AccessAdminUnavailableProblemSchema)({
          _tag: 'AccessAdminUnavailable',
          detail: 'Retry',
          retryable: true,
          status: 503,
          title: 'Unavailable',
          type: 'about:blank',
        }),
        'unavailable',
      ],
    ] as const;
    for (const [failure, expected] of failures) {
      const port = mutationPort();
      port.revokeAssignment.mockReturnValue(Effect.fail(failure));
      const outcome = yield* submitPeopleCommand(commandInput({ assignmentId, kind: 'remove-role' }), port);
      expect(outcome).toBe(expected);
      expect(port.revokeAssignment).toHaveBeenCalledTimes(1);
    }
  }),
);

it.effect('invalid server response is unavailable, not an invalid form', () =>
  Effect.gen(function* responseDecoding() {
    const port = mutationPort();
    port.revokeAssignment.mockReturnValue(Schema.decodeUnknownEffect(AccessPeopleMutationResponseSchema)({}));
    expect(yield* submitPeopleCommand(commandInput({ assignmentId, kind: 'remove-role' }), port)).toBe('unavailable');
  }),
);

it.effect('team changes carry a person and team, not a membership removal', () =>
  Effect.gen(function* teamChange() {
    const port = mutationPort();
    expect(yield* submitPeopleCommand(commandInput({ action: 'leave', kind: 'team', personId, teamId }), port)).toBe(
      'saved',
    );
    expect(port.team.mock.calls[0]?.[0]).toEqual({
      action: 'leave',
      expectedRevision: revision,
      principalId: personId,
      teamId,
    });
    expect(port.revokeAssignment).not.toHaveBeenCalled();
  }),
);

it.effect('the client does not submit invalid expiry or revoked assignment incarnations', () =>
  Effect.gen(function* invalidDrafts() {
    const port = mutationPort();
    expect(
      yield* submitPeopleCommand(
        commandInput({ expiryInput: 'not-a-date', kind: 'assign', personId, roleId, scopeId: companyId }),
        port,
      ),
    ).toBe('invalid');
    const { snapshot } = fixture();
    const ended = {
      ...snapshot,
      people: {
        ...snapshot.people,
        items: snapshot.people.items.map((person) => ({
          ...person,
          assignments: person.assignments.map((assignment) => ({ ...assignment, status: 'revoked' as const })),
        })),
      },
    };
    expect(yield* submitPeopleCommand(commandInput({ assignmentId, kind: 'remove-role' }, ended), port)).toBe(
      'invalid',
    );
    expect(port.assign).not.toHaveBeenCalled();
    expect(port.revokeAssignment).not.toHaveBeenCalled();
  }),
);

it.effect('busy confirmation never emits a duplicate command', () =>
  Effect.gen(function* busyConfirmation() {
    const view = renderPeople();
    fireEvent.click(
      screen.getByRole('button', {
        name: translate('shell.accessAdmin.accessible.removeRoleNamed', { person: 'Ada Lovelace', role: 'Buyer' }),
      }),
    );
    const dialog = yield* Effect.promise(() => screen.findByRole('dialog'));
    view.rerender(
      <PeopleView
        feedback="saving"
        model={model()}
        {...{ onCommand: view.onCommand, onNextPage: view.onNextPage, onRefresh: view.onRefresh }}
      />,
    );
    const confirm = within(dialog).getByRole('button', { name: 'Confirm' });
    expect(confirm.hasAttribute('disabled')).toBe(true);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(view.onCommand).not.toHaveBeenCalled();
  }),
);

it.effect('the role form previews the exact selected person, company, role and local expiry before submission', () =>
  Effect.gen(function* assignmentForm() {
    const view = renderPeople();
    fireEvent.click(screen.getByRole('combobox', { name: translate('shell.accessAdmin.people.scope') }));
    fireEvent.click(yield* Effect.promise(() => screen.findByRole('option', { name: 'Alpha s.r.o.' })));
    fireEvent.click(
      yield* Effect.promise(() =>
        screen.findByRole('combobox', { name: translate('shell.accessAdmin.people.person') }),
      ),
    );
    fireEvent.click(yield* Effect.promise(() => screen.findByRole('option', { name: 'Ada Lovelace' })));
    fireEvent.click(screen.getByRole('combobox', { name: translate('shell.accessAdmin.people.role') }));
    fireEvent.click(yield* Effect.promise(() => screen.findByRole('option', { name: 'Buyer' })));
    const form = screen.getByRole('form', { name: translate('shell.accessAdmin.people.assignRole') });
    fireEvent.change(within(form).getByLabelText(translate('shell.accessAdmin.people.endDate')), {
      target: { value: '2026-12-01T10:00' },
    });
    const submit = within(form).getByRole('button', { name: translate('shell.accessAdmin.people.assignRole') });
    yield* Effect.promise(() => waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false)));
    expect(within(form).getByLabelText(translate('shell.accessAdmin.people.endDate'))).toHaveProperty(
      'validity.valid',
      true,
    );
    fireEvent.click(submit);
    const dialog = yield* Effect.promise(() => screen.findByRole('dialog'));
    expect(within(dialog).getByText('Alpha s.r.o.')).toBeTruthy();
    expect(within(dialog).getByText('Ada Lovelace')).toBeTruthy();
    expect(within(dialog).getByText('Buyer')).toBeTruthy();
    expect(within(dialog).getByText('2026-12-01T10:00')).toBeTruthy();
    expect(view.onCommand).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(view.onCommand).toHaveBeenCalledWith(
      { expiryInput: '2026-12-01T10:00', kind: 'assign', personId, roleId, scopeId: companyId },
      revision,
    );
  }),
);

test('a delegated assignment keeps its frozen limits visible after the delegation disappears', () => {
  const { snapshot } = fixture();
  const people = Schema.decodeUnknownSync(ListAccessPeopleResponseSchema)({
    ...snapshot.people,
    items: snapshot.people.items.map((person) => ({
      ...person,
      assignments: person.assignments.map((assignment) => ({
        ...assignment,
        delegated: {
          amountCeiling: { currency: 'CZK', limitMinor: 50_000 },
          capabilityKeys: [capability],
          delegationId,
          until,
        },
      })),
      delegations: [],
      memberships: person.memberships.map((membership) => ({ ...membership, status: 'active' })),
    })),
  });
  renderPeople({ ...snapshot, people: Schema.encodeSync(ListAccessPeopleResponseSchema)(people) });
  expect(screen.getByText('Suspended')).toBeTruthy();
  expect(screen.getByText(translate('shell.accessAdmin.people.delegationCeiling'))).toBeTruthy();
  expect(screen.getByText(capability)).toBeTruthy();
  expect(screen.getByText('50,000 CZK')).toBeTruthy();
  expect(screen.queryByRole('button', { name: translate('shell.accessAdmin.people.delegationRevoke') })).toBeNull();
});

/** Opens the delegation form of the company scope with every choice and the end date filled in. */
const fillDelegation = Effect.fn('fillDelegation')(function* fillDelegation() {
  fireEvent.click(screen.getByRole('combobox', { name: translate('shell.accessAdmin.people.scope') }));
  fireEvent.click(yield* Effect.promise(() => screen.findByRole('option', { name: 'Alpha s.r.o.' })));
  const form = yield* Effect.promise(() =>
    screen.findByRole('form', { name: translate('shell.accessAdmin.people.delegationCreate') }),
  );
  const field = (key: string) =>
    within(form).getByLabelText(translate(`shell.accessAdmin.people.${key}`), { exact: false });
  const choice = (key: string) =>
    within(form).getByRole('combobox', { name: translate(`shell.accessAdmin.people.${key}`) });
  for (const [label, option] of [
    ['delegatedManager', 'Grace Hopper'],
    ['delegationPeople', 'Ada Lovelace'],
    ['delegationRoles', 'Buyer'],
    ['permissions', capability],
  ] as const) {
    fireEvent.click(choice(label));
    fireEvent.click(yield* Effect.promise(() => screen.findByRole('option', { name: option })));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  }
  fireEvent.change(field('endDate'), { target: { value: '2026-12-01T10:00' } });
  const submit = within(form).getByRole('button', { name: translate('shell.accessAdmin.common.preview') });
  yield* Effect.promise(() => waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false)));
  return { choice, field, form, submit };
});

it.effect(
  'the delegation form rejects a negative, fractional or malformed amount and a malformed currency before its preview',
  () =>
    Effect.gen(function* delegationLimits() {
      renderPeople();
      const { field, form, submit } = yield* fillDelegation();
      expect(field('amountMinor').getAttribute('type')).toBe('text');
      for (const [amount, currency, invalid, message] of [
        ['-', '', 'amountMinor', 'invalidAmount'],
        ['-1', 'CZK', 'amountMinor', 'invalidAmount'],
        ['1.5', 'CZK', 'amountMinor', 'invalidAmount'],
        ['1e3', 'CZK', 'amountMinor', 'invalidAmount'],
        ['500', 'czk', 'currency', 'invalidCurrency'],
        ['500', '', 'currency', 'invalidCurrency'],
      ] as const) {
        fireEvent.change(field('amountMinor'), { target: { value: amount } });
        fireEvent.change(field('currency'), { target: { value: currency } });
        fireEvent.click(submit);
        yield* Effect.promise(() => waitFor(() => expect(field(invalid).getAttribute('aria-invalid')).toBe('true')));
        expect(within(form).getByText(translate(`shell.accessAdmin.people.${message}`))).toBeTruthy();
        expect(screen.queryByRole('dialog')).toBeNull();
      }
      fireEvent.change(field('currency'), { target: { value: 'CZK' } });
      fireEvent.click(submit);
      const dialog = yield* Effect.promise(() => screen.findByRole('dialog'));
      expect(within(dialog).getByText('500 CZK')).toBeTruthy();
    }),
);

it.effect('a blank amount previews a delegation without an amount limit', () =>
  Effect.gen(function* blankAmount() {
    renderPeople();
    const { submit } = yield* fillDelegation();
    fireEvent.click(submit);
    const dialog = yield* Effect.promise(() => screen.findByRole('dialog'));
    expect(within(dialog).getByText(translate('shell.accessAdmin.people.noAmountLimit'))).toBeTruthy();
  }),
);

it.effect('a refresh that withdraws a picked person or role asks for that choice again before any preview', () =>
  Effect.gen(function* withdrawnChoices() {
    const rendered = renderPeople();
    const callbacks = { onCommand: rendered.onCommand, onNextPage: rendered.onNextPage, onRefresh: rendered.onRefresh };
    const { choice, submit } = yield* fillDelegation();
    const { options, snapshot } = fixture();
    const refreshed = Schema.decodeUnknownSync(ListAccessPeopleOptionsResponseSchema)({
      ...snapshot.options,
      people: snapshot.options.people.filter((person) => person.principalId !== personId),
      roles: [],
    });
    expect(options.roles).toHaveLength(1);
    rendered.rerender(
      <PeopleView
        feedback="idle"
        model={model({ ...snapshot, options: Schema.encodeSync(ListAccessPeopleOptionsResponseSchema)(refreshed) })}
        {...callbacks}
      />,
    );
    fireEvent.click(submit);
    for (const label of ['delegationPeople', 'delegationRoles']) {
      yield* Effect.promise(() => waitFor(() => expect(choice(label).getAttribute('aria-invalid')).toBe('true')));
    }
    expect(choice('permissions').getAttribute('aria-invalid')).toBeNull();
    expect(screen.getAllByText(translate('shell.accessAdmin.people.choiceWithdrawn'))).toHaveLength(2);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(rendered.onCommand).not.toHaveBeenCalled();
  }),
);

const withProvenance = () => {
  const { snapshot } = fixture();
  const [person] = snapshot.people.items;
  const [assignment] = person?.assignments ?? [];
  if (person === undefined || assignment === undefined) {
    throw new Error('The fixture has no assignment');
  }
  const recorded = {
    authMethod: 'system' as const,
    executorKind: 'system' as const,
    executorPrincipalId: managerId,
    recordedAt: from,
    requesterPrincipalId: personId,
    sourceModuleKey: 'commerce.order',
    state: 'recorded' as const,
  };
  return {
    ...snapshot,
    people: {
      ...snapshot.people,
      items: [
        {
          ...person,
          assignments: [
            {
              ...assignment,
              provenance: {
                attributedToPrincipalId: personId,
                created: recorded,
                ended: { state: 'unknown' as const },
              },
            },
          ],
        },
      ],
    },
  };
};

test('shows who changed a row beside who it is attributed to and who asked, only when it is disclosed', () => {
  renderPeople();
  expect(screen.queryByText(translate('shell.accessAdmin.people.provenance.title'))).toBeNull();
  cleanup();

  renderPeople(withProvenance());
  expect(screen.getByText(translate('shell.accessAdmin.people.provenance.title'))).toBeTruthy();
  expect(screen.getByText(translate('shell.accessAdmin.people.provenance.requester'))).toBeTruthy();
  expect(screen.getByText(translate('shell.accessAdmin.people.provenance.created'))).toBeTruthy();
  expect(screen.getByText(translate('shell.accessAdmin.people.provenance.unknown'))).toBeTruthy();
  expect(screen.getByText(translate('shell.accessAdmin.people.provenance.evidenceOnly'))).toBeTruthy();
  expect(screen.getByText('commerce.order')).toBeTruthy();
});

test('English and Czech presentation use real locale keys without untranslated output', () => {
  for (const language of ['en', 'cs'] as const) {
    locale.current = language;
    const rendered = renderPeople();
    expect(screen.getByRole('region', { name: translate('shell.accessAdmin.people.title') })).toBeTruthy();
    expect(rendered.container.textContent).not.toContain('shell.accessAdmin');
    cleanup();
  }
});
