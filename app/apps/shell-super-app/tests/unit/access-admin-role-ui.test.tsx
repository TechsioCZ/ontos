import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { networkIdle } from '@app/shared-contracts/testing/http-double';
import { RouterContextProvider } from '@modern-js/plugin-tanstack/runtime';
import { Effect, Layer, Latch, Schema } from 'effect';
import { afterEach, expect, it, rstest, test } from 'effect-rstest';
import { createInstance } from 'i18next';
import type { ReactNode } from 'react';

import {
  addExactLevel,
  canSaveRolePreview,
  parseAmountCeiling,
} from '../../src/routes/access-admin/role-editor/model.ts';
import type {
  RoleCapabilityView,
  RoleCellView,
  RolePreviewView,
} from '../../src/routes/access-admin/role-editor/model.ts';
import { RoleEditorView } from '../../src/routes/access-admin/role-editor/role-editor-view.tsx';
import type { RoleEditorViewProps } from '../../src/routes/access-admin/role-editor/role-editor-view.tsx';
import { routeMeta } from '../../src/routes/[lang]/access/roles/route.meta.ts';
import { loader as roleLoader, loadRolePageModel } from '../../src/routes/[lang]/access/roles/role-page-model.ts';
import { resetBrowserSessionCache } from '../../src/routes/[lang]/home-page-model.ts';
import { roleErrorStatus } from '../../src/routes/access-admin/role-editor/role-commands.ts';
import { RoleEditorFeature } from '../../src/routes/access-admin/role-editor/role-editor-feature.tsx';
import { CreateRoleFeature } from '../../src/routes/access-admin/role-editor/create-role-feature.tsx';
import type { GetAccessRoleResponse } from '../../shared/access-admin-api.ts';
import { currentSession } from '../../src/api/auth-client.ts';
import {
  AccessRoleSchema,
  AccessRoleTemplateSchema,
  ListAccessRoleTemplatesResponseSchema,
  PreviewAccessRoleEditResponseSchema,
} from '../../shared/access-admin-api.ts';
import { CurrentSessionSchema } from '../../shared/browser-api.ts';
import { adaSelectingCompany, makeShellBff, signedInShellReads } from '../support/shell-bff-double.ts';
import type { ShellBffScript } from '../support/shell-bff-double.ts';
import { ShellI18n } from '../support/shell-i18n.tsx';
import { makeShellRouter } from '../support/shell-router.tsx';
import type { ShellRouter } from '../support/shell-router.tsx';

/**
 * Real i18next in English with no copy: every key renders as itself, followed by the named effect
 * when the view interpolates one, so assertions name the exact key the view chose.
 */
const keyEcho = createInstance();
void keyEcho
  .use({
    name: 'keyWithEffect',
    process: (value: string, _key: string | string[], options: { readonly effect?: string }) =>
      options.effect === undefined ? value : `${value}: ${options.effect}`,
    type: 'postProcessor',
  })
  .init({ initAsync: false, lng: 'en', postProcess: ['keyWithEffect'], resources: {} });
const rolesPath = '/en/access/roles';
/**
 * The Shell's i18n context and a real router standing on the roles page: the editors register their leave guards
 * with that router, so a Shell link or browser Back out of the page asks them first.
 */
const renderCopy = (ui: Parameters<typeof render>[0]) => {
  const router = makeShellRouter({ page: { component: () => null, path: 'access/roles' }, url: rolesPath });
  const ShellCopy = ({ children }: { readonly children: ReactNode }) => (
    <ShellI18n translations={keyEcho}>
      <RouterContextProvider router={router}>{children}</RouterContextProvider>
    </ShellI18n>
  );
  return { ...render(ui, { wrapper: ShellCopy }), router };
};
/** A Shell link out of the page, as the router performs it: every registered leave guard is asked first. */
const leavePage = (router: ShellRouter) => router.history.push('/en');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** The role administration BFF the editor features reach through the page's own network. */
const rolesBff = (script: ShellBffScript) => makeShellBff({ ...signedInShellReads(adaSelectingCompany), ...script });

/** A completed BFF read after the action, followed by a drain while the browser transport is still installed. */
const settleRoleRequests = currentSession().pipe(Effect.andThen(networkIdle));
const accessRequests = (bff: ReturnType<typeof rolesBff>) =>
  bff.requests.filter((received) => received.endpoint !== 'currentSession');

afterEach(cleanup);
const roleAction = (selector: string) => {
  const buttons = document.querySelectorAll<HTMLButtonElement>(selector);
  expect(buttons).toHaveLength(1);
  return buttons.item(0);
};
const roleCheckbox = (selector: string) => {
  const matches = screen.getAllByRole('checkbox').filter((box) => box.matches(selector));
  expect(matches).toHaveLength(1);
  const [match] = matches;
  if (!match) {
    throw new Error('Missing checkbox');
  }
  return match;
};
const cell: RoleCellView = { capabilityKey: 'commerce.order.order.read', mode: 'run', selector: { _tag: 'all' } };
const scopeCheckbox = (scope: RoleCellView['selector']['_tag']) =>
  roleCheckbox(`[id="${cell.capabilityKey}:${cell.mode}:${scope}"]`);
