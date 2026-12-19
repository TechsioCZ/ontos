import { Schema } from 'effect';

import type { AccessCellSchema, AccessDeclarationFactsSchema } from '../../../../shared/access-admin-api.ts';

const ChangeDecisionSchema = Schema.Literals(['adopt', 'decline', 'undo']);
const ChangeStatusSchema = Schema.Literals(['pending', 'adopted', 'declined', 'undone']);
const ChangeRiskSchema = Schema.Literals(['routine', 'sensitive', 'critical']);
export type ChangeDecision = typeof ChangeDecisionSchema.Type;
export type ChangeStatus = typeof ChangeStatusSchema.Type;
export type ChangeRisk = typeof ChangeRiskSchema.Type;

export interface ChangeCellView {
  readonly amountCeiling?: { readonly currency: string; readonly limitMinor: number };
  readonly capabilityKey: string;
  readonly mode: typeof AccessCellSchema.fields.mode.Type;
  readonly selector: typeof AccessCellSchema.fields.selector.Type;
}

export interface RoleChangeView {
  readonly after: readonly ChangeCellView[];
  readonly before: readonly ChangeCellView[];
  readonly expectedRevisionId: string;
  readonly legalEntityId?: string | undefined;
  readonly roleId: string;
  readonly roleName: string;
}

/** One released declaration, as the server published it. */
export type DeclarationView = typeof AccessDeclarationFactsSchema.Type;

/** The Roles a decision was taken for; an acknowledged one was selected and took no change. */
export interface SelectedRolesView {
  readonly acknowledgedRoleIds: readonly string[];
  readonly roleIds: readonly string[];
}

/** Presentation data only. Missing safety metadata never enables a bulk decision. */
export interface ChangeItemView {
  readonly addedCells: readonly { readonly cell: ChangeCellView; readonly roleId: string }[];
  readonly affectedHolders: readonly string[];
  /** Unchanged Full access Roles the next access release step applies this change to (Core's fact); never offered. */
  readonly automaticPendingRoleIds?: readonly string[];
  /** Unchanged Full access Roles that already hold this change through the access release step (Core's fact); never offered. */
  readonly automaticRoleIds?: readonly string[];
  readonly batchEligible: boolean;
  readonly capabilityKey: string;
  readonly catalogSnapshotId: string;
  /** The head to revalidate, distinct from the item's source release. */
  readonly currentCatalogSnapshotId?: string;
  readonly declaration: { readonly after?: DeclarationView; readonly before?: DeclarationView };
  /** Roles with nothing to preserve or carry over; selecting one needs modes and a scope. */
  readonly emptyRoleIds?: readonly string[];
  /** Every unchanged Full access Role of the Tenant, from its provenance; never a choice. */
  readonly followingRoleIds?: readonly string[];
  readonly history?: readonly {
    readonly decision: ChangeDecision;
    readonly id: string;
    readonly roles: readonly { readonly revisionId: string; readonly roleId: string }[];
    readonly selection?: SelectedRolesView;
  }[];
  readonly id: string;
  readonly kind: 'new' | 'renamed' | 'split' | 'removed' | 'risk_changed' | 'declaration_changed';
  readonly lineage: readonly string[];
  readonly provenance: string | null;
  readonly removedCells: readonly { readonly cell: ChangeCellView; readonly roleId: string }[];
  readonly risk: ChangeRisk;
  readonly roleCompanies?: Readonly<Record<string, string>>;
  readonly roleNames: Readonly<Record<string, string>>;
  readonly status: ChangeStatus;
  readonly suggestedRoleIds: readonly string[];
  readonly suggestedRoles: readonly string[];
  /** The later release that changed this offer; it is shown as made and can no longer be adopted. */
  readonly supersededByCatalogSnapshotId?: string;
  /** Roles that hold or held a new capability; adopting never writes into them. */
  readonly unchangeableRoleIds?: readonly string[];
  readonly widening: boolean | null;
}

/** Exact target carried through preview and confirmation. */
export interface ChangeRoleChoice {
  readonly itemId: string;
  readonly modes?: readonly ChangeCellView['mode'][];
  readonly reconsiderDeclineId?: string;
  readonly roleIds: readonly string[];
  readonly selector?: DeclarationView['selectors'][number];
}

export interface ChangePreviewView {
  readonly affectedHumanCount: number | null;
  readonly catalogSnapshotId: string;
  readonly decision: ChangeDecision;
  readonly effects: readonly { readonly description: string; readonly itemId: string }[];
  readonly items: readonly ChangeItemView[];
  readonly legalEntityId: string | null;
  readonly requiresNamedEffect: boolean;
  readonly roleChanges: readonly RoleChangeView[] | null;
  /** The roles this preview was computed for, sent back unchanged with the decision. */
  readonly roleChoices: readonly ChangeRoleChoice[];
  readonly selections?: readonly (SelectedRolesView & { readonly itemId: string })[];
  readonly token: string;
  readonly undoSkips: ChangeReceiptView['skipped'] | null;
}

