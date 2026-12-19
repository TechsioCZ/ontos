import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Deferred, Effect, Latch, Option, Result, Schema } from 'effect';
import { afterEach, expect, it, rstest } from 'effect-rstest';
import { createInstance } from 'i18next';
import type { ReactNode } from 'react';

import {
  AccessChangeItemIdSchema,
  AccessDeclarationFactsSchema,
  AccessRoleIdSchema,
  DecideAccessChangesResponseSchema,
  ListAccessChangesResponseSchema,
  PreviewAccessChangesResponseSchema,
} from '../../shared/access-admin-api.ts';
import type { AccessChangeSchema } from '../../shared/access-admin-api.ts';
import {
  accessAdminConflictProblem,
  accessAdminForbiddenProblem,
  accessAdminUnavailableProblem,
} from '../../api/access-admin/session.ts';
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
  followsWithoutDecision,
  targetRoles,
} from '../../src/routes/access-admin/changes/changes-model.ts';
import type { ChangeItemView, ChangePreviewView } from '../../src/routes/access-admin/changes/changes-model.ts';
import {
  ChangesScopeSchema,
  forgetUnconfirmed,
  keepUnconfirmed,
  readUnconfirmed,
} from '../../src/routes/access-admin/changes/changes-unconfirmed-store.ts';
import type { ChangesScope } from '../../src/routes/access-admin/changes/changes-unconfirmed-store.ts';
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
      options: {
        readonly effect?: string;
        readonly item?: string;
        readonly items?: string;
        readonly release?: string;
        readonly revision?: string;
        readonly role?: string;
        readonly roles?: string;
      },
    ) =>
      options.revision === undefined
        ? `${value}${options.effect ?? options.item ?? options.items ?? options.roles ?? options.release ?? ''}`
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
const recorded = { catalogSnapshotId: 'catalog-1', decisionIds: [], legalEntityId: null, skipped: [] } as const;
const makeClient = (items: readonly ChangeItemView[]): ChangesClient => ({
  decide: () => Effect.succeed(recorded),
  list: () => Effect.succeed({ items, nextCursor: null }),
  preview: (selected, decision) => Effect.succeed(previewFor(selected, decision)),
});
const scopeOf = Schema.decodeUnknownSync(ChangesScopeSchema);
const owner = scopeOf({
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId: '20000000-0000-4000-8000-000000000002',
});
const show = (
  items: readonly ChangeItemView[],
  client: ChangesClient = makeClient(items),
  available = true,
  scope: ChangesScope = owner,
) =>
  render(
    <ChangesFeature
      client={client}
      initial={{ items, nextCursor: null, writeAvailability: { available, reason: '' } }}
      initialNotice={null}
      scope={scope}
    />,
    { wrapper: ShellCopy },
  );
const key = (suffix: string) => `shell.accessAdmin.changes.${suffix}`;

afterEach(() => {
  cleanup();
  globalThis.sessionStorage.clear();
});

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
        unchangeableRoleIds: [],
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
    const decide = rstest.fn(() => decided.open.pipe(Effect.as(recorded)));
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
    const decide = rstest.fn(() => Effect.succeed(recorded));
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
        scope={owner}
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
          ...recorded,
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
    const decide = rstest.fn(() => Effect.succeed(recorded));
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
    const decide = rstest.fn(() => Effect.succeed(recorded));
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
  navigation: { deniedAppIds: [], items: [], moduleIds: [], state: 'available', unavailableDeployments: [] },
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

