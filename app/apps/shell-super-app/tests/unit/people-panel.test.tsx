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

const assignment = (incarnationId: string) => ({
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
const chooseOption = (user: ReturnType<typeof userEvent.setup>, name: string, option: string) =>
  Effect.gen(function* pickOption() {
    const dialog = yield* Effect.promise(() => screen.findByRole('dialog'));
    yield* Effect.promise(
      async () =>
        await user.click(
          within(dialog).getByRole('combobox', {
            name: (label, element) =>
              label.length > 0 &&
              element.getAttribute('aria-labelledby') ===
                dialog.querySelector(`select[name="${name}"]`)?.getAttribute('aria-labelledby'),
          }),
        ),
    );
    yield* Effect.promise(
      async () =>
        await user.click(
          await within(dialog).findByRole('option', {
            name: (label, element) =>
              label.length > 0 && element.attributes.getNamedItem('data-value')?.value === option,
          }),
        ),
    );
  });

/** Row actions live in the compact ⋯ menu of each row. */
const chooseRowAction = (user: ReturnType<typeof userEvent.setup>, name: string, action: string) =>
  Effect.gen(function* rowAction() {
    yield* Effect.promise(
      async () => await user.click(await screen.findByRole('button', { name: new RegExp(RegExp.escape(name), 'u') })),
    );
    yield* Effect.promise(
      async () =>
        await user.click(
          await screen.findByRole('menuitem', {
            name: (label, element) =>
              label.length > 0 && element.attributes.getNamedItem('data-value')?.value === action,
          }),
        ),
    );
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
    yield* Effect.promise(() => screen.findByRole('dialog'));
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelectorAll('input[name=principalId],input[name=kind]')).toHaveLength(0);
    expect(within(dialog).getAllByRole('textbox')).toHaveLength(2);
    expect(within(dialog).getAllByRole('combobox')).toHaveLength(1);
    yield* Effect.promise(() =>
      user.type(screen.getByLabelText(/./u, { selector: 'input[autocomplete=name]' }), 'Jana Nováková'),
    );
    yield* Effect.promise(() =>
      user.type(screen.getByLabelText(/./u, { selector: 'input[type=email]' }), 'jana@example.test'),
    );
    yield* chooseOption(user, 'affiliation', 'external');
    // Typing sends nothing; the one shared Save button sends the invitation once.
    yield* networkIdle;
    expect(invites).toHaveLength(0);
    yield* Effect.promise(() => user.click(screen.getByRole('button', saveControl)));
    yield* waitUntil(() => invites.length === 1 && committed.length === 1);
    yield* networkIdle;
    expect(invites).toContainEqual({
      affiliation: 'external',
      displayName: 'Jana Nováková',
      email: 'jana@example.test',
    });
    expect(committed).toContainEqual({ kind: 'membership', result: { membership, projection: 'pending' } });
    expect(invites).toHaveLength(1);
    // The sent invitation closes its dialog.
    yield* waitUntil(() => document.querySelector('input[autocomplete=name]') === null);
    expect(document.querySelector('input[autocomplete=name]')).toBeNull();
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
    expect(document.querySelector('input[autocomplete=name]')).toBeNull();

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
    expect(document.querySelector('input[autocomplete=name]')).toBeNull();
    yield* networkIdle;
    expect(invites).toHaveLength(0);
  }),
);

it.live('marks the invitation name as required', () =>
  Effect.gen(function* requiredText() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const user = userEvent.setup();
    yield* render(<InvitePersonButton onCommitted={() => {}} />);
    yield* Effect.promise(() => user.click(screen.getByRole('button')));
    yield* Effect.promise(() => screen.findByRole('dialog'));
    const name = screen.getByLabelText(/./u, { selector: 'input[autocomplete=name]' });
    const label = document.querySelector(`label[for="${name.id}"]`);
    expect(label?.querySelector('[aria-hidden=true]')?.textContent?.trim()).toBe('*');
    expect(label?.querySelector('.sr-only')?.textContent?.trim()).toMatch(/\S/u);
  }),
);