const effectConfirmation = () => roleCheckbox('[id^="confirm-"]');
const saveButton = () => roleAction('[data-save-state] > button:last-of-type');
const capability: RoleCapabilityView = {
  key: cell.capabilityKey,
  kind: 'read',
  modes: ['run'],
  moduleKey: 'commerce.order',
  placement: { group: 'orders', level: 'basic' },
  risk: 'routine',
  selectors: [],
};
const dangerous: RoleCellView = {
  capabilityKey: 'commerce.order.order.cancel',
  mode: 'run',
  selector: { _tag: 'all' },
};
const preview: RolePreviewView = {
  added: [dangerous],
  affectedHumanCount: 3,
  affectedPeople: ['person-1', 'person-2', 'person-3'],
  dangerousEffects: [
    { description: 'Cancel committed orders', id: 'cancel', value: 'run:action:critical' },
    { description: 'Approve payments', id: 'approve', value: 'approve:action:critical' },
  ],
  previewToken: 'server-preview',
  removed: [],
  requiresNamedEffect: true,
};
const props = (): RoleEditorViewProps => ({
  catalogSnapshotId: 'published-catalog',
  cells: [cell],
  entries: [capability],
  onDiscard: rstest.fn<RoleEditorViewProps['onDiscard']>(),
  onPreview: rstest.fn<RoleEditorViewProps['onPreview']>(),
  onRefresh: rstest.fn<RoleEditorViewProps['onRefresh']>(),
  onSave: rstest.fn<RoleEditorViewProps['onSave']>(),
  preview: null,
  previewedCells: [cell],
  role: {
    catalogSnapshotId: 'source-catalog',
    cells: [cell],
    id: 'role-1',
    name: 'Operations',
    revision: 2,
    revisionId: 'revision-2',
  },
  status: 'idle',
  templates: [],
  writesAvailable: true,
});

it.effect('grants a right given only for named records by the records typed, and by no level', () =>
  Effect.gen(function* namedRecords() {
    const explicit: RoleCapabilityView = {
      ...capability,
      explicitGrantOnly: true,
      key: 'commerce.customer-context.customer-session.act-as-customer',
      kind: 'action',
      risk: 'critical',
      selectors: ['all'],
    };
    expect(addExactLevel([], [explicit], explicit.moduleKey, explicit.placement.level)).toEqual([]);
    const base = props();
    const previewed = Promise.withResolvers<readonly RoleCellView[]>();
    const handlePreview = previewed.resolve;
    renderCopy(
      <RoleEditorView
        {...base}
        cells={[]}
        entries={[explicit]}
        onPreview={handlePreview}
        previewedCells={[]}
        role={{ ...base.role, cells: [] }}
      />,
    );
    // Nothing to tick until a record is named: the right has no scope-wide cell.
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    const user = userEvent.setup();
    yield* Effect.promise(() => user.type(screen.getByRole('textbox'), 'akros-storefront'));
    yield* Effect.promise(() => user.click(screen.getByRole('checkbox')));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: 'shell.accessAdmin.common.preview' })));
    expect(yield* Effect.promise(() => previewed.promise)).toEqual([
      { capabilityKey: explicit.key, mode: 'run', selector: { _tag: 'targets', recordKeys: ['akros-storefront'] } },
    ]);
  }),
);

test('route is private, non-indexable and protected by its Shell administration declaration', () => {
  expect(routeMeta.public).toBe(false);
  expect(routeMeta.indexable).toBe(false);
  expect(routeMeta.entrypoint.authorization.kind).toBe('protected');
  expect(routeMeta.entrypoint.moduleKey).toBe('shell-super-app');
  expect(routeMeta.accessDeclaration.key.startsWith(`${routeMeta.entrypoint.moduleKey}.`)).toBe(true);
  expect(routeMeta.accessDeclaration.kind).toBe('admin');
  expect(routeMeta.accessDeclaration.selectors).toEqual([]);
});

test('level materializes exact current-catalog run cells, not future keys or approval modes', () => {
  const selected = addExactLevel(
    [],
    [
      capability,
      {
        ...capability,
        key: dangerous.capabilityKey,
        modes: ['run', 'propose', 'approve'],
        placement: { group: 'orders', level: 'manage' },
      },
    ],
    'commerce.order',
    'basic',
  );
  expect(selected).toEqual([cell]);
  expect(addExactLevel(selected, [capability], 'commerce.order', 'basic')).toEqual([cell]);
  expect(selected.some((entry) => entry.capabilityKey === 'commerce.order.future.read')).toBe(false);
});