it.each(['split', 'risk_changed'] as const)(
  'offers the role, mode and scope picker for a %s item that suggests no Role',
  (kind) => {
    const after = Schema.decodeUnknownSync(AccessDeclarationFactsSchema)({
      capabilityKey: routine.capabilityKey,
      kind: 'read',
      modes: ['run'],
      risk: 'sensitive',
      selectors: ['all'],
    });
    show([
      {
        ...sensitive,
        declaration: { after },
        kind,
        roleNames: { readers: 'Readers' },
        suggestedRoleIds: [],
        suggestedRoles: [],
      },
    ]);
    for (const name of ['Readers', 'shell.accessAdmin.mode.run']) {
      expect(screen.getByRole('checkbox', { name })).toBeTruthy();
    }
  },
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
    <ChangesFeature
      client={makeClient([])}
      initial={{ items: [], nextCursor: null }}
      initialNotice="unavailable"
      scope={owner}
    />,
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
              unchangeableRoleIds: [],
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
    const adoptedPair: ChangeItemView = {
      ...twoRoles,
      history: [{ decision: 'adopt', id: 'decision', roles: [{ revisionId: 'revision-A', roleId: 'role-readers' }] }],
      status: 'adopted',
    };
    const decide = rstest.fn(() => Effect.fail(new ChangesClientFailure({ reason: 'unavailable' })));
    const list = rstest.fn(() => Effect.succeed({ items: [adoptedPair], nextCursor: null }));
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

const WIRE = {
  catalog: '10000000-0000-4000-8000-000000000001',
  decision: '10000000-0000-4000-8000-000000000006',
  editors: '10000000-0000-4000-8000-000000000008',
  item: '10000000-0000-4000-8000-000000000002',
  later: '10000000-0000-4000-8000-000000000009',
  revision: '10000000-0000-4000-8000-000000000007',
  role: '10000000-0000-4000-8000-000000000003',
} as const;

const wireRole = (id: string, name: string, cells: readonly object[] = []) => ({
  catalogSnapshotId: WIRE.catalog,
  cells,
  holderCount: 1,
  id,
  name,
  provenance: 'manual',
  revision: 1,
  revisionId: WIRE.revision,
  scope: 'tenant',
});

/** The list the BFF answers before the decision commits, and after it did. */
const wireList = (
  committed: boolean,
  changed: Partial<typeof AccessChangeSchema.Encoded> = {},
  roles = [wireRole(WIRE.role, 'Readers')],
) =>
  Schema.decodeUnknownSync(ListAccessChangesResponseSchema)({
    catalogSnapshotId: WIRE.catalog,
    items: [
      {
        addedCells: [],
        affectedAgentCount: 0,
        affectedHumanCount: 0,
        batchEligible: false,
        capabilityKey: routine.capabilityKey,
        catalogSnapshotId: WIRE.catalog,
        declaration: {},
        history: committed
          ? [{ decision: 'adopt', id: WIRE.decision, roles: [{ revisionId: WIRE.revision, roleId: WIRE.role }] }]
          : [],
        holders: [],
        id: WIRE.item,
        kind: 'new',
        lineageFrom: [],
        namedEffect: 'Enable the sensitive read',
        removedCells: [],
        requiresIndividualDecision: true,
        risk: 'sensitive',
        status: committed ? 'adopted' : 'pending',
        suggestedRoleIds: [WIRE.role],
        unchangeableRoleIds: [],
        widens: true,
        ...changed,
      },
    ],
    nextCursor: null,
    roles,
    writeAvailability: { available: true, reason: '' },
  });

it.effect('keeps an unconfirmed decision and resends the identical request until it settles', () => {
  let committed = false;
  const bff = makeShellBff({
    decideAccessChanges: () =>
      Effect.suspend(() => {
        // The first decision commits and its reply is lost.
        if (!committed) {
          committed = true;
          return Effect.fail(accessAdminUnavailableProblem());
        }
        return Effect.succeed(
          Schema.decodeUnknownSync(DecideAccessChangesResponseSchema)({
            catalogSnapshotId: WIRE.catalog,
            decisionIds: [WIRE.decision],
            legalEntityId: null,
            skipped: [],
          }),
        );
      }),
    listAccessChanges: () => Effect.sync(() => wireList(committed)),
    previewAccessChanges: () =>
      Effect.sync(() =>
        Schema.decodeUnknownSync(PreviewAccessChangesResponseSchema)({
          affectedAgentCount: 0,
          affectedHumanCount: 1,
          individualItemIds: [WIRE.item],
          items: wireList(false).items,
          legalEntityId: null,
          previewToken: 'preview-token',
          requiresNamedEffect: true,
          roleChanges: [],
          skipped: [],
        }),
      ),
  });
  const decisions = () => bff.requests.filter(({ endpoint }) => endpoint === 'decideAccessChanges');
  return Effect.gen(function* recoverDroppedReply() {
    const user = userEvent.setup();
    const initial = wireList(false);
    show(
      initial.items.map((item) => changeItemView(item, initial.roles, initial.catalogSnapshotId)),
      liveChangesClient,
    );
    const press = (name: string) => Effect.promise(() => user.click(screen.getByRole('button', { name })));
    yield* press(key('previewAdopt'));
    yield* Effect.promise(() => screen.findByRole('button', { name: key('adopt') }));
    yield* Effect.promise(() => user.click(screen.getByRole('checkbox', { name: /confirmItem/u })));
    yield* press(key('adopt'));
    yield* Effect.promise(() => screen.findByText(key('unconfirmed')));
    // Reading back the history settles nothing: the identical request stays available.
    yield* press('shell.accessAdmin.common.refresh');
    yield* Effect.promise(() => screen.findByText(key('history.adopt')));
    yield* press(key('resendDecision'));
    yield* Effect.promise(() => screen.findByText(WIRE.decision));
    expect(decisions()).toHaveLength(2);
    expect(decisions()[1]?.body).toEqual(decisions()[0]?.body);
    expect(decisions()[1]?.idempotencyKey).toBe(decisions()[0]?.idempotencyKey);
    expect(decisions()[0]?.idempotencyKey).toBeTruthy();
    expect(screen.queryByRole('button', { name: key('resendDecision') })).toBeNull();
    expect(screen.queryByText(key('unconfirmed'))).toBeNull();
  }).pipe(Effect.provide(bff.browser));
});

const changedViews = (
  changed: Partial<typeof AccessChangeSchema.Encoded>,
  roles = [wireRole(WIRE.role, 'Readers')],
) => {
  const list = wireList(false, changed, roles);
  return list.items.map((item) => changeItemView(item, list.roles, list.catalogSnapshotId));
};

/** Readers holds the capability; Editors was suggested and has since lost its cell. */
const readersAndEditors = [
  wireRole(WIRE.role, 'Readers', [
    { capabilityKey: routine.capabilityKey, mode: 'run', selector: { _tag: 'assigned' } },
  ]),
  wireRole(WIRE.editors, 'Editors'),
];
const declaredAfter: typeof AccessDeclarationFactsSchema.Encoded = {
  capabilityKey: routine.capabilityKey,
  kind: 'read',
  modes: ['run', 'propose'],
  risk: 'routine',
  selectors: ['all', 'assigned'],
};

it('shows automatic Full access separately from selectable roles', () => {
  show([
    {
      ...sensitive,
      automaticRoleIds: ['role-full'],
      declaration: { after: Schema.decodeUnknownSync(AccessDeclarationFactsSchema)(declaredAfter) },
      followingRoleIds: ['role-full'],
      roleNames: { 'role-full': 'Plný přístup', 'role-readers': 'Readers' },
      suggestedRoleIds: [],
      suggestedRoles: [],
    },
  ]);
  expect(screen.getByText(`${key('automaticRoles')}Plný přístup`)).toBeTruthy();
  expect(screen.queryByRole('checkbox', { name: 'Plný přístup' })).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Readers' })).toBeTruthy();
});

it('names the next access release step for Full access the release step has not followed yet', () => {
  show([
    {
      ...sensitive,
      automaticPendingRoleIds: ['role-full'],
      automaticRoleIds: [],
      declaration: { after: Schema.decodeUnknownSync(AccessDeclarationFactsSchema)(declaredAfter) },
      followingRoleIds: ['role-full'],
      roleNames: { 'role-full': 'Plný přístup', 'role-readers': 'Readers' },
      suggestedRoleIds: [],
      suggestedRoles: [],
    },
  ]);
  expect(screen.getByText(`${key('automaticRolesPending')}Plný přístup`)).toBeTruthy();
  expect(screen.queryByText(`${key('automaticRoles')}Plný přístup`)).toBeNull();
  expect(screen.queryByRole('checkbox', { name: 'Plný přístup' })).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Readers' })).toBeTruthy();
});

const followed: ChangeItemView = {
  ...routine,
  automaticPendingRoleIds: [],
  automaticRoleIds: ['role-full'],
  batchEligible: false,
  followingRoleIds: ['role-full'],
  id: 'followed',
  roleNames: { 'role-full': 'Plný přístup' },
  suggestedRoleIds: [],
  suggestedRoles: [],
};

it('shows an item only Full access receives as applied, with nothing to decide', () => {
  show([followed]);
  expect(screen.getByText(key('appliedByRelease'))).toBeTruthy();
  expect(screen.getByText(`${key('automaticRoles')}Plný přístup`)).toBeTruthy();
  expect(screen.queryByText(key('noSuggestedRole'))).toBeNull();
  expect(screen.queryByRole('button', { name: key('previewDecline') })).toBeNull();
  expect(screen.queryByRole('button', { name: key('previewAdopt') })).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('excludes a batch-eligible item only Full access receives from batch selection', () => {
  show([{ ...followed, batchEligible: true }, another]);
  expect(screen.queryByRole('checkbox', { name: `${key('selectItem')}${followed.capabilityKey}` })).toBeNull();
  expect(screen.getByRole('checkbox', { name: `${key('selectItem')}${another.capabilityKey}` })).toBeTruthy();
});

it('keeps an item waiting for the access release step pending, still with nothing to decide', () => {
  show([{ ...followed, automaticPendingRoleIds: ['role-full'], automaticRoleIds: [] }]);
  expect(screen.getByText(key('status.pending'))).toBeTruthy();
  expect(screen.getByText(`${key('automaticRolesPending')}Plný přístup`)).toBeTruthy();
  expect(screen.queryByText(key('appliedByRelease'))).toBeNull();
  expect(screen.queryByRole('button', { name: key('previewDecline') })).toBeNull();
});

it('shows no automatic line on a decided item', () => {
  show([
    { ...routine, automaticRoleIds: ['role-full'], roleNames: { 'role-full': 'Plný přístup' }, status: 'adopted' },
  ]);
  expect(screen.queryByText(`${key('automaticRoles')}Plný přístup`)).toBeNull();
});

it('requires a pending automatic change without an adoption target to skip a decision', () => {
  expect(followsWithoutDecision(followed)).toBe(true);
  expect(
    followsWithoutDecision({
      ...followed,
      declaration: { after: Schema.decodeUnknownSync(AccessDeclarationFactsSchema)(declaredAfter) },
      roleNames: { ...followed.roleNames, 'role-readers': 'Readers' },
    }),
  ).toBe(false);
  expect(followsWithoutDecision({ ...followed, status: 'declined' })).toBe(false);
  expect(followsWithoutDecision({ ...followed, automaticRoleIds: [] })).toBe(false);
  expect(followsWithoutDecision({ ...followed, supersededByCatalogSnapshotId: 'catalog-2' })).toBe(false);
});

it('takes the automatic Full access facts from Core and keeps that role out of adoption', () => {
  const FULL = '10000000-0000-4000-8000-00000000000a';
  const COPY = '10000000-0000-4000-8000-00000000000b';
  for (const item of wireList(false, {
    automaticPendingRoleIds: [FULL],
    automaticRoleIds: [],
    declaration: { after: declaredAfter },
    suggestedRoleIds: [],
  }).items) {
    const full = {
      ...wireRole(FULL, 'Plný přístup'),
      cells: [{ capabilityKey: item.capabilityKey, mode: 'run', selector: { _tag: 'all' } }],
      provenance: 'template',
      templateKey: 'full_access',
    } as const;
    const copy = { ...full, id: COPY, provenance: 'customer_changed' };
    const view = changeItemView(item, [full, copy]);
    expect([view.automaticRoleIds, view.automaticPendingRoleIds]).toEqual([[], [FULL]]);
    expect(view.followingRoleIds).toEqual([FULL]);
    expect(targetRoles(view)).not.toContain(FULL);
    expect(targetRoles(view)).toContain(COPY);
  }
  for (const item of wireList(false, { automaticPendingRoleIds: [], automaticRoleIds: [FULL] }).items) {
    expect(
      changeItemView(item, [
        { ...wireRole(FULL, 'Plný přístup'), cells: [], provenance: 'template', templateKey: 'full_access' },
      ]).automaticRoleIds,
    ).toEqual([FULL]);
  }
});

it.effect('asks for a stated effect, or a cleared Role, when a selected Role has nothing to preserve', () =>
  Effect.gen(function* emptyRoleNeedsEffect() {
    const user = userEvent.setup();
    const items = changedViews(
      {
        declaration: { after: declaredAfter },
        kind: 'declaration_changed',
        suggestedRoleIds: [WIRE.role, WIRE.editors],
      },
      readersAndEditors,
    );
    const preview = rstest.fn(makeClient(items).preview);
    show(items, { ...makeClient(items), preview });
    const button = () => screen.getByRole('button', { name: key('previewAdopt') });
    const check = (name: string) => Effect.promise(() => user.click(screen.getByRole('checkbox', { name })));
    expect(screen.getByText(`${key('emptyRoleChoose')}Editors`)).toBeTruthy();
    expect(button().hasAttribute('disabled')).toBe(true);
    // A stated mode and record scope is an explicit effect for every chosen Role.
    yield* check('shell.accessAdmin.mode.run');
    yield* check('shell.accessAdmin.role.scopeAssigned');
    expect(screen.queryByText(`${key('emptyRoleChoose')}Editors`)).toBeNull();
    expect(button().hasAttribute('disabled')).toBe(false);
    yield* check('shell.accessAdmin.mode.run');
    yield* check('shell.accessAdmin.role.scopeAssigned');
    yield* check('Editors');
    yield* Effect.promise(() => user.click(button()));
    expect(preview.mock.calls.map((call) => call[2])).toEqual([[{ itemId: WIRE.item, roleIds: [WIRE.role] }]]);
  }),
);

/** A new capability offered to both Roles, some of which held it before. */
const offeredAgain = (unchangeableRoleIds: readonly string[]) =>
  changedViews(
    { declaration: { after: declaredAfter }, suggestedRoleIds: [WIRE.role, WIRE.editors], unchangeableRoleIds },
    readersAndEditors,
  );

it.effect('leaves a Role that held a new capability unchecked and disabled, and says why by name', () =>
  Effect.gen(function* unchangeableRole() {
    const user = userEvent.setup();
    const items = offeredAgain([WIRE.role]);
    const preview = rstest.fn(makeClient(items).preview);
    show(items, { ...makeClient(items), preview });
    const readers = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Readers' });
    expect(readers.checked).toBe(false);
    expect(readers.disabled).toBe(true);
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Editors' }).checked).toBe(true);
    expect(screen.getByText(`${key('unchangeableRoles')}Readers`)).toBeTruthy();
    expect(screen.queryByText(key('noRoleLeft'))).toBeNull();
    yield* Effect.promise(() => user.click(screen.getByRole('checkbox', { name: 'shell.accessAdmin.mode.run' })));
    yield* Effect.promise(() =>
      user.click(screen.getByRole('checkbox', { name: 'shell.accessAdmin.role.scopeAssigned' })),
    );
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
    expect(preview.mock.calls.map((call) => call[2])).toEqual([
      [{ itemId: WIRE.item, modes: ['run'], roleIds: [WIRE.editors], selector: 'assigned' }],
    ]);
  }),
);

it.effect('offers only a decline when no Role can take a new capability', () =>
  Effect.gen(function* noRoleLeft() {
    const user = userEvent.setup();
    const items = offeredAgain([WIRE.role, WIRE.editors]);
    const preview = rstest.fn(makeClient(items).preview);
    show(items, { ...makeClient(items), preview });
    expect(screen.getByText(`${key('unchangeableRoles')}Readers, Editors`)).toBeTruthy();
    expect(screen.getByText(key('noRoleLeft'))).toBeTruthy();
    expect(screen.queryByText(key('chooseOneRole'))).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'shell.accessAdmin.mode.run' })).toBeNull();
    expect(screen.getByRole('button', { name: key('previewAdopt') }).hasAttribute('disabled')).toBe(true);
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewDecline') })));
    expect(preview.mock.calls.map((call) => call[1])).toEqual(['decline']);
  }),
);