it.live('opens the real person from a governed deep link in the same Shell page', () =>
  Effect.gen(function* openLinkedPerson() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* render(<PeoplePanel companyId={companyId} linkedPerson={principalRef.principalId} />);
    yield* Effect.promise(() => screen.findByRole('dialog', { name: 'Jana Nováková' }));
    yield* networkIdle;
    expect(lists).toContainEqual({ payload: { limit: 100, offset: 0 }, scope: 'company' });
    expect(accessReads).toEqual([
      { kind: 'options', payload: { limit: 100, scope: companyScope } },
      { kind: 'people', payload: { limit: 100, scope: companyScope } },
    ]);
    expect(screen.getByRole('dialog').querySelectorAll('button.w-full')).toHaveLength(2);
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
    yield* chooseRowAction(user, person.displayName, 'membership');
    yield* chooseOption(user, 'status', 'departed');
    yield* Effect.promise(() =>
      user.type(screen.getByLabelText(/./u, { selector: '[name=reason]' }), 'Odchod z firmy'),
    );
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
    expect(memberships).toContainEqual({
      affiliation: 'external',
      expectedRevision: 1,
      principalRef,
      reason: 'Odchod z firmy',
      status: 'departed',
    });
    expect(memberships).toHaveLength(1);
    // The row read back is the confirmation, so the change never stays pending.
    yield* waitUntil(() => pendingNotice() === null);
    expect(pendingNotice()).toBeNull();
    // An ended membership leaves the default view of current members, but stays one filter away.
    const clear = yield* Effect.promise(() =>
      screen.findByRole('button', {
        name: (name, element) => name.length > 0 && element.matches('div:has(> p) + button'),
      }),
    );
    expect(screen.queryByText(person.displayName)).toBeNull();
    yield* Effect.promise(() => user.click(clear));
    const table = yield* Effect.promise(() => screen.findByRole('table'));
    expect(table.querySelector('[data-status="departed"]')).not.toBeNull();
  }),
);

it.live('assigns a named canonical role by its identity, never by a role key', () =>
  Effect.gen(function* assignNamedRole() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const user = userEvent.setup();

    yield* render(<PeoplePanel companyId={companyId} />);
    yield* chooseRowAction(user, person.displayName, 'role');
    expect(document.querySelector('[name=roleKey]')).toBeNull();
    expect(screen.queryByText(/SpiceDB/u)).toBeNull();
    yield* chooseOption(user, 'roleId', roleId);
    yield* Effect.promise(() =>
      user.type(screen.getByLabelText(/./u, { selector: '[name=reason]' }), 'Převzetí klientů'),
    );
    yield* Effect.promise(() => user.click(screen.getByRole('button', saveControl)));
    yield* waitUntil(() => roles.length === 1);
    expect(roles).toContainEqual({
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

it.live('renders role chips from the canonical assignment names rather than internal keys', () =>
  Effect.gen(function* displayRoleNames() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    accessAnswer = accessView([
      {
        incarnationId: '00000000-0000-4000-8000-0000000000c1',
        principalId,
        roleId,
        roleName: 'Obchodník',
        scope: companyScope,
        status: 'active',
        validFrom: '2026-01-01T00:00:00.000Z',
        validUntil: null,
      },
    ]);
    yield* render(<PeoplePanel companyId={companyId} />);
    yield* Effect.promise(() => screen.findAllByText('Obchodník'));
    yield* networkIdle;
    expect(screen.queryByText(/crm-sales/u)).toBeNull();
    expect(screen.queryByText(/00000000/u)).toBeNull();
  }),
);

it.live('tracks pending canonical role changes as they accumulate', () =>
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
    yield* Effect.forEach(
      [1, 2, 3, 4, 5],
      Effect.fn(function* advancePendingCount(expected: number) {
        yield* chooseRowAction(user, person.displayName, 'role');
        yield* chooseOption(user, 'roleId', roleId);
        yield* Effect.promise(() =>
          user.type(screen.getByLabelText(/./u, { selector: '[name=reason]' }), 'Převzetí agendy'),
        );
        yield* Effect.promise(() => user.click(screen.getByRole('button', saveControl)));
        yield* Effect.promise(() =>
          waitFor(() => {
            const notice = pendingNotice()?.textContent ?? '';
            expect(notice.match(/\b\d+\b/gu)).toEqual([String(expected)]);
          }),
        );
      }),
      { concurrency: 1, discard: true },
    );
  }),
);

it.live('stacks full-width person-detail actions on narrow screens without fixed-height buttons', () =>
  Effect.gen(function* renderResponsiveActions() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const user = userEvent.setup();
    yield* render(<PeoplePanel companyId={companyId} />);
    yield* Effect.promise(async () => await user.click(await screen.findByText(person.displayName)));
    const dialog = yield* Effect.promise(() => screen.findByRole('dialog'));
    const actions = dialog.querySelectorAll('button.w-full');
    expect(actions).toHaveLength(2);
    expect(actions[0]?.parentElement).toBe(actions[1]?.parentElement);
    expect(actions[0]?.parentElement?.className).toContain('grid w-full');
    for (const button of actions) {
      expect(button.className).toContain('w-full');
      expect(button.className).toContain('whitespace-normal');
      expect(button.className).not.toMatch(/(?:^|\s)h-/u);
    }
  }),
);

