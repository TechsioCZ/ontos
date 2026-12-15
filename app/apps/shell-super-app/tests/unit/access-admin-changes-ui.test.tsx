import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Deferred, Effect, Latch, Result, Schema } from 'effect';
import { afterEach, expect, it, rstest } from 'effect-rstest';
import { createInstance } from 'i18next';
import type { ReactNode } from 'react';

import {
  AccessDeclarationFactsSchema,
  DecideAccessChangesResponseSchema,
  ListAccessChangesResponseSchema,
  PreviewAccessChangesResponseSchema,
} from '../../shared/access-admin-api.ts';
import { SafeTenantIdentitySchema } from '../../shared/browser-api.ts';
import { changeItemView, liveChangesClient } from '../../src/routes/access-admin/changes/changes-bff-adapter.ts';
import { loadChangesPageModel } from '../../src/routes/[lang]/access/changes/changes-page-model.ts';
import { routeMeta } from '../../src/routes/[lang]/access/changes/route.meta.ts';
import type { AuthenticatedHomePageModel } from '../../src/routes/[lang]/home-page-model.ts';
import { businessShellTheme } from '../../src/routes/tenant-theme.ts';
import { ChangesClientFailure } from '../../src/routes/access-admin/changes/changes-client.ts';
import type { ChangesClient, ChangesListView } from '../../src/routes/access-admin/changes/changes-client.ts';
import { ChangeDeclaration, ChangeRoleDiff } from '../../src/routes/access-admin/changes/changes-diff.tsx';
import { ChangesFeature } from '../../src/routes/access-admin/changes/changes-feature.tsx';
import {
  canConfirmPreview,
  canPreviewDecision,
  isBatchEligible,
  previewMatchesSelection,
} from '../../src/routes/access-admin/changes/changes-model.ts';
import type { ChangeItemView, ChangePreviewView } from '../../src/routes/access-admin/changes/changes-model.ts';
import { makeShellBff } from '../support/shell-bff-double.ts';
import { ShellI18n } from '../support/shell-i18n.tsx';

/**
 * Real i18next with no copy: every key renders as itself, followed by the named effect or item the
 * view interpolates, so assertions name the exact key and value the view chose.
 */
const keyEcho = createInstance();
void keyEcho
  .use({
    name: 'keyWithValue',
    process: (
      value: string,
      _key: string | string[],
      options: { readonly effect?: string; readonly item?: string; readonly revision?: string; readonly role?: string },
    ) =>
      options.revision === undefined
        ? `${value}${options.effect ?? options.item ?? ''}`
        : `${value}${options.role} ${options.revision}`,
    type: 'postProcessor',
  })
  .init({ initAsync: false, lng: 'en', postProcess: ['keyWithValue'], resources: {} });
const ShellCopy = ({ children }: { readonly children: ReactNode }) => (
  <ShellI18n translations={keyEcho}>{children}</ShellI18n>
);

const routine: ChangeItemView = {
  addedCells: [],
  affectedHolders: ['Ada'],
  batchEligible: true,
  capabilityKey: 'core.shell.test.read',
  catalogSnapshotId: 'catalog-1',
  declaration: {},
  id: 'routine',
  kind: 'new',
  lineage: [],
  provenance: 'release-1',
  removedCells: [],
  risk: 'routine',
  roleNames: {},
  status: 'pending',
  suggestedRoleIds: ['role-readers'],
  suggestedRoles: ['Readers'],
  widening: false,
};
const sensitive: ChangeItemView = { ...routine, batchEligible: false, id: 'sensitive', risk: 'sensitive' };
const widening: ChangeItemView = { ...routine, id: 'widening', kind: 'declaration_changed', widening: true };
const another: ChangeItemView = { ...routine, capabilityKey: 'core.shell.other.read', id: 'another' };
const previewFor = (
  items: readonly ChangeItemView[],
  decision: ChangePreviewView['decision'] = 'adopt',
): ChangePreviewView => ({
  affectedHumanCount: 1,
  catalogSnapshotId: 'catalog-1',
  decision,
  effects: items
    .filter((item) => !isBatchEligible(item))
    .map((item) => ({ description: `Enable ${item.capabilityKey}`, itemId: item.id })),
  items,
  legalEntityId: null,
  requiresNamedEffect: items.some((item) => !isBatchEligible(item)),
  roleChanges: [],
  roleChoices: [],
  token: 'preview-1',
  undoSkips: [],
});
const makeClient = (items: readonly ChangeItemView[]): ChangesClient => ({
  decide: () => Effect.succeed({ legalEntityId: null, skipped: [] }),
  list: () => Effect.succeed({ items, nextCursor: null }),
  preview: (selected, decision) => Effect.succeed(previewFor(selected, decision)),
});
const show = (items: readonly ChangeItemView[], client: ChangesClient = makeClient(items), available = true) =>
  render(
    <ChangesFeature
      client={client}
      initial={{ items, nextCursor: null, writeAvailability: { available, reason: '' } }}
      initialNotice={null}
    />,
    { wrapper: ShellCopy },
  );