it.effect('previews a rename, split or risk change with a Role that has nothing to carry over', () =>
  Effect.gen(function* acknowledgedRename() {
    const user = userEvent.setup();
    for (const kind of ['renamed', 'split', 'risk_changed'] as const) {
      const items = changedViews({ declaration: { after: declaredAfter }, kind });
      const preview = rstest.fn(makeClient(items).preview);
      show(items, { ...makeClient(items), preview });
      expect(items[0]?.emptyRoleIds).toEqual([]);
      expect(screen.queryByText(`${key('emptyRoleChoose')}Readers`)).toBeNull();
      yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
      expect(preview).toHaveBeenCalledTimes(1);
      cleanup();
    }
  }),
);

it.effect('carries a parent grant over without stated modes, and asks them for a Role that holds no parent', () =>
  Effect.gen(function* carriedParent() {
    const user = userEvent.setup();
    const parent = 'core.shell.test.parent';
    const items = changedViews(
      { declaration: { after: declaredAfter }, kind: 'split', lineageFrom: [parent], suggestedRoleIds: [] },
      [
        wireRole(WIRE.role, 'Readers', [{ capabilityKey: parent, mode: 'run', selector: { _tag: 'all' } }]),
        wireRole(WIRE.editors, 'Editors'),
      ],
    );
    expect(items[0]?.emptyRoleIds).toEqual([WIRE.editors]);
    const preview = rstest.fn(makeClient(items).preview);
    show(items, { ...makeClient(items), preview });
    const check = (name: string) => Effect.promise(() => user.click(screen.getByRole('checkbox', { name })));
    yield* check('Editors');
    expect(screen.getByText(`${key('emptyRoleChoose')}Editors`)).toBeTruthy();
    yield* check('Editors');
    yield* check('Readers');
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
    expect(preview.mock.calls[0]?.[2]).toEqual([{ itemId: items[0]?.id, roleIds: [WIRE.role] }]);
  }),
);