test('level does not manufacture an all-records selector or widen explicit targets', () => {
  expect(addExactLevel([], [{ ...capability, selectors: ['assigned'] }], 'commerce.order', 'basic')).toEqual([]);
  const target: RoleCellView = { ...cell, selector: { _tag: 'targets', recordKeys: ['record-1'] } };
  expect(addExactLevel([target], [capability], 'commerce.order', 'basic')).toEqual([target]);
});

it.effect('individual toggles preserve every other scope and amount ceiling', () =>
  Effect.gen(function* individualToggleTest() {
    const limited: RoleCellView = {
      ...cell,
      amountCeiling: { currency: 'CZK', limitMinor: 100 },
      selector: { _tag: 'assigned' },
    };
    renderCopy(
      <RoleEditorView
        {...props()}
        cells={[cell, limited]}
        entries={[{ ...capability, selectors: ['all', 'assigned'] }]}
      />,
    );
    yield* Effect.promise(() => userEvent.setup().click(scopeCheckbox('all')));
    expect(scopeCheckbox('all')).toHaveProperty('checked', false);
    expect(scopeCheckbox('assigned')).toHaveProperty('checked', true);
    expect(screen.getByText(/100 CZK/u)).toBeTruthy();
  }),
);

test('amount editor accepts integer minor units including zero and rejects unsafe or incomplete values', () => {
  expect(parseAmountCeiling('0', 'CZK')).toEqual({ currency: 'CZK', limitMinor: 0 });
  expect(parseAmountCeiling('', '')).toBeUndefined();
  for (const amount of ['-1', '1.5', '1e3', 'Infinity', '9007199254740992']) {
    expect(parseAmountCeiling(amount, 'CZK')).toBe('invalid');
  }
  expect(parseAmountCeiling('100', 'czk')).toBe('invalid');
});

it.effect('unchecking an unsaved cell drops its typed ceiling, so checking it again starts without one', () =>
  Effect.gen(function* droppedCeilingTest() {
    const base = props();
    const input = {
      ...base,
      cells: [],
      entries: [{ ...capability, amountInput: 'minor' }],
      previewedCells: [],
      role: { ...base.role, cells: [] },
    };
    const previewed = Promise.withResolvers<readonly RoleCellView[]>();
    const handlePreview = previewed.resolve;
    renderCopy(<RoleEditorView {...input} onPreview={handlePreview} />);
    const user = userEvent.setup();
    const toggle = () => user.click(screen.getByRole('checkbox', { name: /commerce\.order\.order\.read/u }));
    yield* Effect.promise(toggle);
    yield* Effect.promise(() => user.type(screen.getByLabelText(/role\.amountLimit/u), '100'));
    yield* Effect.promise(() => user.type(screen.getByLabelText(/role\.currency/u), 'CZK'));
    yield* Effect.promise(toggle);
    yield* Effect.promise(toggle);
    expect(screen.getByLabelText(/role\.amountLimit/u)).toHaveProperty('value', '');
    expect(screen.getByLabelText(/role\.currency/u)).toHaveProperty('value', '');
    yield* Effect.promise(() => user.click(roleAction('form button[type="submit"]')));
    expect(yield* Effect.promise(() => previewed.promise)).toEqual([cell]);
  }),
);

test('save requires every named effect, a current preview, idle state and backed writer', () => {
  expect(canSaveRolePreview(preview, ['cancel'], 'idle', true)).toBe(false);
  expect(canSaveRolePreview(preview, ['cancel', 'approve'], 'idle', true)).toBe(true);
  expect(canSaveRolePreview(preview, ['cancel', 'approve'], 'conflict', true)).toBe(false);
  expect(canSaveRolePreview(preview, ['cancel', 'approve'], 'saving', true)).toBe(false);
  expect(canSaveRolePreview(preview, ['cancel', 'approve'], 'idle', false)).toBe(false);
  expect(canSaveRolePreview(null, ['cancel', 'approve'], 'idle', true)).toBe(false);
  expect(canSaveRolePreview({ ...preview, dangerousEffects: [] }, [], 'idle', true)).toBe(false);
});

it.effect('kit checkbox is keyboard-operable and names the exact capability, mode and scope', () =>
  Effect.gen(function* keyboardCellTest() {
    const input = props();
    renderCopy(<RoleEditorView {...input} />);
    const checkbox = screen.getByRole('checkbox', { name: /commerce\.order\.order\.read/u });
    checkbox.focus();
    const user = userEvent.setup();
    yield* Effect.promise(() => user.keyboard(' '));
    expect(screen.getByRole('checkbox', { name: /commerce\.order\.order\.read/u })).toHaveProperty('checked', false);
  }),
);