const detailParagraphs = () =>
  [...screen.getByRole('dialog', { name: person.displayName }).querySelectorAll('p')].map((node) => node.textContent);
const rowReceipt = () =>
  within(screen.getByRole('table', { hidden: true }))
    .getByText(person.displayName)
    .nextElementSibling?.textContent?.trim() ?? '';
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
    yield* Effect.promise(() => waitFor(() => expect(rowReceipt()).not.toBe('')));
    const initialReceipt = rowReceipt();
    yield* Effect.promise(() => user.click(screen.getByText(person.displayName)));
    const dialog = yield* Effect.promise(() => screen.findByRole('dialog', { name: person.displayName }));
    yield* networkIdle;
    const pending = detailParagraphs();
    listAnswer = yield* Schema.decodeUnknownEffect(PeopleListResponseSchema)({
      ...list,
      items: [{ ...person, invitationDelivery: rejectedReceipt }],
    });
    yield* acted(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    yield* Effect.promise(() => waitFor(() => expect(rowReceipt()).not.toBe(initialReceipt)));
    yield* networkIdle;
    expect(screen.getByRole('dialog', { name: person.displayName })).toBe(dialog);
    const updated = detailParagraphs();
    expect(updated.filter((line) => !pending.includes(line))).toHaveLength(1);
    expect(pending.filter((line) => !updated.includes(line))).toHaveLength(1);
    expect(rowReceipt()).not.toBe('');
    expect(screen.queryByText(initialReceipt)).toBeNull();
    expect(dialog.textContent).not.toMatch(/undeliverable_recipient|recipient_unavailable/u);
  }),
);

it.live(
  'deep links distinguish pending, accepted, interrupted and reason-specific failed delivery without local invite state',
  () =>
    Effect.gen(function* receiptStates() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const receipts = new Set<string>();
      const rowNotes = new Map<string, string>();
      yield* render(<PeoplePanel companyId={companyId} linkedPerson={principalRef.principalId} />);
      yield* Effect.promise(() => screen.findByRole('dialog', { name: person.displayName }));
      yield* networkIdle;
      const noDelivery = new Set(detailParagraphs());
      cleanup();
      for (const delivery of [
        { status: 'pending' },
        { status: 'sent' },
        { status: 'unknown' },
        rejectedReceipt,
        { reason: 'invitation_expired', status: 'undeliverable' },
      ] as const) {
        listAnswer = yield* Schema.decodeUnknownEffect(PeopleListResponseSchema)({
          ...list,
          items: [{ ...person, invitationDelivery: delivery }],
        });
        yield* render(<PeoplePanel companyId={companyId} linkedPerson={principalRef.principalId} />);
        yield* Effect.promise(() => screen.findByRole('dialog', { name: person.displayName }));
        yield* networkIdle;
        const note = rowReceipt();
        expect(note).not.toBe('');
        if (rowNotes.has(delivery.status)) {
          expect(note).toBe(rowNotes.get(delivery.status));
        }
        rowNotes.set(delivery.status, note);
        expect(new Set(rowNotes.values()).size).toBe(rowNotes.size);
        const added = detailParagraphs().filter((line) => !noDelivery.has(line));
        expect(added).toHaveLength(1);
        const receipt = added[0]?.trim() ?? '';
        expect(receipt).not.toBe('');
        expect(receipt).not.toMatch(/recipient_unavailable|invitation_expired|undeliverable_recipient/u);
        expect(receipts.has(receipt)).toBe(false);
        receipts.add(receipt);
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