it('asks a changed declaration again when the release no longer supports the held scope', () => {
  const [changed] = changedViews(
    { declaration: { after: { ...declaredAfter, selectors: ['all'] } }, kind: 'declaration_changed' },
    readersAndEditors,
  );
  expect(changed?.emptyRoleIds).toEqual([WIRE.role, WIRE.editors]);
});

it('records in history which Roles were selected and which only acknowledged', () => {
  show(
    changedViews(
      {
        history: [
          {
            decision: 'adopt',
            id: WIRE.decision,
            roles: [{ revisionId: WIRE.revision, roleId: WIRE.role }],
            selection: { acknowledgedRoleIds: [WIRE.editors], roleIds: [WIRE.role, WIRE.editors] },
          },
        ],
        status: 'adopted',
      },
      readersAndEditors,
    ),
  );
  expect(screen.getByText(`${key('selectedRoles')}Readers, Editors`)).toBeTruthy();
  expect(screen.getByText(`${key('acknowledgedRoles')}Editors`)).toBeTruthy();
});

it.effect('repeats the widening warning on the preview of a changed effect', () =>
  Effect.gen(function* warnOnPreview() {
    const user = userEvent.setup();
    show([widening]);
    expect(screen.getAllByText(key('wideningWarning'))).toHaveLength(1);
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
    expect(screen.getAllByText(key('wideningWarning'))).toHaveLength(2);
  }),
);

