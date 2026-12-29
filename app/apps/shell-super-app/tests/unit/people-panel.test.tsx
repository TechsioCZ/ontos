// @rstest-environment happy-dom
import { acted, waitUntil } from '@app/admin-ui/testing/module-ui';
import { moduleChangeEvent } from '@app/shared-contracts/page-data';
import { browserNetwork, networkIdle, pinTestDocument, serveApi } from '@app/shared-contracts/testing/http-double';
import { HttpApi, HttpApiGroup } from '@modern-js/bff-effect/effect-client';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Effect, Layer, Schema } from 'effect';
import { afterEach, beforeEach, expect, it } from 'effect-rstest';
import type { ReactElement } from 'react';

import {
  accessAdminPeopleGroup,
  AccessPeopleMutationResponseSchema,
  ListAccessPeopleOptionsResponseSchema,
  ListAccessPeopleResponseSchema,
} from '../../shared/access-admin-api.ts';
import type { AssignAccessRolePayload, ListAccessPeoplePayload } from '../../shared/access-admin-api.ts';
import { ShellAuthenticationApi, shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import {
  InvitePeopleResponseSchema,
  PeopleListResponseSchema,
  SetPeopleCompanyMembershipResponseSchema,
} from '../../shared/people-api.ts';
import type {
  InvitePeopleRequest,
  PeopleListRequest,
  SetPeopleCompanyMembershipRequest,
} from '../../shared/people-api.ts';
import { InvitePersonButton } from '../../src/routes/people/invite-person-button.tsx';
import { PeoplePanel } from '../../src/routes/people/people-panel.tsx';
import type { PeopleAccessView, PendingPeopleChange } from '../../src/routes/people/people-model.ts';
import { shellLocaleCopy } from '../support/shell-i18n.tsx';
import { makeShellRouter, renderShellRoute } from '../support/shell-router.tsx';

const messages = shellLocaleCopy('cs');
const render = (element: ReactElement) =>
  renderShellRoute(
    makeShellRouter({ page: { component: () => element, path: 'people' }, url: '/cs/people' }),
    messages,
  );

const saveControl = {
  name: (name: string, element: Element) => name.length > 0 && element.matches('[data-save-state] > button'),
};
const tenantId = '00000000-0000-4000-8000-000000000001';
const companyId = '00000000-0000-4000-8000-000000000002';
const principalId = '00000000-0000-4000-8000-000000000003';
const principalRef = { principalId, tenantId };
const roleId = '00000000-0000-4000-8000-0000000000a1';
const roleRevisionId = '00000000-0000-4000-8000-0000000000b1';
const revision = 'people-revision-1';
const companyScope = { kind: 'company', legalEntityId: companyId } as const;
const membership = {
  affiliation: 'external',
  legalEntityId: companyId,
  principalRef,
  revision: 1,
  status: 'invited',
} as const;
/** Organisation data of the directory read: no role assignment and no trailing membership projection. */
const person = {
  displayName: 'Jana Nováková',
  invitationDelivery: null,
  kind: 'human',
  principalRef,
  principalStatus: 'active',
  selectedCompanyMembership: membership,
} as const;
const list = {
  items: [person],
  nextOffset: null,
  scope: { _tag: 'company', legalEntityId: companyId },
  tenantId,
} as const;

/** The canonical access view: the released role choices and the assignments of the same person. */
const accessRole = {
  capabilityKeys: [],
  latestRevisionId: roleRevisionId,
  name: 'Obchodník',
  risk: 'sensitive',
  roleId,
  scope: companyScope,
} as const;
type EncodedAssignments = (typeof ListAccessPeopleResponseSchema.Encoded)['items'][number]['assignments'];
const accessPerson = (assignments: EncodedAssignments) => ({
  assignments,
  delegations: [],
  displayName: person.displayName,
  memberships: [],
  ownership: { administersScopes: [], soleAdministratorScopes: [] },
  principalId,
  suspended: false,
  teams: [],
});
const accessView = (assignments: EncodedAssignments): PeopleAccessView => ({
  options: Schema.decodeUnknownSync(ListAccessPeopleOptionsResponseSchema)({
    admissionCandidates: [],
    capabilities: [],
    managers: [],
    people: [],
    revision,
    roles: [accessRole],
    scopes: [{ label: 'Firma', scope: companyScope }],
    teams: [],
    writeAvailability: {
      canAdmitMember: false,
      canAssign: true,
      canDelegate: false,
      canEndMembership: false,
      canManageTeams: false,
      canRevokeDelegation: false,
      canTransferOwnership: false,
      canUnassign: true,
    },
  }),
  people: Schema.decodeUnknownSync(ListAccessPeopleResponseSchema)({
    items: [accessPerson(assignments)],
    nextCursor: null,
    revision,
  }),
});

const assignment = (incarnationId: string): EncodedAssignments[number] => ({
  incarnationId,
  principalId,
  roleId,
  roleName: 'Obchodník',
  scope: companyScope,
  status: 'active',
  validFrom: '2026-01-01T00:00:00.000Z',
  validUntil: null,
});
const inviteAnswer = Schema.decodeUnknownSync(InvitePeopleResponseSchema)({
  delivery: 'pending',
  invitationId: '00000000-0000-4000-8000-000000000009',
  membership,
  principalRef,
});
let listAnswer = Schema.decodeUnknownSync(PeopleListResponseSchema)(list);
let accessAnswer = accessView([]);
let membershipAnswer = Schema.decodeUnknownSync(SetPeopleCompanyMembershipResponseSchema)({
  membership,
  projection: 'pending',
});
const assignedRole = Schema.decodeUnknownSync(AccessPeopleMutationResponseSchema)({
  assignment: assignment('00000000-0000-4000-8000-0000000000c1'),
  revision,
});
let roleAnswer = Effect.succeed(assignedRole);
const invites: InvitePeopleRequest[] = [];
const memberships: SetPeopleCompanyMembershipRequest[] = [];
const roles: { readonly operation: 'assign'; readonly payload: AssignAccessRolePayload }[] = [];
const lists: { readonly payload: PeopleListRequest; readonly scope: 'company' }[] = [];
const accessReads: { readonly kind: 'options' | 'people'; readonly payload: ListAccessPeoplePayload }[] = [];

// The shared Shell double omits these endpoints; compose only the real contracts this panel calls.
const peopleEndpoints = ShellAuthenticationApi.groups.peopleAdministration.endpoints;
const accessEndpoints = accessAdminPeopleGroup.endpoints;
const PeopleApi = HttpApi.make('peoplePanelTest')
  .add(
    HttpApiGroup.make('peopleAdministration')
      .add(peopleEndpoints.invitePerson)
      .add(peopleEndpoints.listCompanyPeople)
      .add(peopleEndpoints.setPeopleCompanyMembership),
  )
  .add(
    HttpApiGroup.make('accessAdminPeople')
      .add(accessEndpoints.listAccessPeopleOptions)
      .add(accessEndpoints.listAccessPeople)
      .add(accessEndpoints.assignAccessRole),
  )
  .prefix(shellAuthenticationApiContract.apiPrefix);
const handlers = Layer.mergeAll(
  HttpApiBuilder.group(PeopleApi, 'peopleAdministration', (group) =>
    group
      .handle('invitePerson', ({ payload }) =>
        Effect.sync(() => {
          invites.push(payload);
          return inviteAnswer;
        }),
      )
      .handle('listCompanyPeople', ({ payload }) =>
        Effect.sync(() => {
          lists.push({ payload, scope: 'company' });
          return listAnswer;
        }),
      )
      .handle('setPeopleCompanyMembership', ({ payload }) =>
        Effect.sync(() => {
          memberships.push(payload);
          return membershipAnswer;
        }),
      ),
  ),
  HttpApiBuilder.group(PeopleApi, 'accessAdminPeople', (group) =>
    group
      .handle('listAccessPeopleOptions', ({ payload }) =>
        Effect.sync(() => {
          accessReads.push({ kind: 'options', payload });
          return accessAnswer.options;
        }),
      )
      .handle('listAccessPeople', ({ payload }) =>
        Effect.sync(() => {
          accessReads.push({ kind: 'people', payload });
          return accessAnswer.people;
        }),
      )
      .handle('assignAccessRole', ({ payload }) =>
        Effect.sync(() => {
          roles.push({ operation: 'assign', payload });
        }).pipe(Effect.andThen(() => roleAnswer)),
      ),
  ),
);
const network = browserNetwork(serveApi(PeopleApi, handlers));

afterEach(cleanup);
beforeEach(() => {
  listAnswer = Schema.decodeUnknownSync(PeopleListResponseSchema)(list);
  accessAnswer = accessView([]);
  membershipAnswer = Schema.decodeUnknownSync(SetPeopleCompanyMembershipResponseSchema)({
    membership,
    projection: 'pending',
  });
  roleAnswer = Effect.succeed(assignedRole);
  invites.length = 0;
  memberships.length = 0;
  roles.length = 0;
  lists.length = 0;
  accessReads.length = 0;
});

/** A choice of the open dialog is picked from its list: the kit select opens on its trigger. */
const chooseOption = (user: ReturnType<typeof userEvent.setup>, name: RegExp, option: string) =>
  Effect.gen(function* pickOption() {
    const dialog = within(yield* Effect.promise(() => screen.findByRole('dialog')));
    yield* Effect.promise(() => user.click(dialog.getByRole('combobox', { name })));
    const choice = yield* Effect.promise(() => dialog.findByRole('option', { name: option }));
    yield* Effect.promise(() => user.click(choice));
  });

const chooseRowAction = (user: ReturnType<typeof userEvent.setup>, name: string, action: string) =>
  Effect.gen(function* rowAction() {
    const menu = yield* Effect.promise(() => screen.findByRole('button', { name: `Akce: ${name}` }));
    yield* Effect.promise(() => user.click(menu));
    const item = yield* Effect.promise(() => screen.findByRole('menuitem', { name: action }));
    yield* Effect.promise(() => user.click(item));
  });

it.live('invites a person by email and explicit affiliation, never by principal ID or agent kind', () =>
  Effect.gen(function* invitePerson() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const user = userEvent.setup();
    const committed: PendingPeopleChange[] = [];

    yield* render(
      <InvitePersonButton
        onCommitted={(change) => {
          committed.push(change);
        }}
      />,
    );
    yield* Effect.promise(() => user.click(screen.getByRole('button')));
    const dialog = yield* Effect.promise(() => screen.findByRole('dialog'));
    expect(dialog.querySelectorAll('input[name=principalId],input[name=kind]')).toHaveLength(0);
    expect(within(dialog).getAllByRole('textbox')).toHaveLength(2);
    expect(within(dialog).getAllByRole('combobox')).toHaveLength(1);
    const name = within(dialog).getByLabelText(/povinné/u, { selector: 'input[autocomplete=name]' });
    expect(name.hasAttribute('required')).toBe(true);
    expect(dialog.querySelector(`label[for="${name.id}"] [aria-hidden=true]`)?.textContent?.trim()).toBe('*');
    yield* Effect.promise(() => user.type(name, 'Jana Nováková'));
    yield* Effect.promise(() =>
      user.type(screen.getByLabelText(/./u, { selector: 'input[type=email]' }), 'jana@example.test'),
    );
    yield* chooseOption(user, /Zařazení ve firmě/u, 'Externí osoba');
    // Typing sends nothing; the one shared Save button sends the invitation once.
    yield* networkIdle;
    expect(invites).toHaveLength(0);
    yield* Effect.promise(() => user.click(screen.getByRole('button', saveControl)));
    yield* waitUntil(() => invites.length === 1 && committed.length === 1);
    yield* networkIdle;
    expect(invites).toEqual([
      {
        affiliation: 'external',
        displayName: 'Jana Nováková',
        email: 'jana@example.test',
      },
    ]);
    expect(committed).toEqual([{ kind: 'membership', result: { membership, projection: 'pending' } }]);
    // The sent invitation closes its dialog.
    yield* waitUntil(() => document.querySelector('input[autocomplete=name]') === null);
  }),
);