const key = (suffix: string) => `shell.accessAdmin.changes.${suffix}`;

afterEach(cleanup);

it.effect(
  'sends an explicit tenant target and retains the preview target echo without consulting Shell selection',
  () => {
    const company = '10000000-0000-4000-8000-000000000005';
    const bff = makeShellBff({
      previewAccessChanges: () =>
        Effect.succeed(
          Schema.decodeUnknownSync(PreviewAccessChangesResponseSchema)({
            affectedAgentCount: 0,
            affectedHumanCount: 0,
            individualItemIds: [],
            items: [],
            legalEntityId: company,
            previewToken: 'preview-1',
            requiresNamedEffect: false,
            roleChanges: [],
            skipped: [],
          }),
        ),
    });
    return Effect.gen(function* bindTenantTarget() {
      const item = {
        ...routine,
        catalogSnapshotId: '10000000-0000-4000-8000-000000000001',
        id: '10000000-0000-4000-8000-000000000002',
      };
      const preview = yield* liveChangesClient.preview([item], 'adopt');
      expect(bff.requests.map((received) => received.endpoint)).toEqual(['previewAccessChanges']);
      expect(bff.requests[0]?.body).toMatchObject({ legalEntityId: null });
      expect(preview.legalEntityId).toBe(company);
      expect(previewMatchesSelection(preview, [item], 'adopt')).toBe(false);
      const refused = yield* Effect.result(liveChangesClient.decide(preview, 'tenant-command'));
      expect(Result.isFailure(refused)).toBe(true);
      expect(bff.requests.map((received) => received.endpoint)).not.toContain('decideAccessChanges');
    }).pipe(Effect.provide(bff.layer));
  },
);

it.effect('binds adopt, decline and undo commands to null and retains their receipt target echo', () => {
  const catalogSnapshotId = '10000000-0000-4000-8000-000000000001';
  const bff = makeShellBff({
    decideAccessChanges: () =>
      Effect.succeed(
        Schema.decodeUnknownSync(DecideAccessChangesResponseSchema)({
          catalogSnapshotId,
          decisionIds: [],
          legalEntityId: null,
          skipped: [],
        }),
      ),
  });
  return Effect.gen(function* bindDecisionTargets() {
    const item = { ...routine, catalogSnapshotId, id: '10000000-0000-4000-8000-000000000002' };
    for (const decision of ['adopt', 'decline', 'undo'] as const) {
      const receipt = yield* liveChangesClient.decide(
        { ...previewFor([item], decision), catalogSnapshotId },
        'tenant-command',
      );
      expect(receipt.legalEntityId).toBeNull();
      expect(bff.requests.at(-1)).toMatchObject({
        body: { decision, legalEntityId: null },
        endpoint: 'decideAccessChanges',
        idempotencyKey: 'tenant-command',
      });
    }
    expect(bff.requests).toHaveLength(3);
  }).pipe(Effect.provide(bff.layer));
});

it('declares a private, non-indexable tenant system page with its own protected capability', () => {
  expect(routeMeta.public).toBe(false);
  expect(routeMeta.indexable).toBe(false);
  expect(routeMeta.entrypoint.authorization.kind).toBe('protected');
  expect(routeMeta.entrypoint.moduleKey).toBe('shell-super-app');
  expect(routeMeta.accessDeclaration.key).toBe('shell-super-app.access-changes.page');
});