it.effect('dangerous effects have distinct accessible names and cannot save with partial acknowledgement', () =>
  Effect.gen(function* keyboardConfirmationTest() {
    const input = { ...props(), cells: [cell, dangerous], preview, previewedCells: [cell, dangerous] };
    renderCopy(<RoleEditorView {...input} />);
    const role = within(screen.getByRole('region', { name: 'Operations' }));
    const before = role.getByRole('region', { name: 'shell.accessAdmin.common.beforeState' });
    const after = role.getByRole('region', { name: 'shell.accessAdmin.common.afterState' });
    expect(within(before).getByText(cell.capabilityKey)).toBeTruthy();
    expect(within(before).queryByText(dangerous.capabilityKey)).toBeNull();
    expect(within(after).getByText(dangerous.capabilityKey)).toBeTruthy();
    expect(screen.getByText('shell.accessAdmin.role.affectedPeople: 3')).toBeTruthy();
    expect(saveButton().hasAttribute('disabled')).toBe(true);
    const confirm = screen.getByRole('checkbox', { name: /Cancel committed orders/u });
    confirm.focus();
    const user = userEvent.setup();
    yield* Effect.promise(() => user.keyboard(' '));
    expect(confirm).toHaveProperty('checked', true);
    expect(saveButton().hasAttribute('disabled')).toBe(true);
    yield* Effect.promise(() => user.click(screen.getByRole('checkbox', { name: /Approve payments/u })));
    yield* Effect.promise(() => user.click(saveButton()));
    expect(input.onSave).toHaveBeenCalledTimes(1);
    expect(input.onSave).toHaveBeenCalledWith(['cancel', 'approve'], expect.any(Function));
  }),
);

it.effect('unavailable writer never advertises a working save and expiry stays assignment-owned', () =>
  Effect.gen(function* unavailableWriterTest() {
    renderCopy(<RoleEditorView {...props()} preview={preview} writesAvailable={false} />);
    const user = userEvent.setup();
    yield* Effect.promise(() => user.click(screen.getByRole('checkbox', { name: /Cancel committed orders/u })));
    const approve = screen.getByRole('checkbox', { name: /Approve payments/u });
    yield* Effect.promise(() => user.click(approve));
    expect(approve).toHaveProperty('checked', true);
    expect(saveButton().hasAttribute('disabled')).toBe(true);

    expect(screen.queryByLabelText('shell.accessAdmin.role.expiry')).toBeNull();
  }),
);

test('stale revision disables editor and offers refresh without treating it as an outage', () => {
  renderCopy(<RoleEditorView {...props()} status="conflict" />);

  expect(roleAction('form button[type="submit"]').hasAttribute('disabled')).toBe(true);
  expect(roleAction('section > button').hasAttribute('disabled')).toBe(false);
});

test('retains and displays unsupported exact targets instead of silently dropping them', () => {
  renderCopy(
    <RoleEditorView {...props()} cells={[{ ...cell, selector: { _tag: 'targets', recordKeys: ['record-1'] } }]} />,
  );

  expect(screen.getByRole('checkbox', { name: /scopeTargets/u })).toBeTruthy();
  expect(scopeCheckbox('all').hasAttribute('disabled')).toBe(true);
});

const featureFixture = () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const role = Schema.decodeUnknownSync(AccessRoleSchema)({
    catalogSnapshotId: id,
    cells: [cell],
    holderCount: 3,
    id,
    name: 'Operations',
    provenance: 'manual',
    revision: 1,
    revisionId: id,
    scope: 'tenant',
  });
  const catalog = Schema.decodeUnknownSync(ListAccessRoleTemplatesResponseSchema)({
    catalogSnapshotId: id,
    createAvailable: true,
    entries: [
      {
        capabilityKey: cell.capabilityKey,
        kind: 'read',
        modes: ['run'],
        moduleKey: 'commerce.order',
        placement: { group: 'orders', level: 'basic' },
        risk: 'routine',
        selectors: [],
      },
      {
        capabilityKey: dangerous.capabilityKey,
        kind: 'action',
        modes: ['run', 'propose'],
        moduleKey: 'commerce.order',
        placement: { group: 'orders', level: 'manage' },
        risk: 'critical',
        selectors: [],
      },
    ],
    publishedAt: '2026-11-03T00:00:00Z',
    saveAvailable: true,
    templates: [],
  });
  const response = Schema.decodeUnknownSync(PreviewAccessRoleEditResponseSchema)({
    added: [dangerous],
    affectedAgentCount: 0,
    affectedHolders: [],
    affectedHumanCount: 3,
    cells: [cell, dangerous],
    changes: true,
    dangerous: [
      {
        capabilityKey: dangerous.capabilityKey,
        effect: 'run:action:critical',
        mode: 'run',
        risk: 'critical',
        slot: 'danger-slot',
      },
    ],
    previewToken: 'trusted-preview',
    removed: [],
    requiresNamedEffect: true,
  });
  return { catalog, response, role };
};

