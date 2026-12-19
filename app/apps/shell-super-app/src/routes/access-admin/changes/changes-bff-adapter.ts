import { Effect, Match, Schema } from 'effect';
import type { HttpClientError } from 'effect/http';

import {
  DecideAccessChangesPayloadSchema,
  PreviewAccessChangesPayloadSchema,
} from '../../../../shared/access-admin-api.ts';
import type { AccessAdminProblem, ListAccessChangesResponse } from '../../../../shared/access-admin-api.ts';
import { decideAccessChanges, listAccessChanges, previewAccessChanges } from '../../../api/auth-client.ts';
import { ChangesClientFailure } from './changes-client.ts';
import type { ChangesClient } from './changes-client.ts';
import type { ChangeCellView, ChangeItemView, ChangePreviewView, DeclarationView } from './changes-model.ts';

type ClientFailure = AccessAdminProblem | HttpClientError.HttpClientError | Schema.SchemaError;

export const changesClientFailure = (error: ClientFailure): ChangesClientFailure =>
  new ChangesClientFailure({
    cause: error,
    reason: Match.value(error).pipe(
      Match.tag('AccessAdminAuthenticationRequired', () => 'unauthenticated' as const),
      Match.tag('AccessAdminForbidden', () => 'forbidden' as const),
      Match.tag('AccessAdminConflict', () => 'stalePreview' as const),
      Match.tag('AccessAdminInvalidRequest', 'AccessAdminUnprocessable', () => 'failed' as const),
      Match.tag(
        'AccessAdminUnavailable',
        'AccessAdminInternal',
        'HttpClientError',
        'SchemaError',
        () => 'unavailable' as const,
      ),
      Match.exhaustive,
    ),
  });

interface KnownRole {
  readonly cells?: readonly ChangeCellView[];
  readonly id: string;
  readonly legalEntityId?: string;
  readonly name: string;
  readonly provenance?: string;
  readonly scope?: string;
  readonly templateKey?: string;
}

/** The unchanged Tenant-wide Full access role: it follows releases by itself (ADR-0030, #2249). */
const followsFullAccess = (role: KnownRole): boolean =>
  role.scope === 'tenant' && role.provenance === 'template' && role.templateKey === 'full_access';

/** A declaration with no selectors is scope-wide, and explicit record targets need the `all` selector. */
const scopeSupported = (selectors: DeclarationView['selectors'], selector: ChangeCellView['selector']): boolean => {
  const declared = new Set<string>(selectors);
  return Match.value(selector).pipe(
    Match.tag('targets', () => declared.has('all')),
    Match.tag('all', () => declared.size === 0 || declared.has('all')),
    Match.tag('assigned', () => declared.has('assigned')),
    Match.tag('entrusted', () => declared.has('entrusted')),
    Match.tag('team', () => declared.has('team')),
    Match.exhaustive,
  );
};

/** Whether a declaration still supports a held cell; Core decides, this only guides the choice. */
const declarationSupports = (
  declaration: DeclarationView,
  { amountCeiling, mode, selector }: ChangeCellView,
): boolean =>
  declaration.modes.includes(mode) &&
  scopeSupported(declaration.selectors, selector) &&
  (amountCeiling === undefined || declaration.amountInput !== undefined);

/**
 * The Roles with nothing an adoption would carry, so selecting one needs stated modes and a record scope:
 * for a changed declaration those holding nothing it still supports, and for a split or risk change that
 * suggests no Role those holding no predecessor. A new capability always needs them.
 */