it('lists exactly the declaration facts a release changed, before and after', () => {
  const before = Schema.decodeUnknownSync(AccessDeclarationFactsSchema)({
    capabilityKey: 'core.shell.test.read',
    kind: 'read',
    modes: ['run', 'propose'],
    risk: 'routine',
    selectors: ['assigned'],
  });
  render(
    <ShellCopy>
      <ChangeDeclaration declaration={{ after: { ...before, modes: ['run'], selectors: ['all'] }, before }} />
    </ShellCopy>,
  );
  expect(screen.getByRole('row', { name: /declaration\.modes/u }).textContent).toContain('mode.propose');
  expect(screen.getByRole('row', { name: /declaration\.selectors/u }).textContent).toContain('role.scopeAll');
  // Unchanged facts are not listed, so a change is never lost among them.
  expect(screen.queryByRole('row', { name: /declaration\.risk/u })).toBeNull();
  expect(screen.queryByRole('row', { name: /declaration\.permission/u })).toBeNull();
});

it('renders exact role revisions and before/after cells without claiming one revision per item', () => {
  render(
    <ChangeRoleDiff
      changes={[
        {
          after: [
            {
              amountCeiling: { currency: 'CZK', limitMinor: 12_500 },
              capabilityKey: 'core.shell.after.read',
              mode: 'run',
              selector: { _tag: 'all' },
            },
          ],
          before: [{ capabilityKey: 'core.shell.before.read', mode: 'propose', selector: { _tag: 'assigned' } }],
          expectedRevisionId: 'revision-1',
          roleId: 'role-1',
          roleName: 'Readers',
        },
      ]}
    />,
    { wrapper: ShellCopy },
  );
  expect(screen.getByText('revision-1')).toBeTruthy();
  expect(screen.getByText('core.shell.before.read')).toBeTruthy();
  expect(screen.getByText('core.shell.after.read')).toBeTruthy();
  expect(screen.getByText('shell.accessAdmin.mode.propose')).toBeTruthy();
  expect(screen.getByText('shell.accessAdmin.role.scopeAssigned')).toBeTruthy();
  expect(screen.getByText(key('amountCeiling'))).toBeTruthy();
  cleanup();
  render(<ChangeRoleDiff changes={[]} />, { wrapper: ShellCopy });
  expect(screen.getByText(key('noRoleChanges'))).toBeTruthy();
});

it('batches only explicitly eligible, non-widening routine pending items from the same release', () => {
  expect(canPreviewDecision([routine, another], 'adopt')).toBe(true);
  for (const unsafe of [
    sensitive,
    widening,
    { ...routine, widening: null },
    { ...routine, batchEligible: false },
    { ...routine, risk: 'critical' as const },
    { ...routine, catalogSnapshotId: 'other' },
  ]) {
    expect(canPreviewDecision([routine, unsafe], 'adopt')).toBe(false);
  }
  expect(canPreviewDecision([routine, another], 'decline')).toBe(false);
  expect(canPreviewDecision([routine, routine], 'adopt')).toBe(false);
  expect(canPreviewDecision([], 'adopt')).toBe(false);
});

it('uses authoritative widening and batch eligibility, not P1 risk-only classification', () => {
  const response = Schema.decodeUnknownSync(ListAccessChangesResponseSchema)({
    catalogSnapshotId: '10000000-0000-4000-8000-000000000001',
    items: [
      {
        addedCells: [],
        affectedAgentCount: 0,
        affectedHumanCount: 0,
        batchEligible: false,
        capabilityKey: 'core.shell.test.read',
        catalogSnapshotId: '10000000-0000-4000-8000-000000000001',
        declaration: {},
        holders: [],
        id: '10000000-0000-4000-8000-000000000002',
        kind: 'new',
        lineageFrom: [],
        removedCells: [],
        requiresIndividualDecision: false,
        risk: 'routine',
        status: 'pending',
        suggestedRoleIds: [],
        widens: true,
      },
    ],
    nextCursor: null,
    roles: [],
    writeAvailability: { available: false, reason: 'pending real-gate verification' },
  });
  for (const item of response.items) {
    const view = changeItemView(item, response.roles);
    expect(view.widening).toBe(true);
    expect(isBatchEligible(view)).toBe(false);
    expect(view.addedCells).toEqual([]);
    expect(view.removedCells).toEqual([]);
    expect(isBatchEligible(changeItemView({ ...item, batchEligible: true, widens: false }, response.roles))).toBe(true);
  }
});

it('refuses terminal undone items and permits only a single adopted item for undo', () => {
  const undone = { ...routine, status: 'undone' as const };
  for (const decision of ['adopt', 'decline', 'undo'] as const) {
    expect(canPreviewDecision([undone], decision)).toBe(false);
  }
  expect(canPreviewDecision([{ ...routine, status: 'adopted' }], 'undo')).toBe(true);
  expect(canPreviewDecision([routine], 'undo')).toBe(false);
});