it.effect('editing after a server preview invalidates both token and confirmations before save', () =>
  Effect.gen(function* stalePreviewTest() {
    const fixture = featureFixture();
    const bff = rolesBff({ previewAccessRoleEdit: () => Effect.succeed(fixture.response) });
    yield* Effect.gen(function* editAfterPreview() {
      yield* Layer.build(bff.browser);
      renderCopy(
        <RoleEditorFeature
          catalog={fixture.catalog}
          initialRole={fixture.role}
          onRefresh={() => {}}
          onSaved={() => {}}
          writesAvailable
        />,
      );
      const user = userEvent.setup();
      yield* Effect.promise(() => user.click(roleAction('form button[type="submit"]')));
      yield* Effect.promise(() => waitFor(effectConfirmation));
      yield* Effect.promise(() => user.click(effectConfirmation()));
      expect(saveButton().hasAttribute('disabled')).toBe(false);
      yield* Effect.promise(() => user.click(screen.getByRole('checkbox', { name: /commerce\.order\.order\.read/u })));
      expect(document.querySelector('input[id^="confirm-"]')).toBeNull();
      expect(saveButton().hasAttribute('disabled')).toBe(true);
      yield* Effect.promise(() => user.click(saveButton()));
      yield* settleRoleRequests;
    }).pipe(Effect.scoped);
    expect(accessRequests(bff).map((received) => received.endpoint)).toEqual(['previewAccessRoleEdit']);
  }),
);

it.effect(
  'unavailable save retries the same idempotency key and echoes server effect without displaying its code',
  () =>
    Effect.gen(function* retryTest() {
      const fixture = featureFixture();
      const secondSave = yield* Latch.make();
      let saves = 0;
      const bff = rolesBff({
        previewAccessRoleEdit: () => Effect.succeed(fixture.response),
        saveAccessRoleEdit: () =>
          Effect.suspend(() => {
            saves += 1;
            return saves === 2 ? secondSave.open : Effect.void;
          }).pipe(
            Effect.andThen(
              Effect.fail({
                _tag: 'AccessAdminUnavailable' as const,
                detail: 'Unavailable',
                retryable: true as const,
                status: 503 as const,
                title: 'Unavailable',
                type: 'urn:test',
              }),
            ),
          ),
      });
      yield* Effect.gen(function* retrySave() {
        yield* Layer.build(bff.browser);
        renderCopy(
          <RoleEditorFeature
            catalog={fixture.catalog}
            initialRole={fixture.role}
            onRefresh={() => {}}
            onSaved={() => {}}
            writesAvailable
          />,
        );
        const user = userEvent.setup();
        yield* Effect.promise(() => user.click(roleAction('form button[type="submit"]')));
        yield* Effect.promise(() => waitFor(effectConfirmation));
        expect(document.body.textContent).not.toContain('run:action:critical');
        yield* Effect.promise(() => user.click(effectConfirmation()));
        yield* Effect.promise(() => user.click(saveButton()));
        yield* Effect.promise(() => screen.findAllByText('shell.accessAdmin.common.unavailable'));
        yield* Effect.promise(() => user.click(saveButton()));
        yield* secondSave.await;
        yield* settleRoleRequests;
      }).pipe(Effect.scoped);
      const saveRequests = accessRequests(bff).filter((received) => received.endpoint === 'saveAccessRoleEdit');
      expect(saveRequests).toHaveLength(2);
      expect(saveRequests[0]?.idempotencyKey).toMatch(uuid);
      expect(saveRequests[1]?.idempotencyKey).toBe(saveRequests[0]?.idempotencyKey);
      expect(saveRequests[0]?.body).toMatchObject({
        confirmedEffects: [{ effect: 'run:action:critical', slot: 'danger-slot' }],
        previewToken: 'trusted-preview',
      });
    }),
);

it.effect('creation uses only the blank template with no cells, then selects the created role', () =>
  Effect.gen(function* blankRoleTest() {
    const fixture = featureFixture();
    const catalog = {
      ...fixture.catalog,
      templates: [
        yield* Schema.decodeUnknownEffect(AccessRoleTemplateSchema)({
          catalogSnapshotId: fixture.catalog.catalogSnapshotId,
          cells: [],
          name: 'Blank',
          source: 'blank',
          templateKey: 'blank',
        }),
      ],
    };
    const created = { ...fixture.role, cells: [] };
    const bff = rolesBff({ createAccessRole: () => Effect.succeed(created) });
    const selected = Promise.withResolvers<typeof fixture.role>();
    const role = yield* Effect.gen(function* createBlankRole() {
      yield* Layer.build(bff.browser);
      const handleCreated = selected.resolve;
      renderCopy(<CreateRoleFeature catalog={catalog} onCreated={handleCreated} writesAvailable />);
      const user = userEvent.setup();
      yield* Effect.promise(() => user.type(screen.getByLabelText(/shell.accessAdmin.role.name/u), 'New role'));
      yield* Effect.promise(() => user.click(saveButton()));
      const selectedRole = yield* Effect.promise(() => selected.promise);
      yield* settleRoleRequests;
      return selectedRole;
    }).pipe(Effect.scoped);
    expect(role).toEqual(created);
    expect(accessRequests(bff)).toHaveLength(1);
    expect(accessRequests(bff)[0]).toMatchObject({
      acceptLanguage: 'en',
      body: { cells: [], name: 'New role', scope: { kind: 'tenant' }, templateKey: 'blank' },
      endpoint: 'createAccessRole',
    });
    expect(accessRequests(bff)[0]?.idempotencyKey).toMatch(uuid);
  }),
);