it.live('an invitation with typed input asks before closing; an untouched one closes at once', () =>
  Effect.gen(function* inviteLeave() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const user = userEvent.setup();
    yield* render(<InvitePersonButton onCommitted={() => {}} />);
    yield* Effect.promise(() => user.click(screen.getByRole('button')));
    yield* Effect.promise(() => user.keyboard('{Escape}'));
    yield* waitUntil(() => document.querySelector('input[autocomplete=name]') === null);

    yield* Effect.promise(() => user.click(screen.getByRole('button')));
    yield* Effect.promise(() =>
      user.type(screen.getByLabelText(/./u, { selector: 'input[autocomplete=name]' }), 'Jana'),
    );
    yield* Effect.promise(() => user.keyboard('{Escape}'));
    const discard = yield* Effect.promise(() =>
      screen.findByRole('button', {
        name: (name, element) => name.length > 0 && element.matches('[data-leave-actions] > button:nth-of-type(2)'),
      }),
    );
    yield* Effect.promise(() => user.click(discard));
    yield* waitUntil(() => document.querySelector('input[autocomplete=name]') === null);
    yield* networkIdle;
    expect(invites).toHaveLength(0);
  }),
);

const pendingNotice = () => document.querySelector('[role="status"][data-status="warning"][aria-live="polite"]');