it('requires a fresh, selection-bound preview and a named effect for an individual dangerous change', () => {
  const preview = previewFor([sensitive]);
  expect(canConfirmPreview(preview, [])).toBe(false);
  expect(canConfirmPreview(preview, [sensitive.id])).toBe(true);
  expect(canConfirmPreview({ ...preview, effects: [] }, [sensitive.id])).toBe(false);
  expect(canConfirmPreview({ ...preview, token: '' }, [sensitive.id])).toBe(false);
  expect(previewMatchesSelection(preview, [sensitive], 'adopt')).toBe(true);
  const companyEcho = { ...preview, legalEntityId: '10000000-0000-4000-8000-000000000005' };
  expect(previewMatchesSelection(companyEcho, [sensitive], 'adopt')).toBe(false);
  expect(canConfirmPreview(companyEcho, [sensitive.id])).toBe(false);
  expect(previewMatchesSelection(preview, [sensitive], 'decline')).toBe(false);
  expect(previewMatchesSelection(preview, [routine], 'adopt')).toBe(false);
  expect(previewMatchesSelection({ ...preview, catalogSnapshotId: 'old' }, [sensitive], 'adopt')).toBe(false);
});

it('offers no bulk selection for sensitive, critical, widening or undone items', () => {
  show([
    routine,
    sensitive,
    widening,
    { ...routine, id: 'critical', risk: 'critical' },
    { ...routine, id: 'undone', status: 'undone' },
  ]);
  expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  expect(screen.getByText(key('wideningWarning'))).toBeTruthy();
  expect(screen.getByText(key('undoneTerminal'))).toBeTruthy();
  expect(screen.queryByRole('button', { name: key('adopt') })).toBeNull();
});

it.effect('requires preview then explicit named confirmation before the write, never one click', () =>
  Effect.gen(function* confirmNamedEffect() {
    const user = userEvent.setup();
    const decided = yield* Latch.make();
    const decide = rstest.fn(() => decided.open.pipe(Effect.as({ legalEntityId: null, skipped: [] })));
    show([sensitive], { ...makeClient([sensitive]), decide });
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
    expect(decide).not.toHaveBeenCalled();
    const confirm = screen.getByRole('button', { name: key('adopt') });
    expect(confirm.hasAttribute('disabled')).toBe(true);
    yield* Effect.promise(() => user.click(screen.getByRole('checkbox')));
    expect(confirm.hasAttribute('disabled')).toBe(false);
    yield* Effect.promise(() => user.click(confirm));
    yield* decided.await;
    expect(decide).toHaveBeenCalledTimes(1);
    yield* Effect.promise(() => waitFor(() => expect(screen.queryByRole('button', { name: key('adopt') })).toBeNull()));
  }),
);

it.effect('invalidates a routine preview when the selection changes', () =>
  Effect.gen(function* invalidateSelection() {
    const user = userEvent.setup();
    const decide = rstest.fn(() => Effect.succeed({ legalEntityId: null, skipped: [] }));
    show([routine, another], { ...makeClient([routine, another]), decide });
    yield* Effect.promise(() =>
      user.click(screen.getByRole('checkbox', { name: `${key('selectItem')}${routine.capabilityKey}` })),
    );
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewBatch') })));
    expect(screen.getByRole('button', { name: key('adopt') })).toBeTruthy();
    yield* Effect.promise(() =>
      user.click(screen.getByRole('checkbox', { name: `${key('selectItem')}${another.capabilityKey}` })),
    );
    expect(screen.queryByRole('button', { name: key('adopt') })).toBeNull();
    expect(decide).not.toHaveBeenCalled();
  }),
);

const twoRoles: ChangeItemView = {
  ...routine,
  capabilityKey: 'core.shell.pair.read',
  id: 'pair',
  roleNames: { 'role-editors': 'Editors', 'role-readers': 'Readers' },
  suggestedRoleIds: ['role-readers', 'role-editors'],
  suggestedRoles: ['Readers', 'Editors'],
};