const blankCatalog = () => {
  const { catalog } = featureFixture();
  return {
    ...catalog,
    templates: [
      Schema.decodeUnknownSync(AccessRoleTemplateSchema)({
        catalogSnapshotId: catalog.catalogSnapshotId,
        cells: [],
        name: 'Blank',
        source: 'blank',
        templateKey: 'blank',
      }),
    ],
  };
};

it.effect('a second creation with the same name is a new command with a new idempotency key', () =>
  Effect.gen(function* repeatedCreation() {
    const fixture = featureFixture();
    const bff = rolesBff({ createAccessRole: () => Effect.succeed({ ...fixture.role, cells: [] }) });
    const created = [Promise.withResolvers<typeof fixture.role>(), Promise.withResolvers<typeof fixture.role>()];
    let calls = 0;
    const handleCreated = (role: typeof fixture.role) => {
      created[calls]?.resolve(role);
      calls += 1;
    };
    yield* Effect.gen(function* createTwice() {
      yield* Layer.build(bff.browser);
      renderCopy(<CreateRoleFeature catalog={blankCatalog()} onCreated={handleCreated} writesAvailable />);
      const user = userEvent.setup();
      for (const [index, signal] of created.entries()) {
        yield* Effect.promise(() => user.type(screen.getByLabelText(/shell.accessAdmin.role.name/u), 'New role'));
        yield* Effect.promise(() => user.click(saveButton()));
        yield* Effect.promise(() => signal.promise);
        yield* settleRoleRequests;
        expect(accessRequests(bff)).toHaveLength(index + 1);
      }
    }).pipe(Effect.scoped);
    const [first, second] = accessRequests(bff);
    expect(accessRequests(bff)).toHaveLength(2);
    expect(second?.body).toEqual(first?.body);
    expect(second?.idempotencyKey).toMatch(uuid);
    expect(second?.idempotencyKey).not.toBe(first?.idempotencyKey);
  }),
);

const companyId = () => screen.getByLabelText(/shell.accessAdmin.role.companyId/u);

it.effect('an invalid company id is refused on its field and the refusal clears once the id changes', () =>
  Effect.gen(function* invalidCompany() {
    const bff = rolesBff({});
    yield* Effect.gen(function* refuseCompany() {
      yield* Layer.build(bff.browser);
      renderCopy(<CreateRoleFeature catalog={blankCatalog()} onCreated={() => {}} writesAvailable />);
      const user = userEvent.setup();
      yield* Effect.promise(() => user.type(screen.getByLabelText(/shell.accessAdmin.role.name/u), 'New role'));
      yield* Effect.promise(() => user.click(screen.getByRole('checkbox', { name: /createScopeCompany/u })));
      yield* Effect.promise(() => user.type(companyId(), 'not-a-company'));
      yield* Effect.promise(() => user.click(saveButton()));
      yield* Effect.promise(() => waitFor(() => expect(companyId().getAttribute('aria-invalid')).toBe('true')));
      expect(saveButton().hasAttribute('disabled')).toBe(true);
      yield* Effect.promise(() => user.type(companyId(), 'x'));
      expect(companyId().getAttribute('aria-invalid')).toBeNull();
      yield* settleRoleRequests;
    }).pipe(Effect.scoped);
    expect(accessRequests(bff)).toEqual([]);
  }),
);

it.effect('creation cannot use a nonblank template or an unavailable writer', () =>
  Effect.gen(function* refusedCreation() {
    const fixture = featureFixture();
    const bff = rolesBff({});
    yield* Effect.gen(function* unavailableWriter() {
      yield* Layer.build(bff.browser);
      const user = userEvent.setup();
      renderCopy(<CreateRoleFeature catalog={fixture.catalog} onCreated={() => {}} writesAvailable={false} />);
      const create = saveButton();
      expect(create.hasAttribute('disabled')).toBe(true);
      yield* Effect.promise(() => user.click(create));
      yield* settleRoleRequests;
    }).pipe(Effect.scoped);
    expect(accessRequests(bff)).toEqual([]);
  }),
);

it.effect('create role: typing writes nothing, Save writes once', () =>
  Effect.gen(function* createWritesOnSaveTest() {
    const created = { ...featureFixture().role, cells: [] };
    const bff = rolesBff({ createAccessRole: () => Effect.succeed(created) });
    const selected = Promise.withResolvers<GetAccessRoleResponse['role']>();
    const role = yield* Effect.gen(function* typeThenSave() {
      yield* Layer.build(bff.browser);
      const handleCreated = selected.resolve;
      renderCopy(<CreateRoleFeature catalog={blankCatalog()} onCreated={handleCreated} writesAvailable />);
      const user = userEvent.setup();
      yield* Effect.promise(() => user.type(screen.getByLabelText(/shell.accessAdmin.role.name/u), 'New role'));
      yield* settleRoleRequests;
      expect(accessRequests(bff)).toEqual([]);
      expect(saveButton().hasAttribute('disabled')).toBe(false);
      yield* Effect.promise(() => user.click(saveButton()));
      const selectedRole = yield* Effect.promise(() => selected.promise);
      yield* settleRoleRequests;
      return selectedRole;
    }).pipe(Effect.scoped);
    expect(role).toEqual(created);
    expect(accessRequests(bff).map((received) => received.endpoint)).toEqual(['createAccessRole']);
  }),
);