it.effect('shows a superseded offer as it was made, refuses its adoption and still declines it', () =>
  Effect.gen(function* supersededOffer() {
    const user = userEvent.setup();
    const items = changedViews({
      addedCells: [
        { cell: { capabilityKey: routine.capabilityKey, mode: 'run', selector: { _tag: 'all' } }, roleId: WIRE.role },
      ],
      batchEligible: true,
      requiresIndividualDecision: false,
      risk: 'routine',
      supersededByCatalogSnapshotId: WIRE.later,
      widens: false,
    });
    // The fixture's preview must name the release these items were read at.
    const preview = rstest.fn((...[selected, decision]: Parameters<ChangesClient['preview']>) =>
      Effect.succeed({ ...previewFor(selected, decision), catalogSnapshotId: WIRE.catalog }),
    );
    show(items, { ...makeClient(items), preview });
    expect(screen.getByText(`${key('superseded')}${WIRE.later}`)).toBeTruthy();
    expect(screen.getByText(`${key('offeredBy')}${WIRE.catalog}`)).toBeTruthy();
    expect(screen.getByText(routine.capabilityKey, { selector: 'span' })).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole('button', { name: key('previewAdopt') }).hasAttribute('disabled')).toBe(true);
    expect(canPreviewDecision(items, 'adopt')).toBe(false);
    expect(
      canPreviewDecision(
        items.map((item) => ({ ...item, status: 'adopted' as const })),
        'undo',
      ),
    ).toBe(true);
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewDecline') })));
    expect(preview.mock.calls.map((call) => call[1])).toEqual(['decline']);
    expect(screen.getByRole('button', { name: key('decline') }).hasAttribute('disabled')).toBe(false);
  }),
);

it.effect('sends the reviewed release with a decline and says why a stale one was refused', () => {
  const bff = makeShellBff({
    decideAccessChanges: () => Effect.fail(accessAdminConflictProblem('the release moved')),
    listAccessChanges: () => Effect.sync(() => wireList(false)),
  });
  return Effect.gen(function* refuseStaleDecline() {
    const user = userEvent.setup();
    const initial = wireList(false);
    show(
      initial.items.map((item) => changeItemView(item, initial.roles, initial.catalogSnapshotId)),
      liveChangesClient,
    );
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewDecline') })));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('decline') })));
    yield* Effect.promise(() => screen.findByText(key('staleFingerprint')));
    expect(bff.requests.at(-1)?.body).toMatchObject({ catalogSnapshotId: WIRE.catalog, decision: 'decline' });
    // A refused first attempt wrote nothing, so there is nothing to send again.
    expect(screen.queryByRole('button', { name: key('resendDecision') })).toBeNull();
  }).pipe(Effect.provide(bff.browser));
});

it.effect('keeps an unconfirmed decision through a refused resend until the administrator discards it', () =>
  Effect.gen(function* discardUnconfirmed() {
    const user = userEvent.setup();
    let attempts = 0;
    const decide = rstest.fn(() =>
      Effect.suspend(() => {
        attempts += 1;
        return Effect.fail(new ChangesClientFailure({ reason: attempts === 1 ? 'unavailable' : 'stalePreview' }));
      }),
    );
    const list = () =>
      Effect.succeed({
        items: [routine, another],
        nextCursor: null,
        writeAvailability: { available: true, reason: '' },
      });
    show([routine, another], { ...makeClient([routine, another]), decide, list });
    const press = (name: string) => Effect.promise(() => user.click(screen.getByRole('button', { name })));
    const [adopt] = screen.getAllByRole('button', { name: key('previewAdopt') });
    yield* Effect.promise(async () => (adopt === undefined ? undefined : await user.click(adopt)));
    yield* press(key('adopt'));
    yield* Effect.promise(() => screen.findByRole('button', { name: key('resendDecision') }));
    yield* press('shell.accessAdmin.common.refresh');
    // No further change can be previewed while this one is unconfirmed.
    for (const button of screen.getAllByRole('button', { name: key('previewAdopt') })) {
      expect(button.hasAttribute('disabled')).toBe(true);
    }
    yield* press(key('resendDecision'));
    yield* Effect.promise(() => screen.findByText('shell.accessAdmin.common.stalePreview'));
    expect(screen.getByRole('button', { name: key('resendDecision') })).toBeTruthy();
    yield* press(key('discardDecision'));
    expect(screen.queryByRole('button', { name: key('resendDecision') })).toBeNull();
    expect(decide).toHaveBeenCalledTimes(2);
  }),
);

it.effect('states what a read-back of an older decision cannot prove', () =>
  Effect.gen(function* recoveredReceipt() {
    const user = userEvent.setup();
    show([routine], {
      ...makeClient([routine]),
      decide: () =>
        Effect.succeed({
          ...recorded,
          decisionIds: [WIRE.decision],
          recovery: { recordedBy: 'previous_release', unproven: ['catalog_release', 'request_payload'] },
        }),
    });
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('adopt') })));
    yield* Effect.promise(() => screen.findByText(key('receipt.recovered')));
    expect(screen.getByText(key('receipt.unproven.catalog_release'))).toBeTruthy();
    expect(screen.getByText(key('receipt.unproven.request_payload'))).toBeTruthy();
    expect(screen.getByText(WIRE.decision)).toBeTruthy();
    // An unproven release is never presented as the recorded one.
    expect(screen.queryByText(`${key('receipt.release')}catalog-1`)).toBeNull();
  }),
);

it('shows whether a release changed which admin page admits a company administrator', () => {
  const declared: typeof AccessDeclarationFactsSchema.Encoded = {
    ...declaredAfter,
    kind: 'admin',
    modes: ['run'],
    risk: 'sensitive',
    selectors: [],
  };
  const before = Schema.decodeUnknownSync(AccessDeclarationFactsSchema)({ ...declared, admitsAdminSurface: false });
  const after = Schema.decodeUnknownSync(AccessDeclarationFactsSchema)({ ...declared, admitsAdminSurface: true });
  render(
    <ShellCopy>
      <ChangeDeclaration declaration={{ after, before }} />
    </ShellCopy>,
  );
  const row = screen.getByRole('row', { name: /declaration\.admitsAdminSurface/u });
  expect(row.textContent).toContain(key('declaration.no'));
  expect(row.textContent).toContain(key('declaration.yes'));
});