it.effect('previews a batch with the roles the person left checked, never every suggested one', () =>
  Effect.gen(function* batchRoleChoice() {
    const user = userEvent.setup();
    const preview = rstest.fn(makeClient([twoRoles, another]).preview);
    show([twoRoles, another], { ...makeClient([twoRoles, another]), preview });
    for (const item of [twoRoles, another]) {
      yield* Effect.promise(() =>
        user.click(screen.getByRole('checkbox', { name: `${key('selectItem')}${item.capabilityKey}` })),
      );
    }
    yield* Effect.promise(() => user.click(screen.getByRole('checkbox', { name: 'Editors' })));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewBatch') })));
    expect(preview.mock.calls.map((call) => call[2])).toEqual([[{ itemId: 'pair', roleIds: ['role-readers'] }]]);
  }),
);

it.effect('starts every suggested role checked for an item that Load more brings in', () =>
  Effect.gen(function* loadMoreDefaults() {
    const user = userEvent.setup();
    // A real request answers later: the form has already remounted by the time the page arrives.
    const page = yield* Deferred.make<ChangesListView>();
    const list = rstest.fn(() => Deferred.await(page));
    render(
      <ChangesFeature
        client={{ ...makeClient([routine]), list }}
        initial={{ items: [routine], nextCursor: 'page-2', writeAvailability: { available: true, reason: '' } }}
        initialNotice={null}
      />,
      { wrapper: ShellCopy },
    );
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('loadMore') })));
    yield* Deferred.succeed(page, { items: [twoRoles], nextCursor: null });
    for (const name of ['Readers', 'Editors']) {
      const box = yield* Effect.promise(() => screen.findByRole('checkbox', { name }));
      expect(box).toHaveProperty('checked', true);
    }
  }),
);

it.effect('discards a stale preview on 409 and requires refresh/review rather than retrying the write', () =>
  Effect.gen(function* refreshStalePreview() {
    const user = userEvent.setup();
    const decide = rstest.fn(() => Effect.fail(new ChangesClientFailure({ reason: 'stalePreview' })));
    const list = rstest.fn(() => Effect.succeed({ items: [routine], nextCursor: null }));
    show([routine], { ...makeClient([routine]), decide, list });
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('adopt') })));
    yield* Effect.promise(() =>
      waitFor(() => expect(screen.getByText('shell.accessAdmin.common.stalePreview')).toBeTruthy()),
    );
    expect(screen.queryByRole('button', { name: key('adopt') })).toBeNull();
    expect(decide).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: key('previewAdopt') }).hasAttribute('disabled')).toBe(true);
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: 'shell.accessAdmin.common.refresh' })));
    expect(list).toHaveBeenCalledTimes(1);
  }),
);

it.effect('shows undo skips and the no-revocation-restore explanation before confirmation', () =>
  Effect.gen(function* previewUndoSkips() {
    const user = userEvent.setup();
    const adopted = { ...routine, status: 'adopted' as const };
    show([adopted], {
      ...makeClient([adopted]),
      preview: (items, decision) =>
        Effect.succeed({
          ...previewFor(items, decision),
          undoSkips: [
            {
              capabilityKey: routine.capabilityKey,
              reason: 'cell_revoked_later' as const,
              roleId: 'role-1',
              slot: 'all',
            },
          ],
        }),
    });
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewUndo') })));
    expect(screen.getByText(key('undoHelp'))).toBeTruthy();
    expect(screen.getByText(key('noRevocationRestore'))).toBeTruthy();
    expect(screen.getByText(`${key('undoSkippedItem')}${routine.capabilityKey}`)).toBeTruthy();
    expect(screen.getByRole('button', { name: key('undo') }).hasAttribute('disabled')).toBe(true);
  }),
);

it.effect('does not claim that unknown undo skips are empty and displays returned skips after commit', () =>
  Effect.gen(function* undoReceiptSkips() {
    const user = userEvent.setup();
    const adopted = { ...routine, status: 'adopted' as const };
    const client: ChangesClient = {
      ...makeClient([adopted]),
      decide: () =>
        Effect.succeed({
          legalEntityId: null,
          skipped: [
            { capabilityKey: routine.capabilityKey, reason: 'cell_revoked_later', roleId: 'role-1', slot: 'all' },
          ],
        }),
      preview: (items, decision) => Effect.succeed({ ...previewFor(items, decision), undoSkips: null }),
    };
    show([adopted], client);
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewUndo') })));
    expect(screen.getByRole('button', { name: key('undo') }).hasAttribute('disabled')).toBe(true);
    yield* Effect.promise(() => user.click(screen.getByRole('checkbox')));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('undo') })));
    yield* Effect.promise(() =>
      waitFor(() => expect(screen.getByText(`${key('undoSkippedItem')}${routine.capabilityKey}`)).toBeTruthy()),
    );
    expect(screen.queryByText('cell_revoked_later')).toBeNull();
  }),
);