it.effect('create role: leaving with unsaved input asks first, Discard sends nothing', () =>
  Effect.gen(function* createLeaveAsksTest() {
    const bff = rolesBff({ createAccessRole: () => Effect.succeed({ ...featureFixture().role, cells: [] }) });
    yield* Effect.gen(function* typeThenLeave() {
      yield* Layer.build(bff.browser);
      const { router } = renderCopy(
        <CreateRoleFeature catalog={blankCatalog()} onCreated={() => {}} writesAvailable />,
      );
      const user = userEvent.setup();
      yield* Effect.promise(() => user.type(screen.getByLabelText(/shell.accessAdmin.role.name/u), 'New role'));
      // The router holds the navigation (a Shell link, browser Back) and the form asks.
      leavePage(router);
      const discard = yield* Effect.promise(() =>
        waitFor(() => roleAction('[data-leave-actions] button:nth-of-type(2)')),
      );
      expect(router.history.location.pathname).toBe(rolesPath);
      yield* Effect.promise(() => user.click(discard));
      yield* Effect.promise(() => waitFor(() => expect(router.history.location.pathname).toBe('/en')));
      yield* settleRoleRequests;
    }).pipe(Effect.scoped);
    expect(accessRequests(bff)).toEqual([]);
  }),
);

it.effect('tenant administration loads without a selected company and anonymous sessions do not issue role reads', () =>
  Effect.gen(function* tenantContextTest() {
    const fixture = featureFixture();
    const roleReads = {
      listAccessRoles: () => Effect.succeed({ items: [fixture.role], nextCursor: null }),
      listAccessRoleTemplates: () => Effect.succeed(fixture.catalog),
    } satisfies ShellBffScript;
    for (const { language, preferredLanguage } of [
      { language: 'en', preferredLanguage: 'cs' },
      { language: 'cs', preferredLanguage: 'en' },
    ]) {
      yield* resetBrowserSessionCache;
      const tenantBff = rolesBff(roleReads);
      const model = yield* Effect.andThen(
        Layer.build(tenantBff.browser),
        Effect.promise(() =>
          roleLoader({
            params: { lang: language },
            request: new Request(`https://app.example.test/${language}/access/roles`, {
              headers: { 'accept-language': preferredLanguage },
            }),
          }),
        ),
      ).pipe(Effect.scoped);
      expect(model.state).toBe('ready');
      const sessionRequest = tenantBff.requests.find(({ endpoint }) => endpoint === 'currentSession');
      expect(sessionRequest).toBeDefined();
      expect(sessionRequest?.acceptLanguage).toBeUndefined();
      const roleRequests = tenantBff.requests.filter((received) => received.endpoint.startsWith('listAccessRole'));
      const sentReads = roleRequests.map(({ acceptLanguage, body, endpoint, url }) => ({
        acceptLanguage,
        body,
        endpoint,
        url,
      }));
      // The two reads run concurrently; their order is not part of the contract.
      expect(sentReads).toHaveLength(2);
      expect(sentReads).toEqual(
        expect.arrayContaining([
          {
            acceptLanguage: language,
            body: { limit: 100 },
            endpoint: 'listAccessRoleTemplates',
            url: 'https://app.example.test/shell-super-app-api/shell/access/roles/templates',
          },
          {
            acceptLanguage: language,
            body: { limit: 100 },
            endpoint: 'listAccessRoles',
            url: 'https://app.example.test/shell-super-app-api/shell/access/roles/list',
          },
        ]),
      );
    }
    const anonymousBff = rolesBff({
      ...roleReads,
      currentSession: () => Effect.succeed(Schema.decodeUnknownSync(CurrentSessionSchema)({ state: 'anonymous' })),
    });
    yield* resetBrowserSessionCache;
    const anonymous = yield* Effect.andThen(
      Layer.build(anonymousBff.browser),
      loadRolePageModel({
        params: { lang: 'en' },
        request: new Request('https://app.example.test/en/access/roles'),
      }),
    ).pipe(Effect.scoped);
    expect(anonymous.state).toBe('unauthenticated');
    expect(anonymousBff.requests.map((received) => received.endpoint)).toEqual(['currentSession']);
  }),
);