it('says that a path removed from a field group stays hidden', () => {
  const group: typeof AccessDeclarationFactsSchema.Encoded = { ...declaredAfter, kind: 'field_read', modes: ['run'] };
  const before = Schema.decodeUnknownSync(AccessDeclarationFactsSchema)({ ...group, fields: ['bonus', 'salary'] });
  const after = Schema.decodeUnknownSync(AccessDeclarationFactsSchema)({ ...group, fields: ['salary'] });
  const view = render(
    <ShellCopy>
      <ChangeDeclaration declaration={{ after, before }} />
    </ShellCopy>,
  );
  expect(screen.getByText(key('declaration.fieldsRemoved'), { exact: false })).toBeTruthy();
  // A removed group takes its paths with it, and they stay hidden too.
  view.rerender(
    <ShellCopy>
      <ChangeDeclaration declaration={{ before }} />
    </ShellCopy>,
  );
  expect(screen.getByText(key('declaration.fieldsRemoved'), { exact: false })).toBeTruthy();
  // Nothing was taken away, so nothing is said.
  view.rerender(
    <ShellCopy>
      <ChangeDeclaration declaration={{ after: before, before: after }} />
    </ShellCopy>,
  );
  expect(screen.queryByText(key('declaration.fieldsRemoved'), { exact: false })).toBeNull();
});

/** A decision preview of the one wire item, as the BFF answers it. */
const wirePreview = () =>
  Schema.decodeUnknownSync(PreviewAccessChangesResponseSchema)({
    affectedAgentCount: 0,
    affectedHumanCount: 1,
    individualItemIds: [WIRE.item],
    items: wireList(false).items,
    legalEntityId: null,
    previewToken: 'preview-token',
    requiresNamedEffect: true,
    roleChanges: [],
    skipped: [],
  });
const wireReceipt = () =>
  Schema.decodeUnknownSync(DecideAccessChangesResponseSchema)({
    catalogSnapshotId: WIRE.catalog,
    decisionIds: [WIRE.decision],
    legalEntityId: null,
    skipped: [],
  });
const wireItems = () => {
  const list = wireList(false);
  return list.items.map((item) => changeItemView(item, list.roles, list.catalogSnapshotId));
};
/** The live adapter over a BFF whose first decision reply is lost. */
const droppedReply = () => {
  let attempts = 0;
  return makeShellBff({
    decideAccessChanges: () =>
      Effect.suspend(() => {
        attempts += 1;
        return attempts === 1 ? Effect.fail(accessAdminUnavailableProblem()) : Effect.succeed(wireReceipt());
      }),
    listAccessChanges: () => Effect.sync(() => wireList(false)),
    previewAccessChanges: () => Effect.sync(wirePreview),
  });
};
const sendAdoption = Effect.fnUntraced(function* sendNamedAdoption() {
  const user = userEvent.setup();
  yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
  yield* Effect.promise(() => screen.findByRole('button', { name: key('adopt') }));
  yield* Effect.promise(() => user.click(screen.getByRole('checkbox', { name: /confirmItem/u })));
  yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('adopt') })));
});
const press = (name: string) => Effect.promise(() => userEvent.setup().click(screen.getByRole('button', { name })));
const resendButton = () => screen.queryByRole('button', { name: key('resendDecision') });
const keptAdoption = `${key('keptRequest.adopt')}${routine.capabilityKey}`;
const denyStorage = () => {
  throw new DOMException('denied', 'SecurityError');
};
/** The facts name the suggested Role; a refused read empties the list, so only the panel could show them. */
const suggestedRoleFacts = () => screen.queryAllByText('Readers', { selector: 'dd' });

it.effect('restores an unconfirmed decision after a reload and sends the identical request again', () => {
  const bff = droppedReply();
  const decisions = () => bff.requests.filter(({ endpoint }) => endpoint === 'decideAccessChanges');
  return Effect.gen(function* recoverAfterReload() {
    show(wireItems(), liveChangesClient);
    yield* sendAdoption();
    yield* Effect.promise(() => screen.findByText(key('unconfirmed')));
    // Only the request is kept: no Role names, holders or other listed facts.
    expect(globalThis.sessionStorage).toHaveLength(1);
    expect(globalThis.sessionStorage.getItem(globalThis.sessionStorage.key(0) ?? '')).not.toContain('Readers');
    cleanup();
    show(wireItems(), liveChangesClient);
    yield* Effect.promise(() => screen.findByText(keptAdoption));
    expect(screen.getByRole('button', { name: key('discardDecision') })).toBeTruthy();
    // It blocks further previews exactly as before the reload.
    expect(screen.getByRole('button', { name: key('previewAdopt') }).hasAttribute('disabled')).toBe(true);
    yield* press(key('resendDecision'));
    yield* Effect.promise(() => screen.findByText(WIRE.decision));
    expect(decisions()).toHaveLength(2);
    expect(decisions()[1]?.body).toEqual(decisions()[0]?.body);
    expect(decisions()[1]?.idempotencyKey).toBe(decisions()[0]?.idempotencyKey);
    expect(resendButton()).toBeNull();
    expect(globalThis.sessionStorage).toHaveLength(0);
  }).pipe(Effect.provide(bff.browser));
});

it.effect('replays a decline, which carries no preview token, unchanged after a reload', () => {
  const bff = droppedReply();
  const decisions = () => bff.requests.filter(({ endpoint }) => endpoint === 'decideAccessChanges');
  return Effect.gen(function* recoverDecline() {
    show(wireItems(), liveChangesClient);
    yield* press(key('previewDecline'));
    yield* press(key('decline'));
    yield* Effect.promise(() => screen.findByRole('button', { name: key('resendDecision') }));
    cleanup();
    show(wireItems(), liveChangesClient);
    yield* Effect.promise(() => screen.findByText(`${key('keptRequest.decline')}${routine.capabilityKey}`));
    yield* press(key('resendDecision'));
    yield* Effect.promise(() => screen.findByText(WIRE.decision));
    expect(decisions()[1]?.body).toEqual(decisions()[0]?.body);
    expect(decisions()[1]?.idempotencyKey).toBe(decisions()[0]?.idempotencyKey);
  }).pipe(Effect.provide(bff.browser));
});