const emptyRoleIdsOf = (
  item: ListAccessChangesResponse['items'][number],
  roles: readonly KnownRole[],
): readonly string[] => {
  const { after, before } = item.declaration;
  const firstGrant = (item.kind === 'split' || item.kind === 'risk_changed') && item.suggestedRoleIds.length === 0;
  if (after === undefined || (item.kind !== 'declaration_changed' && !firstGrant)) {
    return [];
  }
  const predecessors = new Set<string>([...item.lineageFrom, ...(before === undefined ? [] : [before.capabilityKey])]);
  predecessors.delete(item.capabilityKey);
  return roles.flatMap(({ cells, id }) =>
    cells === undefined ||
    cells.some((cell) =>
      firstGrant
        ? predecessors.has(cell.capabilityKey)
        : cell.capabilityKey === item.capabilityKey && declarationSupports(after, cell),
    )
      ? []
      : [id],
  );
};

const offeredItemView = (
  item: ListAccessChangesResponse['items'][number],
  roles: readonly KnownRole[],
  currentCatalogSnapshotId?: string | null,
): ChangeItemView => ({
  addedCells: item.addedCells,
  affectedHolders: item.holders.flatMap(({ holder }) =>
    Match.value(holder).pipe(
      Match.tag('human', (human) => [human.principalId]),
      Match.tag('agent', () => []),
      Match.exhaustive,
    ),
  ),
  automaticRoleIds: roles.flatMap((role) =>
    followsFullAccess(role) && (role.cells ?? []).some((cell) => cell.capabilityKey === item.capabilityKey)
      ? [role.id]
      : [],
  ),
  batchEligible: item.batchEligible,
  capabilityKey: item.capabilityKey,
  catalogSnapshotId: item.catalogSnapshotId,
  currentCatalogSnapshotId: currentCatalogSnapshotId ?? item.catalogSnapshotId,
  declaration: item.declaration,
  emptyRoleIds: emptyRoleIdsOf(item, roles),
  followingRoleIds: roles.flatMap((role) => (followsFullAccess(role) ? [role.id] : [])),
  history: item.history ?? [],
  id: item.id,
  kind: item.kind,
  lineage: item.lineageFrom,
  // The release that made the offer is its only recorded origin.
  provenance: item.catalogSnapshotId,
  removedCells: item.removedCells,
  risk: item.risk,
  roleCompanies: Object.fromEntries(
    roles.flatMap(({ id, legalEntityId }) => (legalEntityId === undefined ? [] : [[id, legalEntityId]])),
  ),
  roleNames: Object.fromEntries(roles.map((role) => [role.id, role.name])),
  status: item.status,
  suggestedRoleIds: item.suggestedRoleIds,
  suggestedRoles: item.suggestedRoleIds.map((id) => roles.find((role) => role.id === id)?.name ?? id),
  unchangeableRoleIds: item.unchangeableRoleIds,
  widening: item.widens,
});

export const changeItemView = (
  item: ListAccessChangesResponse['items'][number],
  roles: readonly KnownRole[],
  currentCatalogSnapshotId?: string | null,
): ChangeItemView => {
  const view = offeredItemView(item, roles, currentCatalogSnapshotId);
  const { supersededByCatalogSnapshotId } = item;
  return supersededByCatalogSnapshotId === undefined ? view : { ...view, supersededByCatalogSnapshotId };
};