it.live('confirms a committed membership change from the organisation row it reads back', () =>
  Effect.gen(function* confirmMembership() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const user = userEvent.setup();
    const departed = { ...membership, revision: 2, status: 'departed' } as const;
    membershipAnswer = yield* Schema.decodeUnknownEffect(SetPeopleCompanyMembershipResponseSchema)({
      membership: departed,
      projection: 'pending',
    });
    yield* render(<PeoplePanel companyId={companyId} />);
    yield* chooseRowAction(user, person.displayName, 'Upravit členství');
    yield* chooseOption(user, /Stav členství/u, 'Odešel / odešla');
    yield* Effect.promise(() => user.type(screen.getByRole('textbox', { name: /Důvod změny/u }), 'Odchod z firmy'));
    listAnswer = yield* Schema.decodeUnknownEffect(PeopleListResponseSchema)({
      ...list,
      items: [{ ...person, selectedCompanyMembership: departed }],
    });
    // Filling in the change sends nothing; the one Save button sends it once.
    expect(screen.getAllByRole('button', saveControl)).toHaveLength(1);
    yield* networkIdle;
    expect(memberships).toHaveLength(0);
    yield* Effect.promise(() => user.click(screen.getByRole('button', saveControl)));
    yield* waitUntil(() => memberships.length === 1);
    yield* networkIdle;
    expect(memberships).toEqual([
      {
        affiliation: 'external',
        expectedRevision: 1,
        principalRef,
        reason: 'Odchod z firmy',
        status: 'departed',
      },
    ]);
    // The row read back is the confirmation, so the change never stays pending.
    yield* waitUntil(() => pendingNotice() === null);
    // An ended membership leaves the default view of current members, but stays one filter away.
    const clear = yield* Effect.promise(() => screen.findByRole('button', { name: 'Zrušit filtry' }));
    expect(screen.queryByText(person.displayName)).toBeNull();
    yield* Effect.promise(() => user.click(clear));
    const table = yield* Effect.promise(() => screen.findByRole('table'));
    expect(within(table).getByText('Ukončený')).toBeTruthy();
  }),
);