it.effect('decline remains an explicit two-step decision and never adopts an item', () =>
  Effect.gen(function* declineItem() {
    const user = userEvent.setup();
    const decide = rstest.fn(() => Effect.succeed({ legalEntityId: null, skipped: [] }));
    show([sensitive], { ...makeClient([sensitive]), decide });
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewDecline') })));
    expect(decide).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: key('adopt') })).toBeNull();
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('decline') })));
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ decision: 'decline' }), expect.any(String));
  }),
);

it.effect('keeps the server-closed writer disabled while allowing read-only previews', () =>
  Effect.gen(function* previewWithClosedWriter() {
    const user = userEvent.setup();
    const decide = rstest.fn(() => Effect.succeed({ legalEntityId: null, skipped: [] }));
    show([routine], { ...makeClient([routine]), decide }, false);
    expect(screen.getByText(key('writesUnavailable'))).toBeTruthy();
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
    expect(screen.getByRole('button', { name: key('adopt') }).hasAttribute('disabled')).toBe(true);
    expect(decide).not.toHaveBeenCalled();
  }),
);

it.effect('enables decisions only after a refreshed server availability allows them', () =>
  Effect.gen(function* observeServerAvailability() {
    const user = userEvent.setup();
    const client: ChangesClient = {
      ...makeClient([routine]),
      list: () =>
        Effect.succeed({ items: [routine], nextCursor: null, writeAvailability: { available: true, reason: '' } }),
    };
    show([routine], client, false);
    expect(screen.getByText(key('writesUnavailable'))).toBeTruthy();
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: 'shell.accessAdmin.common.refresh' })));
    expect(screen.queryByText(key('writesUnavailable'))).toBeNull();
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
    expect(screen.getByRole('button', { name: key('adopt') }).hasAttribute('disabled')).toBe(false);
  }),
);

it.effect('retains the selected items when the write gate becomes unavailable, without retrying the write', () =>
  Effect.gen(function* preserveUnavailableSelection() {
    const user = userEvent.setup();
    const decide = rstest.fn(() => Effect.fail(new ChangesClientFailure({ reason: 'unavailable' })));
    show([routine], { ...makeClient([routine]), decide });
    yield* Effect.promise(() => user.click(screen.getByRole('checkbox')));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewBatch') })));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('adopt') })));
    yield* Effect.promise(() =>
      waitFor(() => expect(screen.getByText('shell.accessAdmin.common.unavailable')).toBeTruthy()),
    );
    expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(true);
    expect(screen.queryByRole('button', { name: key('adopt') })).toBeNull();
    expect(decide).toHaveBeenCalledTimes(1);
  }),
);

const tenantShell: AuthenticatedHomePageModel = {
  contextState: 'selection_required',
  identity: Schema.decodeUnknownSync(SafeTenantIdentitySchema)({
    displayName: 'Ada',
    email: 'ada@example.test',
    principalId: '10000000-0000-4000-8000-000000000003',
    tenantId: '10000000-0000-4000-8000-000000000004',
  }),
  legalEntities: { items: [], state: 'available' },
  navigation: { items: [], state: 'available', unavailableDeployments: [] },
  state: 'authenticated',
  tenants: { items: [], state: 'available' },
  theme: businessShellTheme,
};

it.effect('loads tenant administration without requiring a selected company', () =>
  Effect.gen(function* loadTenantAdmin() {
    const list = rstest.fn(() => Effect.succeed({ items: [routine], nextCursor: null }));
    const model = yield* loadChangesPageModel(tenantShell, { ...makeClient([routine]), list });
    expect(list).toHaveBeenCalledTimes(1);
    expect(model.list.items).toHaveLength(1);
    expect(model.notice).toBeNull();
  }),
);