/** Exactly what a decision request is built from, so a kept one can be sent again unchanged. */
export type ChangeDecisionRequest = Pick<
  ChangePreviewView,
  'catalogSnapshotId' | 'decision' | 'effects' | 'legalEntityId' | 'roleChoices' | 'selections' | 'token'
> & { readonly items: readonly Pick<ChangeItemView, 'capabilityKey' | 'id'>[] };

/** A sent decision whose outcome is unknown. */
export interface UnconfirmedDecisionView {
  /** The reviewed preview; absent after a reload, which keeps only the request. */
  readonly facts?: ChangePreviewView | undefined;
  /** False when this browser could not keep it, so leaving the page loses it. */
  readonly kept: boolean;
  readonly request: ChangeDecisionRequest;
}

export interface ChangeReceiptView {
  /** The release Core recorded against, unless `recovery` names it as unproven. */
  readonly catalogSnapshotId: string;
  readonly decisionIds: readonly string[];
  readonly legalEntityId: string | null;
  /** A decision the previous release committed, read back without a second write. */
  readonly recovery?: {
    readonly recordedBy: 'previous_release';
    readonly unproven: readonly ('catalog_release' | 'request_payload' | 'skipped_cells')[];
  };
  readonly skipped: readonly {
    readonly capabilityKey: string;
    readonly reason:
      | 'already_present'
      | 'already_removed'
      | 'capability_not_published'
      | 'cell_revoked_later'
      | 'declaration_unsupported'
      | 'role_missing';
    readonly roleId: string;
    readonly slot: string;
  }[];
}

const ChangesNoticeSchema = Schema.Literals([
  'unauthenticated',
  'forbidden',
  'unavailable',
  'stalePreview',
  'failed',
  'saved',
  // The decision was recorded; only reading the list back failed.
  'savedNotReloaded',
]);
export type ChangesNotice = typeof ChangesNoticeSchema.Type;

export const isBatchEligible = (item: ChangeItemView): boolean =>
  item.supersededByCatalogSnapshotId === undefined &&
  item.status === 'pending' &&
  item.risk === 'routine' &&
  item.batchEligible &&
  (item.widening === false || (item.kind === 'new' && item.widening === true));

export const roleChoiceKey = (itemId: string, roleId: string): string => `${itemId}|role|${roleId}`;
export const modeKey = (itemId: string, mode: string) => `${itemId}|mode|${mode}`;
export const selectorKey = (itemId: string, scope: string) => `${itemId}|selector|${scope}`;

/** Modes and a record scope are chosen for a new or changed capability, and for a split or risk change no Role holds. */
export const targetDeclaration = (item: ChangeItemView) =>
  item.kind === 'new' ||
  item.kind === 'declaration_changed' ||
  ((item.kind === 'split' || item.kind === 'risk_changed') && item.suggestedRoleIds.length === 0)
    ? item.declaration.after
    : undefined;

export const targetRoles = (item: ChangeItemView): readonly string[] => {
  const following = new Set(item.followingRoleIds);
  return (targetDeclaration(item) === undefined ? item.suggestedRoleIds : Object.keys(item.roleNames)).filter(
    (roleId) => !following.has(roleId),
  );
};

/** A pending offer no shown Role can take, whose change only the Full access roles the access release step follows receive: nothing to decide. */
export const followsWithoutDecision = (item: ChangeItemView): boolean =>
  item.status === 'pending' &&
  item.supersededByCatalogSnapshotId === undefined &&
  (item.automaticRoleIds?.length ?? 0) + (item.automaticPendingRoleIds?.length ?? 0) > 0 &&
  targetRoles(item).length === 0;

export const offersRoleChoice = (item: ChangeItemView) =>
  targetDeclaration(item) !== undefined || item.suggestedRoleIds.length > 1;

const priorDecline = (item: ChangeItemView) =>
  item.status === 'declined' ? item.history?.findLast(({ decision }) => decision === 'decline')?.id : undefined;

const changeableRoleIds = (item: ChangeItemView, roleIds: readonly string[]): readonly string[] => {
  const unchangeable = new Set(item.unchangeableRoleIds);
  return roleIds.filter((id) => !unchangeable.has(id));
};

/** Every Role the change could reach is unchangeable, so the offer can only be declined. */
export const hasNoRoleLeft = (item: ChangeItemView): boolean => {
  const roleIds = targetRoles(item);
  return roleIds.length > 0 && changeableRoleIds(item, roleIds).length === 0;
};

const chosenRoleIds = (item: ChangeItemView, selected: ReadonlySet<string>): readonly string[] =>
  changeableRoleIds(
    item,
    offersRoleChoice(item)
      ? targetRoles(item).filter((id) => selected.has(roleChoiceKey(item.id, id)))
      : item.suggestedRoleIds,
  );

/** The chosen Roles the decision would leave empty-handed, because no mode or scope states an effect. */
export const emptyChosenRoleIds = (item: ChangeItemView, keys: readonly string[]): readonly string[] => {
  const selected = new Set(keys);
  const entry = targetDeclaration(item);
  const explicit =
    entry !== undefined &&
    (entry.modes.some((mode) => selected.has(modeKey(item.id, mode))) ||
      entry.selectors.some((scope) => selected.has(selectorKey(item.id, scope))));
  const empty = new Set(item.emptyRoleIds);
  return explicit ? [] : chosenRoleIds(item, selected).filter((id) => empty.has(id));
};