/** The BFF owns write availability; every list refresh observes the current release gate. */
export const liveChangesClient: ChangesClient = {
  decide: (request, idempotencyKey) => {
    // Role scope is distinct from the tenant management context.
    if (request.legalEntityId !== null) {
      return Effect.fail(new ChangesClientFailure({ reason: 'stalePreview' }));
    }
    const base = {
      catalogSnapshotId: request.catalogSnapshotId,
      decision: request.decision,
      itemIds: request.items.map((item) => item.id),
      legalEntityId: null,
    };
    // Only an adoption chooses roles; an undo reaches the roles its adoption wrote.
    const confirmed =
      request.decision === 'adopt'
        ? { ...base, previewToken: request.token, roleChoices: request.roleChoices }
        : { ...base, previewToken: request.token };
    const [effect] = request.effects;
    const withEffect =
      effect === undefined || request.decision !== 'adopt'
        ? confirmed
        : { ...confirmed, namedEffect: effect.description };
    const payload = request.decision === 'decline' ? base : withEffect;
    return Schema.decodeUnknownEffect(DecideAccessChangesPayloadSchema)(payload).pipe(
      Effect.flatMap((command) => decideAccessChanges(command, { idempotencyKey })),
      Effect.map(({ catalogSnapshotId, decisionIds, legalEntityId, recovery, skipped }) => {
        const recorded = { catalogSnapshotId, decisionIds, legalEntityId, skipped };
        return recovery === undefined ? recorded : { ...recorded, recovery };
      }),
      Effect.mapError(changesClientFailure),
    );
  },
  list: (cursor, options = {}) =>
    listAccessChanges(cursor === undefined ? { limit: 25 } : { cursor, limit: 25 }, options).pipe(
      Effect.map((response) => ({
        items: response.items.map((item) => changeItemView(item, response.roles, response.catalogSnapshotId)),
        nextCursor: response.nextCursor,
        writeAvailability: response.writeAvailability,
      })),
      Effect.mapError(changesClientFailure),
    ),
  preview: (items, decision, roleChoices = []) => {
    const current = items[0]?.currentCatalogSnapshotId ?? items[0]?.catalogSnapshotId;
    const companies = Object.fromEntries(items.flatMap((item) => Object.entries(item.roleCompanies ?? {})));
    const roleNames = Object.fromEntries(items.flatMap((item) => Object.entries(item.roleNames)));
    const roleLabels = Object.entries<string>(roleNames).map(([id, name]) => ({ id, name }));
    if (decision === 'decline') {
      // Decline has no server preview token and grants no authority; retain a separate confirmation.
      return Effect.succeed({
        affectedHumanCount: null,
        catalogSnapshotId: current ?? '',
        decision,
        effects: [],
        items,
        legalEntityId: null,
        requiresNamedEffect: false,
        roleChanges: null,
        roleChoices: [],
        token: 'decline-confirmation',
        undoSkips: null,
      });
    }
    const requested = {
      catalogSnapshotId: current,
      decision,
      itemIds: items.map((item) => item.id),
      legalEntityId: null,
    };
    return Schema.decodeUnknownEffect(PreviewAccessChangesPayloadSchema)(
      decision === 'adopt' ? { ...requested, roleChoices } : requested,
    ).pipe(
      Effect.flatMap((payload) => previewAccessChanges(payload)),
      Effect.map((response): ChangePreviewView => {
        const view: ChangePreviewView = {
          affectedHumanCount: response.affectedHumanCount,
          catalogSnapshotId: current ?? '',
          decision,
          // Undo returns the compensating Role diff and skips, with no adoption item views.
          // Keep the selected item for confirmation and echo its id alongside Core's token.
          effects:
            decision === 'undo' && response.items.length === 0
              ? items.map((item) => ({ description: item.capabilityKey, itemId: item.id }))
              : response.items.flatMap((item) =>
                  item.namedEffect === undefined || item.batchEligible
                    ? []
                    : [{ description: item.namedEffect, itemId: item.id }],
                ),
          items:
            decision === 'undo' && response.items.length === 0
              ? items
              : response.items.map((item) => {
                  const selected = items.find(({ id }) => id === item.id);
                  return {
                    ...changeItemView(item, roleLabels, current),
                    history: selected?.history ?? [],
                    roleCompanies: selected?.roleCompanies ?? {},
                  };
                }),
          legalEntityId: response.legalEntityId,
          requiresNamedEffect: response.requiresNamedEffect || response.individualItemIds.length > 0,
          roleChanges: response.roleChanges.map((change) => ({
            ...change,
            legalEntityId: companies[change.roleId],
            roleName: roleLabels.find((role) => role.id === change.roleId)?.name ?? change.roleId,
          })),
          roleChoices,
          token: response.previewToken,
          undoSkips: response.skipped,
        };
        return response.selections === undefined ? view : { ...view, selections: response.selections };
      }),
      Effect.mapError(changesClientFailure),
    );
  },
};