it.effect('does not query protected data for anonymous sessions and distinguishes 403 from 503', () =>
  Effect.gen(function* refuseAnonymous() {
    const list = rstest.fn(() => Effect.succeed({ items: [routine], nextCursor: null }));
    const anonymous = yield* loadChangesPageModel({ state: 'anonymous' }, { ...makeClient([routine]), list });
    expect(anonymous.notice).toBe('unauthenticated');
    expect(list).not.toHaveBeenCalled();
    for (const reason of ['forbidden', 'unavailable'] as const) {
      const model = yield* loadChangesPageModel(tenantShell, {
        ...makeClient([routine]),
        list: () => Effect.fail(new ChangesClientFailure({ reason })),
      });
      expect(model.notice).toBe(reason);
      expect(model.list.items).toEqual([]);
    }
  }),
);

it.effect('chooses a role, mode and record scope without a suggestion and reconsiders a tenant decline', () =>
  Effect.gen(function* reconsider() {
    const user = userEvent.setup();
    const after = Schema.decodeUnknownSync(AccessDeclarationFactsSchema)({
      capabilityKey: routine.capabilityKey,
      kind: 'read',
      modes: ['run', 'propose'],
      risk: 'routine',
      selectors: ['all', 'assigned'],
    });
    const item: ChangeItemView = {
      ...routine,
      declaration: { after },
      history: [{ decision: 'decline', id: 'decline-id', roles: [] }],
      roleNames: { readers: 'Readers' },
      status: 'declined',
      suggestedRoleIds: [],
      suggestedRoles: [],
    };
    const preview = rstest.fn(makeClient([item]).preview);
    show([item], { ...makeClient([item]), preview });
    const button = screen.getByRole('button', { name: key('reconsider') });
    expect(button.hasAttribute('disabled')).toBe(true);
    for (const name of ['Readers', 'shell.accessAdmin.mode.run', 'shell.accessAdmin.role.scopeAssigned']) {
      yield* Effect.promise(() => user.click(screen.getByRole('checkbox', { name })));
    }
    yield* Effect.promise(() => user.click(button));
    expect(preview.mock.calls.map((call) => call[2])).toEqual([
      [
        {
          itemId: item.id,
          modes: ['run'],
          reconsiderDeclineId: 'decline-id',
          roleIds: ['readers'],
          selector: 'assigned',
        },
      ],
    ]);
    expect(screen.getByRole('button', { name: key('adopt') })).toBeTruthy();
  }),
);

it('offers a server-approved new routine batch even when it adds cells', () => {
  expect(
    canPreviewDecision(
      [
        { ...routine, widening: true },
        { ...another, widening: true },
      ],
      'adopt',
    ),
  ).toBe(true);
});

it('does not present an unavailable backlog as an empty list', () => {
  render(
    <ChangesFeature client={makeClient([])} initial={{ items: [], nextCursor: null }} initialNotice="unavailable" />,
    { wrapper: ShellCopy },
  );
  expect(screen.queryByText(key('empty'))).toBeNull();
});

it.effect('previews a prior release item against the current head and echoes the exact choice when confirming', () => {
  const itemId = '10000000-0000-4000-8000-000000000002';
  const roleId = '10000000-0000-4000-8000-000000000003';
  const catalogSnapshotId = '10000000-0000-4000-8000-000000000001';
  const current = '10000000-0000-4000-8000-000000000004';
  const prior = '10000000-0000-4000-8000-000000000005';
  const item: ChangeItemView = {
    ...routine,
    catalogSnapshotId,
    currentCatalogSnapshotId: current,
    history: [{ decision: 'decline', id: prior, roles: [] }],
    id: itemId,
    status: 'declined',
  };
  const choices = [
    { itemId, modes: ['run'], reconsiderDeclineId: prior, roleIds: [roleId], selector: 'assigned' },
  ] as const;
  const bff = makeShellBff({
    decideAccessChanges: () =>
      Effect.succeed(
        Schema.decodeUnknownSync(DecideAccessChangesResponseSchema)({
          catalogSnapshotId: current,
          decisionIds: [],
          legalEntityId: null,
          skipped: [],
        }),
      ),
    previewAccessChanges: () =>
      Effect.succeed(
        Schema.decodeUnknownSync(PreviewAccessChangesResponseSchema)({
          affectedAgentCount: 0,
          affectedHumanCount: 0,
          individualItemIds: [],
          items: [
            {
              addedCells: [],
              affectedAgentCount: 0,
              affectedHumanCount: 0,
              batchEligible: false,
              capabilityKey: item.capabilityKey,
              catalogSnapshotId,
              declaration: {},
              holders: [],
              id: itemId,
              kind: 'new',
              lineageFrom: [],
              removedCells: [],
              requiresIndividualDecision: false,
              risk: 'routine',
              status: 'declined',
              suggestedRoleIds: [roleId],
              widens: true,
            },
          ],
          legalEntityId: null,
          previewToken: 'preview-token',
          requiresNamedEffect: false,
          roleChanges: [],
          skipped: [],
        }),
      ),
  });
  return Effect.gen(function* exactReconsideration() {
    const preview = yield* liveChangesClient.preview([item], 'adopt', choices);
    expect(previewMatchesSelection(preview, [item], 'adopt')).toBe(true);
    yield* liveChangesClient.decide(preview, 'intent-key');
    expect(bff.requests).toHaveLength(2);
    for (const request of bff.requests) {
      expect(request.body).toMatchObject({
        catalogSnapshotId: current,
        itemIds: [itemId],
        legalEntityId: null,
        roleChoices: choices,
      });
    }
  }).pipe(Effect.provide(bff.layer));
});