const targetOf = (item: ChangeItemView, keys: readonly string[]): ChangeRoleChoice | undefined => {
  const selected = new Set(keys);
  const roleIds = chosenRoleIds(item, selected);
  if (roleIds.length === 0 || emptyChosenRoleIds(item, keys).length > 0) {
    return undefined;
  }
  const reconsiderDeclineId = priorDecline(item);
  const base = { itemId: item.id, roleIds };
  const target = reconsiderDeclineId === undefined ? base : { ...base, reconsiderDeclineId };
  const entry = targetDeclaration(item);
  if (entry === undefined) {
    return target;
  }
  // With no new mode selected, existing cells and ceilings are kept or carried over; empty Roles were refused above.
  const modes = entry.modes.filter((mode) => selected.has(modeKey(item.id, mode)));
  const selectors = entry.selectors.filter((scope) => selected.has(selectorKey(item.id, scope)));
  if (item.kind !== 'new' && modes.length === 0 && selectors.length === 0) {
    return target;
  }
  const selector = entry.selectors.length === 0 ? 'all' : selectors[0];
  return modes.length > 0 && selector !== undefined && selectors.length <= 1
    ? { ...target, modes, selector }
    : undefined;
};

export const roleChoicesFor = (
  items: readonly ChangeItemView[],
  chosenRoleKeys: readonly string[],
): readonly ChangeRoleChoice[] =>
  items.flatMap((item) => {
    const choice = targetOf(item, chosenRoleKeys);
    return choice === undefined || (!offersRoleChoice(item) && item.status !== 'declined') ? [] : [choice];
  });

export const hasChosenRole = (item: ChangeItemView, chosenRoleKeys: readonly string[]): boolean =>
  targetOf(item, chosenRoleKeys) !== undefined;

/** A batch is homogeneous. An administrator can always deselect a previous choice. */
export const sameBatch = (item: ChangeItemView, first: ChangeItemView | undefined) =>
  first === undefined ||
  (item.kind === first.kind &&
    item.catalogSnapshotId === first.catalogSnapshotId &&
    item.currentCatalogSnapshotId === first.currentCatalogSnapshotId);

/** Whether the item is still an offer: pending, or declined and open to reconsideration. */
export const isOpenOffer = (item: ChangeItemView): boolean =>
  item.status === 'pending' || priorDecline(item) !== undefined;

export const canPreviewDecision = (items: readonly ChangeItemView[], decision: ChangeDecision): boolean => {
  if (items.length === 0 || new Set(items.map((item) => item.id)).size !== items.length) {
    return false;
  }
  const [first] = items;
  if (decision === 'undo') {
    return items.length === 1 && first?.status === 'adopted';
  }
  // A superseded offer can still be dismissed for the tenant, but never adopted.
  if (decision === 'adopt' && items.some((item) => item.supersededByCatalogSnapshotId !== undefined)) {
    return false;
  }
  if (first?.status === 'declined') {
    return items.length === 1 && decision === 'adopt' && priorDecline(first) !== undefined;
  }
  if (items.some((item) => item.status !== 'pending')) {
    return false;
  }
  return (
    items.length === 1 ||
    (decision === 'adopt' && items.every((item) => sameBatch(item, first) && isBatchEligible(item)))
  );
};

export const previewMatchesSelection = (
  preview: ChangePreviewView,
  items: readonly ChangeItemView[],
  decision: ChangeDecision,
): boolean =>
  preview.token.length > 0 &&
  preview.legalEntityId === null &&
  preview.decision === decision &&
  preview.items.length === items.length &&
  preview.catalogSnapshotId === (items[0]?.currentCatalogSnapshotId ?? items[0]?.catalogSnapshotId) &&
  preview.items.every(
    (item) =>
      item.catalogSnapshotId === items[0]?.catalogSnapshotId && items.some((selected) => selected.id === item.id),
  ) &&
  canPreviewDecision(preview.items, decision);

export const canConfirmPreview = (preview: ChangePreviewView, confirmedItemIds: readonly string[]): boolean => {
  if (
    preview.legalEntityId !== null ||
    !canPreviewDecision(preview.items, preview.decision) ||
    preview.token.length === 0
  ) {
    return false;
  }
  if (preview.decision === 'decline') {
    return true;
  }
  const individual =
    preview.requiresNamedEffect ||
    preview.items.some((item) => item.risk !== 'routine' || (item.status !== 'declined' && !isBatchEligible(item)));
  if (!individual) {
    return true;
  }
  const confirmed = new Set(confirmedItemIds);
  return (
    preview.items.length === 1 &&
    preview.items.every((item) =>
      preview.effects.some((effect) => effect.itemId === item.id && effect.description.trim().length > 0),
    ) &&
    preview.effects.every((effect) => confirmed.has(effect.itemId))
  );
};