it.live('renders role chips from the canonical assignment names rather than internal keys', () =>
  Effect.gen(function* displayRoleNames() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    accessAnswer = accessView([assignment('00000000-0000-4000-8000-0000000000c1')]);
    yield* render(<PeoplePanel companyId={companyId} />);
    yield* Effect.promise(() => screen.findAllByText('Obchodník'));
    yield* networkIdle;
    expect(screen.queryByText(/00000000/u)).toBeNull();
  }),
);

it.live('assigns the selected role by identity and counts the pending changes', () =>
  Effect.gen(function* pendingCounts() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const user = userEvent.setup();
    let incarnation = 0;
    roleAnswer = Effect.suspend(() => {
      incarnation += 1;
      return Schema.decodeUnknownEffect(AccessPeopleMutationResponseSchema)({
        assignment: assignment(`00000000-0000-4000-8000-${String(incarnation).padStart(12, '0')}`),
        revision,
      }).pipe(Effect.orDie);
    });

    yield* render(<PeoplePanel companyId={companyId} />);
    for (const changeCount of ['1 změna', '2 změny', '3 změny', '4 změny', '5 změn']) {
      yield* chooseRowAction(user, person.displayName, 'Spravovat role');
      expect(screen.queryByText(/SpiceDB/u)).toBeNull();
      yield* chooseOption(user, /Role/u, 'Obchodník');
      yield* Effect.promise(() => user.type(screen.getByRole('textbox', { name: /Důvod změny/u }), 'Změna'));
      yield* Effect.promise(() => user.click(screen.getByRole('button', saveControl)));
      yield* Effect.promise(() =>
        waitFor(() => expect(pendingNotice()?.textContent).toContain(`Zpracovává se ${changeCount}.`)),
      );
    }
    yield* networkIdle;
    expect(roles).toHaveLength(5);
    expect(roles[0]).toEqual({
      operation: 'assign',
      payload: {
        expectedRevision: revision,
        expectedRoleRevisionId: roleRevisionId,
        principalId,
        roleId,
        scope: companyScope,
      },
    });
  }),
);