it.effect('successful save remains visible and the next preview uses the returned revision', () =>
  Effect.gen(function* savedRevisionTest() {
    const fixture = featureFixture();
    const savedRole = yield* Schema.decodeUnknownEffect(AccessRoleSchema)({
      ...fixture.role,
      cells: fixture.response.cells,
      revision: 2,
      revisionId: '00000000-0000-4000-8000-000000000002',
    });
    const bff = rolesBff({
      previewAccessRoleEdit: () => Effect.succeed(fixture.response),
      saveAccessRoleEdit: () =>
        Effect.succeed({ added: fixture.response.added, affectedHolderCount: 3, removed: [], role: savedRole }),
    });
    const onSaved = rstest.fn<(role: typeof fixture.role) => void>();
    yield* Effect.gen(function* saveThenPreview() {
      yield* Layer.build(bff.browser);
      const { rerender } = renderCopy(
        <RoleEditorFeature
          catalog={fixture.catalog}
          initialRole={fixture.role}
          onRefresh={() => {}}
          onSaved={onSaved}
          writesAvailable
        />,
      );
      const user = userEvent.setup();
      yield* Effect.promise(() => user.click(roleAction('form button[type="submit"]')));
      yield* Effect.promise(() => waitFor(effectConfirmation));
      yield* Effect.promise(() => user.click(effectConfirmation()));
      yield* Effect.promise(() => user.click(saveButton()));
      yield* Effect.promise(() => screen.findByText('shell.accessAdmin.common.saved'));
      expect(onSaved).toHaveBeenCalledWith(savedRole);
      rerender(
        <RoleEditorFeature
          catalog={fixture.catalog}
          initialRole={savedRole}
          onRefresh={() => {}}
          onSaved={onSaved}
          writesAvailable
        />,
      );

      yield* Effect.promise(() => user.click(roleAction('form button[type="submit"]')));
      yield* Effect.promise(() => waitFor(effectConfirmation));
      yield* settleRoleRequests;
    }).pipe(Effect.scoped);
    const previews = accessRequests(bff).filter((received) => received.endpoint === 'previewAccessRoleEdit');
    expect(previews).toHaveLength(2);
    expect(previews.at(-1)).toMatchObject({
      acceptLanguage: 'en',
      body: { expectedRoleRevisionId: savedRole.revisionId },
    });
  }),
);

test('failure mapping keeps authentication, denial, conflict and retryable outage distinct', () => {
  const base = { detail: 'Test', title: 'Test', type: 'urn:test' };
  expect(roleErrorStatus({ ...base, _tag: 'AccessAdminAuthenticationRequired', status: 401 })).toBe('unauthenticated');
  expect(roleErrorStatus({ ...base, _tag: 'AccessAdminForbidden', status: 403 })).toBe('forbidden');
  expect(roleErrorStatus({ ...base, _tag: 'AccessAdminConflict', status: 409 })).toBe('conflict');
  expect(roleErrorStatus({ ...base, _tag: 'AccessAdminUnavailable', retryable: true, status: 503 })).toBe(
    'unavailable',
  );
});

/** The read cell of the editor, also while a closing dialog still hides the page from the accessibility tree. */
const readCell = () =>
  screen.getByRole<HTMLInputElement>('checkbox', { hidden: true, name: /commerce\.order\.order\.read/u });

it.effect('role edit: changed cells ask before leaving, Discard restores the saved role and sends nothing', () =>
  Effect.gen(function* editLeaveAsksTest() {
    const fixture = featureFixture();
    const bff = rolesBff({});
    yield* Effect.gen(function* editThenLeave() {
      yield* Layer.build(bff.browser);
      const { router } = renderCopy(
        <RoleEditorFeature
          catalog={fixture.catalog}
          initialRole={fixture.role}
          onRefresh={() => {}}
          onSaved={() => {}}
          writesAvailable
        />,
      );
      const user = userEvent.setup();
      leavePage(router);
      yield* Effect.promise(() => waitFor(() => expect(router.history.location.pathname).toBe('/en')));
      router.history.push(rolesPath);
      yield* Effect.promise(() => waitFor(() => expect(router.history.location.pathname).toBe(rolesPath)));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      const before = readCell().checked;
      yield* Effect.promise(() => user.click(readCell()));
      expect(saveButton().hasAttribute('disabled')).toBe(true);
      // The router holds the navigation and the editor asks.
      leavePage(router);
      const discard = yield* Effect.promise(() =>
        waitFor(() => roleAction('[data-leave-actions] button:nth-of-type(2)')),
      );
      expect(router.history.location.pathname).toBe(rolesPath);
      yield* Effect.promise(() => user.click(discard));
      yield* Effect.promise(() => waitFor(() => expect(router.history.location.pathname).toBe('/en')));
      yield* Effect.promise(() => waitFor(() => expect(readCell().checked).toBe(before)));
      // Restored: nothing is left to ask about, so the next navigation goes through at once.
      router.history.push(rolesPath);
      yield* Effect.promise(() => waitFor(() => expect(router.history.location.pathname).toBe(rolesPath)));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      yield* settleRoleRequests;
    }).pipe(Effect.scoped);
    expect(accessRequests(bff)).toEqual([]);
  }),
);