it.effect('reads back only the recorded role effects after a lost response and never retries automatically', () =>
  Effect.gen(function* lostResponse() {
    const user = userEvent.setup();
    const recorded: ChangeItemView = {
      ...twoRoles,
      history: [{ decision: 'adopt', id: 'decision', roles: [{ revisionId: 'revision-A', roleId: 'role-readers' }] }],
      status: 'adopted',
    };
    const decide = rstest.fn(() => Effect.fail(new ChangesClientFailure({ reason: 'unavailable' })));
    const list = rstest.fn(() => Effect.succeed({ items: [recorded], nextCursor: null }));
    show([twoRoles], { ...makeClient([twoRoles]), decide, list });
    yield* Effect.promise(() => user.click(screen.getByRole('checkbox', { name: 'Editors' })));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('adopt') })));
    yield* Effect.promise(() => screen.findByText(key('unconfirmed')));
    expect(screen.queryByText('shell.accessAdmin.common.saved')).toBeNull();
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: 'shell.accessAdmin.common.refresh' })));
    yield* Effect.promise(() => screen.findByText(key('history.adopt')));
    expect(screen.getByText(/revision-A/u).textContent).toContain('Readers');
    expect(screen.getByText(/revision-A/u).textContent).not.toContain('Editors');
    expect(screen.queryByRole('button', { name: key('previewAdopt') })).toBeNull();
    expect(decide).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
  }),
);

it('separates routine additions from routine removals in the same release', () => {
  const removal = { ...another, kind: 'removed' as const };
  expect(canPreviewDecision([routine, removal], 'adopt')).toBe(false);
  expect(canPreviewDecision([{ ...removal, id: 'other' }, removal], 'adopt')).toBe(true);
});

it.effect('binds an undo with no adoption item views to the selected adopted item and its confirmation', () => {
  const catalogSnapshotId = '10000000-0000-4000-8000-000000000001';
  const id = '10000000-0000-4000-8000-000000000002';
  const adopted: ChangeItemView = { ...sensitive, catalogSnapshotId, id, status: 'adopted' };
  const bff = makeShellBff({
    decideAccessChanges: () =>
      Effect.succeed(
        Schema.decodeUnknownSync(DecideAccessChangesResponseSchema)({
          catalogSnapshotId,
          decisionIds: [],
          legalEntityId: null,
          skipped: [],
        }),
      ),
    previewAccessChanges: () =>
      Effect.succeed(
        Schema.decodeUnknownSync(PreviewAccessChangesResponseSchema)({
          affectedAgentCount: 0,
          affectedHumanCount: 0,
          individualItemIds: [],
          items: [],
          legalEntityId: null,
          previewToken: 'undo-token',
          requiresNamedEffect: false,
          roleChanges: [],
          skipped: [],
        }),
      ),
  });
  return Effect.gen(function* confirmUndo() {
    const preview = yield* liveChangesClient.preview([adopted], 'undo');
    expect(previewMatchesSelection(preview, [adopted], 'undo')).toBe(true);
    expect(canConfirmPreview(preview, [])).toBe(false);
    expect(canConfirmPreview(preview, [id])).toBe(true);
    yield* liveChangesClient.decide(preview, 'undo-key');
    expect(bff.requests.at(-1)?.body).toMatchObject({
      catalogSnapshotId,
      decision: 'undo',
      itemIds: [id],
      previewToken: 'undo-token',
    });
  }).pipe(Effect.provide(bff.layer));
});