it('keeps every chosen Role effect of a kept adoption', () => {
  const kept = {
    idempotencyKey: 'command-1',
    request: {
      catalogSnapshotId: WIRE.catalog,
      decision: 'adopt' as const,
      effects: [{ description: 'Enable the sensitive read', itemId: WIRE.item }],
      items: [{ capabilityKey: routine.capabilityKey, id: WIRE.item }],
      legalEntityId: null,
      roleChoices: [
        {
          itemId: WIRE.item,
          modes: ['run' as const, 'propose' as const],
          reconsiderDeclineId: WIRE.decision,
          roleIds: [WIRE.role, WIRE.editors],
          selector: 'assigned' as const,
        },
      ],
      token: 'preview-token',
    },
  };
  expect(keepUnconfirmed(owner, kept)).toBe(true);
  expect(Option.getOrUndefined(readUnconfirmed(owner))).toEqual(kept);
  forgetUnconfirmed(owner, 'another-command');
  expect(Option.isSome(readUnconfirmed(owner))).toBe(true);
  forgetUnconfirmed(owner, kept.idempotencyKey);
  expect(Option.isNone(readUnconfirmed(owner))).toBe(true);
});

it.effect('keeps a decision that was still in flight when the page was left', () => {
  const bff = droppedReply();
  return Effect.gen(function* leaveInFlight() {
    const sending = yield* Latch.make();
    show(wireItems(), { ...liveChangesClient, decide: () => sending.open.pipe(Effect.andThen(Effect.never)) });
    yield* sendAdoption();
    yield* sending.await;
    cleanup();
    show(wireItems(), liveChangesClient);
    yield* Effect.promise(() => screen.findByText(keptAdoption));
    expect(resendButton()).toBeTruthy();
  }).pipe(Effect.provide(bff.browser));
});

it.effect('never shows a kept decision to another tenant or principal', () => {
  const bff = droppedReply();
  return Effect.gen(function* isolateScopes() {
    show(wireItems(), liveChangesClient);
    yield* sendAdoption();
    yield* Effect.promise(() => screen.findByRole('button', { name: key('resendDecision') }));
    cleanup();
    for (const other of [
      scopeOf({ ...owner, tenantId: '20000000-0000-4000-8000-000000000003' }),
      scopeOf({ ...owner, principalId: '20000000-0000-4000-8000-000000000004' }),
    ]) {
      show(wireItems(), liveChangesClient, true, other);
      expect(resendButton()).toBeNull();
      cleanup();
    }
    show(wireItems(), liveChangesClient);
    yield* Effect.promise(() => screen.findByRole('button', { name: key('resendDecision') }));
  }).pipe(Effect.provide(bff.browser));
});

it.effect('ignores kept content that is malformed or belongs to another scope', () => {
  const bff = makeShellBff({
    decideAccessChanges: () => Effect.fail(accessAdminUnavailableProblem()),
    listAccessChanges: () => Effect.sync(() => wireList(false)),
    previewAccessChanges: () => Effect.sync(wirePreview),
  });
  const other = scopeOf({ ...owner, principalId: '20000000-0000-4000-8000-000000000004' });
  return Effect.gen(function* distrustStoredContent() {
    const keptUnder = Effect.fnUntraced(function* keepOne(scope: ChangesScope) {
      show(wireItems(), liveChangesClient, true, scope);
      yield* sendAdoption();
      yield* Effect.promise(() => screen.findByRole('button', { name: key('resendDecision') }));
      cleanup();
      const storageKey = globalThis.sessionStorage.key(0) ?? '';
      const value = globalThis.sessionStorage.getItem(storageKey) ?? '';
      globalThis.sessionStorage.clear();
      return { storageKey, value };
    });
    const mine = yield* keptUnder(owner);
    const theirs = yield* keptUnder(other);
    expect(theirs.storageKey).not.toBe(mine.storageKey);
    for (const content of [
      'not json',
      '{}',
      mine.value.replace(WIRE.item, 'not-an-item-id'),
      // Another principal's entry placed under this one's key.
      theirs.value,
    ]) {
      globalThis.sessionStorage.setItem(mine.storageKey, content);
      show(wireItems(), liveChangesClient);
      expect(resendButton()).toBeNull();
      expect(screen.getByRole('button', { name: key('previewAdopt') }).hasAttribute('disabled')).toBe(false);
      cleanup();
    }
  }).pipe(Effect.provide(bff.browser));
});

it.effect('forgets a kept decision once it is discarded or refused outright', () => {
  const bff = droppedReply();
  return Effect.gen(function* forgetSettled() {
    show(wireItems(), liveChangesClient);
    yield* sendAdoption();
    yield* Effect.promise(() => screen.findByRole('button', { name: key('resendDecision') }));
    yield* press(key('discardDecision'));
    expect(globalThis.sessionStorage).toHaveLength(0);
    cleanup();
    const decide = rstest.fn(() => Effect.fail(new ChangesClientFailure({ reason: 'stalePreview' })));
    show(wireItems(), { ...liveChangesClient, decide });
    yield* sendAdoption();
    yield* Effect.promise(() => screen.findByText('shell.accessAdmin.common.stalePreview'));
    expect(decide).toHaveBeenCalledTimes(1);
    expect(globalThis.sessionStorage).toHaveLength(0);
  }).pipe(Effect.provide(bff.browser));
});

it.effect('keeps recovery working in the page, and says so, when the browser offers no storage', () => {
  const bff = droppedReply();
  return Effect.acquireUseRelease(
    Effect.sync(() => rstest.spyOn(globalThis, 'sessionStorage', 'get').mockImplementation(denyStorage)),
    () =>
      Effect.gen(function* recoverWithoutStorage() {
        show(wireItems(), liveChangesClient);
        yield* sendAdoption();
        yield* Effect.promise(() => screen.findByText(key('unconfirmedNotKept')));
        yield* press(key('resendDecision'));
        yield* Effect.promise(() => screen.findByText(WIRE.decision));
        expect(resendButton()).toBeNull();
      }),
    (spy) => Effect.sync(() => spy.mockRestore()),
  ).pipe(Effect.provide(bff.browser));
});