const rejectedReceipt = { reason: 'recipient_unavailable', status: 'undeliverable' } as const;

it.live('updates the open person and the directory together when a pending invitation fails', () =>
  Effect.gen(function* refreshInvitationReceipt() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const user = userEvent.setup();
    listAnswer = yield* Schema.decodeUnknownEffect(PeopleListResponseSchema)({
      ...list,
      items: [{ ...person, invitationDelivery: { status: 'pending' } }],
    });
    yield* render(<PeoplePanel companyId={companyId} />);
    const initialReceipt = 'Pozvánka čeká na odeslání';
    yield* Effect.promise(() => screen.findByText(initialReceipt));
    yield* Effect.promise(() => user.click(screen.getByText(person.displayName)));
    const dialog = yield* Effect.promise(() => screen.findByRole('dialog', { name: person.displayName }));
    yield* networkIdle;
    expect(dialog.textContent).toContain('E-mail s pozvánkou: čeká na odeslání.');
    listAnswer = yield* Schema.decodeUnknownEffect(PeopleListResponseSchema)({
      ...list,
      items: [{ ...person, invitationDelivery: rejectedReceipt }],
    });
    yield* acted(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    yield* Effect.promise(() => screen.findByText('Pozvánku nelze doručit'));
    yield* networkIdle;
    const table = within(screen.getByRole('table', { hidden: true }));
    const updated = screen.getByRole('dialog', { name: person.displayName });
    expect(updated.textContent).toContain('Na tuto e-mailovou adresu nelze odesílat zprávy.');
    expect(updated.textContent).not.toContain('čeká na odeslání');
    expect(table.queryByText(initialReceipt)).toBeNull();
    expect(updated.textContent).not.toMatch(/undeliverable_recipient|recipient_unavailable/u);
  }),
);

