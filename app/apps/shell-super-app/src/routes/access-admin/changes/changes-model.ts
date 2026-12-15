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

/** Presentation data only. Missing safety metadata never enables a bulk decision. */
export interface ChangeItemView {
  readonly addedCells: readonly { readonly cell: ChangeCellView; readonly roleId: string }[];
  readonly affectedHolders: readonly string[];
  readonly batchEligible: boolean;
  readonly capabilityKey: string;
  readonly catalogSnapshotId: string;
  /** The head to revalidate, distinct from the item's source release. */
  readonly currentCatalogSnapshotId?: string;
  readonly declaration: { readonly after?: DeclarationView; readonly before?: DeclarationView };
  readonly history?: readonly {
    readonly decision: ChangeDecision;
    readonly id: string;
    readonly roles: readonly { readonly revisionId: string; readonly roleId: string }[];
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
  readonly token: string;
  readonly undoSkips: ChangeReceiptView['skipped'] | null;
}

export interface ChangeReceiptView {
  readonly legalEntityId: string | null;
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
]);
export type ChangesNotice = typeof ChangesNoticeSchema.Type;

export const isBatchEligible = (item: ChangeItemView): boolean =>
  item.status === 'pending' &&
  item.risk === 'routine' &&
  item.batchEligible &&
  (item.widening === false || (item.kind === 'new' && item.widening === true));

export const roleChoiceKey = (itemId: string, roleId: string): string => `${itemId}|role|${roleId}`;
export const modeKey = (itemId: string, mode: string) => `${itemId}|mode|${mode}`;
export const selectorKey = (itemId: string, scope: string) => `${itemId}|selector|${scope}`;

export const targetDeclaration = (item: ChangeItemView) =>
  item.kind === 'new' || item.kind === 'declaration_changed' ? item.declaration.after : undefined;

export const targetRoles = (item: ChangeItemView): readonly string[] =>
  targetDeclaration(item) === undefined ? item.suggestedRoleIds : Object.keys(item.roleNames);

export const offersRoleChoice = (item: ChangeItemView) =>
  targetDeclaration(item) !== undefined || item.suggestedRoleIds.length > 1;

const priorDecline = (item: ChangeItemView) =>
  item.status === 'declined' ? item.history?.findLast(({ decision }) => decision === 'decline')?.id : undefined;

const targetOf = (item: ChangeItemView, keys: readonly string[]): ChangeRoleChoice | undefined => {
  const selected = new Set(keys);
  const roleIds = offersRoleChoice(item)
    ? targetRoles(item).filter((id) => selected.has(roleChoiceKey(item.id, id)))
    : item.suggestedRoleIds;
  if (roleIds.length === 0) {
    return undefined;
  }
  const reconsiderDeclineId = priorDecline(item);
  const base = { itemId: item.id, roleIds };
  const target = reconsiderDeclineId === undefined ? base : { ...base, reconsiderDeclineId };
  const entry = targetDeclaration(item);
  if (entry === undefined) {
    return target;
  }
  // With no new mode selected a declaration change keeps existing cells and ceilings.
  const modes = entry.modes.filter((mode) => selected.has(modeKey(item.id, mode)));
  const selectors = entry.selectors.filter((scope) => selected.has(selectorKey(item.id, scope)));
  if (item.kind === 'declaration_changed' && modes.length === 0 && selectors.length === 0) {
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

export const canPreviewDecision = (items: readonly ChangeItemView[], decision: ChangeDecision): boolean => {
  if (items.length === 0 || new Set(items.map((item) => item.id)).size !== items.length) {
    return false;
  }
  const [first] = items;
  if (decision === 'undo') {
    return items.length === 1 && first?.status === 'adopted';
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