it.effect('reports a recorded decision as saved when only the list reload fails', () =>
  Effect.gen(function* reloadFails() {
    const user = userEvent.setup();
    show([routine], {
      ...makeClient([routine]),
      decide: () => Effect.succeed({ ...recorded, decisionIds: [WIRE.decision] }),
      list: () => Effect.fail(new ChangesClientFailure({ reason: 'unavailable' })),
    });
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('previewAdopt') })));
    yield* Effect.promise(() => user.click(screen.getByRole('button', { name: key('adopt') })));
    yield* Effect.promise(() => screen.findByText(key('listNotReloaded')));
    expect(screen.getByText('shell.accessAdmin.common.saved')).toBeTruthy();
    expect(screen.getByText(WIRE.decision)).toBeTruthy();
    expect(screen.queryByText('shell.accessAdmin.common.unavailable')).toBeNull();
    expect(screen.queryByText(key('unconfirmed'))).toBeNull();
    expect(resendButton()).toBeNull();
    expect(screen.queryByText(key('empty'))).toBeNull();
    // The listed state is stale until a Refresh succeeds.
    expect(screen.getByRole('button', { name: key('previewAdopt') }).hasAttribute('disabled')).toBe(true);
  }),
);

it('tells a declined, superseded offer apart from one that can still be declined', () => {
  show(
    changedViews({
      history: [{ decision: 'decline', id: WIRE.decision, roles: [] }],
      status: 'declined',
      supersededByCatalogSnapshotId: WIRE.later,
    }),
  );
  expect(screen.getByText(`${key('supersededDeclined')}${WIRE.later}`)).toBeTruthy();
  expect(screen.queryByText(`${key('superseded')}${WIRE.later}`)).toBeNull();
});

it.effect('keeps facts withheld after a refused read until an authorized read succeeds', () => {
  const bff = droppedReply();
  return Effect.gen(function* withholdUntilAuthorized() {
    const user = userEvent.setup();
    const later = yield* Deferred.make<ChangesListView, ChangesClientFailure>();
    const authorized: ChangesListView = {
      items: wireItems(),
      nextCursor: null,
      writeAvailability: { available: true, reason: '' },
    };
    const reads = [
      Effect.fail(new ChangesClientFailure({ cause: accessAdminForbiddenProblem('revoked'), reason: 'forbidden' })),
      Deferred.await(later),
      Effect.succeed(authorized),
    ];
    show(wireItems(), { ...liveChangesClient, list: () => reads.shift() ?? Effect.succeed(authorized) });
    yield* sendAdoption();
    yield* Effect.promise(() => screen.findByRole('button', { name: key('resendDecision') }));
    // The facts name the suggested Role; the list is emptied, so only the panel could still show them.
    const refresh = () =>
      Effect.promise(() => user.click(screen.getByRole('button', { name: 'shell.accessAdmin.common.refresh' })));
    const expectWithheld = () => {
      expect(suggestedRoleFacts()).toEqual([]);
      expect(screen.queryByText(key('empty'))).toBeNull();
      expect(screen.getByText(key('resendAfterRefresh'))).toBeTruthy();
      expect(resendButton()?.hasAttribute('disabled')).toBe(true);
    };
    yield* refresh();
    yield* Effect.promise(() => screen.findByText('shell.accessAdmin.common.forbidden'));
    expectWithheld();
    // The next request is in flight: nothing reappears.
    yield* refresh();
    expectWithheld();
    yield* Deferred.fail(later, new ChangesClientFailure({ reason: 'unavailable' }));
    yield* Effect.promise(() => screen.findByText('shell.accessAdmin.common.unavailable'));
    expectWithheld();
    yield* refresh();
    yield* Effect.promise(() => waitFor(() => expect(screen.queryByText(key('resendAfterRefresh'))).toBeNull()));
    expect(suggestedRoleFacts()).not.toEqual([]);
    expect(resendButton()?.hasAttribute('disabled')).toBe(false);
  }).pipe(Effect.provide(bff.browser));
});

it.effect('names the Roles of a kept adoption that sent no Role choice', () => {
  const [item] = wireItems();
  const [roleId] = item?.suggestedRoleIds ?? [];
  return Effect.gen(function* keptSelection() {
    const request = Schema.decodeUnknownSync(
      Schema.Struct({ itemId: AccessChangeItemIdSchema, roleId: AccessRoleIdSchema }),
    )({ itemId: item?.id, roleId });
    keepUnconfirmed(owner, {
      idempotencyKey: 'kept-with-selection',
      request: {
        catalogSnapshotId: WIRE.catalog,
        decision: 'adopt',
        effects: [],
        items: [{ capabilityKey: routine.capabilityKey, id: request.itemId }],
        legalEntityId: null,
        roleChoices: [],
        selections: [{ acknowledgedRoleIds: [], itemId: request.itemId, roleIds: [request.roleId] }],
        token: 'preview-token',
      },
    });
    show(wireItems(), liveChangesClient);
    expect(yield* Effect.promise(() => screen.findByText(`${key('selectedRoles')}Readers`))).toBeTruthy();
  }).pipe(Effect.provide(droppedReply().browser));
});

it.effect('shows what a kept request would grant before it is sent again', () => {
  const [item] = wireItems();
  const [roleId] = item?.suggestedRoleIds ?? [];
  return Effect.gen(function* keptChoices() {
    const request = Schema.decodeUnknownSync(
      Schema.Struct({ itemId: AccessChangeItemIdSchema, roleId: AccessRoleIdSchema }),
    )({ itemId: item?.id, roleId });
    keepUnconfirmed(owner, {
      idempotencyKey: 'kept-with-choices',
      request: {
        catalogSnapshotId: WIRE.catalog,
        decision: 'adopt',
        effects: [{ description: 'the named effect', itemId: request.itemId }],
        items: [{ capabilityKey: routine.capabilityKey, id: request.itemId }],
        legalEntityId: null,
        roleChoices: [{ itemId: request.itemId, modes: ['run'], roleIds: [request.roleId], selector: 'assigned' }],
        token: 'preview-token',
      },
    });
    show(wireItems(), liveChangesClient);
    yield* Effect.promise(() => screen.findByText('the named effect'));
    expect(screen.getByText(`${key('selectedRoles')}Readers`)).toBeTruthy();
    expect(screen.getByText(`${key('declaration.modes')}: shell.accessAdmin.mode.run`)).toBeTruthy();
    expect(screen.getByText(`${key('declaration.selectors')}: shell.accessAdmin.role.scopeAssigned`)).toBeTruthy();
  }).pipe(Effect.provide(droppedReply().browser));
});