it.live(
  'deep links distinguish pending, accepted, interrupted and reason-specific failed delivery without local invite state',
  () =>
    Effect.gen(function* receiptStates() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      yield* render(<PeoplePanel companyId={companyId} linkedPerson={principalRef.principalId} />);
      yield* Effect.promise(() => screen.findByRole('dialog', { name: person.displayName }));
      yield* networkIdle;
      expect(lists).toContainEqual({ payload: { limit: 100, offset: 0 }, scope: 'company' });
      expect(accessReads).toHaveLength(2);
      expect(accessReads).toEqual(
        expect.arrayContaining([
          { kind: 'options', payload: { limit: 100, scope: companyScope } },
          { kind: 'people', payload: { limit: 100, scope: companyScope } },
        ]),
      );
      expect(screen.queryByText(/E-mail s pozvánkou/u)).toBeNull();
      const directory = within(screen.getByRole('table', { hidden: true }));
      expect(directory.queryByText(/^(?:Pozvánk[au] |Doručení pozvánky )/u)).toBeNull();
      cleanup();
      for (const [delivery, note, explanation] of [
        [{ status: 'pending' }, 'Pozvánka čeká na odeslání', 'čeká na odeslání'],
        [{ status: 'sent' }, 'Pozvánka odeslána', 'Poštovní služba zprávu přijala; přečtení není ověřené.'],
        [
          { status: 'unknown' },
          'Doručení pozvánky nelze ověřit',
          'Spojení se přerušilo; zpráva už mohla být odeslána.',
        ],
        [rejectedReceipt, 'Pozvánku nelze doručit', 'Na tuto e-mailovou adresu nelze odesílat zprávy.'],
        [
          { reason: 'invitation_expired', status: 'undeliverable' },
          'Pozvánku nelze doručit',
          'Platnost pozvánky vypršela před odesláním.',
        ],
      ] as const) {
        listAnswer = yield* Schema.decodeUnknownEffect(PeopleListResponseSchema)({
          ...list,
          items: [{ ...person, invitationDelivery: delivery }],
        });
        yield* render(<PeoplePanel companyId={companyId} linkedPerson={principalRef.principalId} />);
        const dialog = yield* Effect.promise(() => screen.findByRole('dialog', { name: person.displayName }));
        yield* networkIdle;
        const table = within(screen.getByRole('table', { hidden: true }));
        expect(table.getByText(note)).toBeDefined();
        const receipt = within(dialog).getByText(/E-mail s pozvánkou/u);
        expect(receipt.textContent).toContain(explanation);
        expect(receipt.textContent).not.toMatch(/recipient_unavailable|invitation_expired|undeliverable_recipient/u);
        cleanup();
      }
    }),
);

it.live('reloads on a live change of Core-owned people data, not on other modules or a timer', () =>
  Effect.gen(function* followLiveChanges() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* render(<PeoplePanel companyId={companyId} />);
    yield* Effect.promise(() => screen.findByText(person.displayName));
    yield* networkIdle;
    const before = lists.length;
    yield* acted(() => {
      window.dispatchEvent(new CustomEvent(moduleChangeEvent, { detail: { apps: ['crm'] } }));
    });
    // A reload the unrelated change started has reached the BFF by the time the network is idle.
    yield* networkIdle;
    expect(lists).toHaveLength(before);
    listAnswer = yield* Schema.decodeUnknownEffect(PeopleListResponseSchema)({
      ...list,
      items: [{ ...person, displayName: 'Jana Svobodová' }],
    });
    yield* acted(() => {
      window.dispatchEvent(new CustomEvent(moduleChangeEvent, { detail: { apps: ['shell'] } }));
    });
    yield* Effect.promise(() => screen.findByText('Jana Svobodová'));
    yield* networkIdle;
    expect(lists).toHaveLength(before + 1);
  }),
);
