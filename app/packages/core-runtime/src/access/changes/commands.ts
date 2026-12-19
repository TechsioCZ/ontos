import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Context, DateTime, Effect, Layer, Option, Predicate, Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import type { OperationalScope } from '../../operations/context.ts';
import { stableUuid } from '../catalog/stable-id.ts';
import type { TenantProjectionIntent } from '../compiler/intent.ts';
import type {
  AccessChangeDecisionId,
  CapabilityKey,
  CatalogSnapshotId,
  LegalEntityId,
  PrincipalId,
  RoleId,
  RoleTemplateKey,
  TenantId,
} from '../ids.ts';
import { AccessChangeItemIdSchema, CatalogSnapshotIdSchema, PrincipalIdSchema, TenantIdSchema } from '../ids.ts';
import type { AccessIntentError } from '../intent/errors.ts';
import type { AccessMembership, AccessMembershipStoreService } from '../intent/memberships.ts';
import { AccessMembershipStore } from '../intent/memberships.ts';
import type { AccessProjectionWriterService } from '../intent/projection-writer.ts';
import { AccessProjectionWriter } from '../intent/projection-writer.ts';
import type { TenantIntentLoaderService } from '../intent/tenant-intent-loader.ts';
import { TenantIntentLoader } from '../intent/tenant-intent-loader.ts';
import type {
  AccessChangeDecision,
  AccessChangeItem,
  AccessChangeItemStatus,
  AccessRisk,
  AccessMode,
  RecordSelector,
  Assignment,
  CatalogSnapshot,
  CatalogSnapshotEntry,
  Cell,
  Holder,
  RoleProvenance,
  RoleRevision,
} from '../model.ts';
import { cellSlotKey } from '../model.ts';
import type { AccessConfigureBasis } from './authority.ts';
import { configureBasesOf, withGrantorHistory } from './authority.ts';
import { requireCompleteHandoff } from './handoff.ts';
import { adoptedCellsOf, carriesPredecessor, everHeld, takesFirstGrant } from './adopted-cells.ts';
import type { AdoptedCellsRequest } from './adopted-cells.ts';
import type { AdoptionSelection, DecisionSelection } from './adoption.ts';
import { adoptionEffectLabel, needsIndividualDecision, planAdoption, planDecline } from './adoption.ts';
import { lineageParents, sameCatalogEffect, widensSurface } from './catalog-diff.ts';
import { cellOf } from './cells.ts';
import type { AccessChangesCommandFailure } from './command-errors.ts';
import { accessChangesCommandError } from './command-errors.ts';
import { compareText, higherRisk } from './compare.ts';
import type { AccessChangesError } from './errors.ts';
import { accessChangesError } from './errors.ts';
import type { AccessChangesStoreService, AccessChangesState } from './persistence/store.ts';
import { AccessChangesStore } from './persistence/store.ts';
import type { AccessPreviewFingerprint, AdoptionPreview, AdoptionPreviewItem, AffectedHolder } from './preview.ts';
import { AccessPreviewFingerprintSchema, isActiveAssignment, previewAdoption } from './preview.ts';
import { followedFullAccessCells, followsFullAccess, releaseFollowOf } from './release-roles.ts';
import type { ReleaseFollowOfItem } from './release-roles.ts';
import type { RoleWithRevision } from './role-edits.ts';
import { cellContentKey, cellsOfCapability, findRole } from './role-edits.ts';
import type { AdoptionTarget } from './targets.ts';
import { declarationHolds, targetIssue, targetsCells } from './targets.ts';
import type { UndoSelection, UndoSkip } from './undo.ts';
import { laterRevocationsOf, planUndo } from './undo.ts';
import { requireProjectable } from './prospective-projection.ts';

/*
 * The one administration seam of the Novinky area: what an administrator is shown, and the three
 * decisions they may take. It is deliberately the only path that writes an access change from a
 * request.
 *
 * The rules already exist and are not repeated here: `adoption.ts` / `undo.ts` decide whether a
 * decision is allowed at all (risk, named effect, preview freshness, authority envelope, lineage,
 * undone-is-final); the store proves the write itself (item transition, revision compare-and-set,
 * grant incarnations, append-only decisions); `AccessProjectionWriter.reconcileTenant` is the one
 * fence, journal and verification, so this module never takes a lock, compiles a tuple or writes
 * SpiceDB.
 *
 * What this module adds is the part a browser must never supply: the actor, the tenant, the
 * instant, every identifier, the release, the configuration authority and the exact cells. A request
 * carries a selection, the release it was made against, the preview token the person saw and — for
 * a sensitive or critical item — the effect they confirmed. A repeated request (its idempotency key)
 * derives the same identifiers, so a retry resumes the decision it already recorded instead of
 * taking a second one.
 */

/** The one way this module adds an optional property: absent stays absent, never `undefined`. */
const withOptional = <Base extends object, Extra extends object>(base: Base, extra: Extra): Base & Extra => ({
  ...base,
  ...extra,
});

/** One cell a decision would change in one role, with the role it changes. */
export interface CellChange {
  readonly cell: Cell;
  readonly roleId: RoleId;
}

/** One role as both the role editor and the Novinky screen read it (one shape, never two). */
export interface RoleSummary {
  readonly cells: readonly Cell[];
  readonly headRevision: {
    readonly catalogSnapshotId: string;
    readonly cells: readonly Cell[];
    readonly createdAt: Date;
    readonly createdBy: string;
    readonly provenance: RoleProvenance;
    readonly revision: number;
    readonly roleRevisionId: string;
    readonly templateKey?: RoleTemplateKey;
  };
  /** Live assignments of this role at the read instant (active and inside their own period). */
  readonly holderCount: number;
  readonly legalEntityId?: LegalEntityId;
  readonly name: string;
  readonly roleId: RoleId;
  readonly scope: 'company' | 'tenant';
}

/** One Novinky item with what a person needs to decide it, and nothing that grants it. */
export interface AccessChangesItemView {
  /** The cells adopting this item would add to the roles it suggests, derived from the release. */
  readonly addedCells: readonly CellChange[];
  /** Unchanged Full access Roles the item's change reaches through the access release step that have not received it yet; the next step applies it. */
  readonly automaticPendingRoleIds: readonly RoleId[];
  /** Unchanged Full access Roles that already hold the item's change through the access release step (read from their cells, ADR-0030, #2249). */
  readonly automaticRoleIds: readonly RoleId[];
  /**
   * The one batch rule (guarantee 2, D7c), computed in Core and never in a browser: an item may be
   * adopted together with others only when it is pending **in this release**, its effective risk is
   * routine and it introduces a new capability or cleans up a removed one.
   */
  readonly batchEligible: boolean;
  readonly capabilityKey: CapabilityKey;
  readonly catalogSnapshotId: string;
  readonly createdAt: Date;
  /** What the item's release changed: the declaration before it and the one it published. */
  readonly declaration: DeclarationChange;
  /** The published entry of this release; absent for a removed capability (O1). */
  readonly entry?: CatalogSnapshotEntry;
  /** Who the decision would reach, from today's live assignments (a preview, never a grant). */
  readonly holders: readonly AffectedHolder[];
  readonly id: string;
  readonly kind: AccessChangeItem['kind'];
  readonly lineageFrom: readonly CapabilityKey[];
  /** The exact effect an individually decided item asks a person to confirm (D7c). */
  readonly namedEffect?: string;
  /** The cells adopting this item would take away from the roles it suggests. */
  readonly removedCells: readonly CellChange[];
  readonly requiresIndividualDecision: boolean;
  /** The item's own risk raised by the entry a later release published (R2-H3). */
  readonly risk: AccessRisk;
  readonly status: AccessChangeItemStatus;
  readonly suggestedRoleIds: readonly RoleId[];
  /**
   * The first later release that changed the offered effect. The item then shows the offer as its
   * own release made it and can no longer be adopted, only declined.
   */
  readonly supersededByCatalogSnapshotId?: string;
  /** Roles a `new` item's adoption would not write, because they hold or held the capability. */
  readonly unchangeableRoleIds: readonly RoleId[];
  /**
   * The decision may give a Role authority it does not hold today: a gained cell, or a held cell whose
   * published meaning is not proven unchanged or narrower.
   */
  readonly widens: boolean;
}

/** `before` is absent for a first appearance, `after` for a removed capability. */
export interface DeclarationChange {
  readonly after?: CatalogSnapshotEntry;
  readonly before?: CatalogSnapshotEntry;
}

export interface AccessChangesReleaseView {
  readonly catalogSnapshotId: string;
  readonly digest: string;
  readonly entries: readonly CatalogSnapshotEntry[];
  readonly publishedAt: Date;
}

/** One tenant's Novinky screen: the release, its items and the decisions already taken. */
export interface AccessChangesView {
  readonly decisions: readonly AccessChangeDecision[];
  /** Every item this tenant has, oldest first, whatever its status (O54 keeps the decided ones). */
  readonly items: readonly AccessChangesItemView[];
  /** The affected-holder preview over the suggested roles of every pending item. */
  readonly preview: AdoptionPreview;
  readonly release?: AccessChangesReleaseView;
  /** Decision targets remain identifiable after a later edit advances a Role's head. */
  readonly roleIdsByRevision?: ReadonlyMap<string, string>;
  /** Every role of the tenant, so an item's suggested roles are readable without a second call. */
  readonly roles: readonly RoleSummary[];
  /** The Roles each adoption was taken for, by decision id, including those it only acknowledged. */
  readonly selectionsByDecision?: ReadonlyMap<string, Pick<DecisionSelection, 'acknowledgedRoleIds' | 'roleIds'>>;
  readonly tenantId: TenantId;
}

/** One role as a decision would leave it: the cells before, the cells after, and the revision replaced. */
export interface RoleCellChange {
  readonly after: readonly Cell[];
  readonly before: readonly Cell[];
  /** The head revision the decision succeeds, so a stale editor is visible before the write (D23). */
  readonly expectedRevisionId: string;
  readonly roleId: RoleId;
}

/** What one previewed decision changes, item by item and cell by cell, before anything is written. */
export interface AccessChangesPreview {
  /** Every cell the decision would add, across the whole selection. */
  readonly addedCells: readonly CellChange[];
  /** The items that must be decided alone, naming the effect (guarantee 2, D7c). */
  readonly individualItemIds: readonly string[];
  /** The per-item view of an adoption: which items are batchable and which widen (never inferred). */
  readonly items: readonly AccessChangesItemView[];
  readonly preview: AdoptionPreview;
  /** Every cell the decision would take away. */
  readonly removedCells: readonly CellChange[];
  /** Every role the decision would edit, with its exact cells before and after (D23, D7b). */
  readonly roleChanges: readonly RoleCellChange[];
  /** The Roles an adoption would be taken for, per item (adopt only). */
  readonly selections?: readonly DecisionSelection[];
  /** The cells the decision deliberately leaves alone, with the reason (undo only; D7d). */
  readonly skipped: readonly UndoSkip[];
  /** The opaque token the decision must echo back; it is the preview's own fingerprint. */
  readonly token: string;
}

/**
 * The exact Role selection for this item. Optional modes and selector travel together.
 * Reconsidering a Decline binds the new intent to the previous immutable decision.
 */
export interface RoleChoice {
  readonly itemId: string;
  readonly modes?: readonly AccessMode[];
  readonly reconsiderDeclineId?: string;
  readonly roleIds: readonly string[];
  readonly selector?: RecordSelector;
}

export interface AdoptChangesInput {
  /** The release this decision was made against; a newer release is a conflict, never a silent retry. */
  readonly catalogSnapshotId: string;
  /** Bounded request identity: the same key derives the same decision and revision identities. */
  readonly idempotencyKey: string;
  readonly itemIds: readonly string[];
  /** The exact effect the person confirmed, for an individual sensitive or critical item. */
  readonly namedEffect?: string;
  readonly previewToken: string;
  /** The selected roles that adopt each item; the preview that produced the token named the same ones. */
  readonly roleChoices?: readonly RoleChoice[];
}

export interface DeclineChangesInput {
  /** The release the person reviewed; a newer release is a conflict, as for an adoption. */
  readonly catalogSnapshotId: string;
  readonly idempotencyKey: string;
  readonly itemIds: readonly string[];
}

export interface UndoChangesInput {
  readonly catalogSnapshotId: string;
  readonly idempotencyKey: string;
  readonly itemIds: readonly string[];
  readonly previewToken: string;
}

/** A fact of a decision the previous release recorded that nothing stored can prove. */
export const UnprovenDecisionFactSchema = Schema.Literals(['catalog_release', 'request_payload', 'skipped_cells']);
export type UnprovenDecisionFact = typeof UnprovenDecisionFactSchema.Type;

/** The decision was committed by the previous release and read back; nothing new was authorized. */
export interface DecisionRecovery {
  readonly recordedBy: 'previous_release';
  readonly unproven: readonly UnprovenDecisionFact[];
}

/** What one decision did; the caller renders it and never re-decides anything. */
export interface AccessChangesReceipt {
  /**
   * The release the decision was recorded against. When `recovery` names `catalog_release` as
   * unproven this is only the release the retry submitted.
   */
  readonly catalogSnapshotId: CatalogSnapshotId;
  readonly decisionIds: readonly AccessChangeDecisionId[];
  /** Present only for a recovered decision of the previous release. */
  readonly recovery?: DecisionRecovery;
  /** The Roles an adoption was taken for, per item. */
  readonly selections?: readonly DecisionSelection[];
  /** A cell an undo deliberately left alone, with the reason it was unavailable (D7d). */
  readonly skipped: readonly UndoSkip[];
  readonly tenantId: TenantId;
}

export interface AccessChangesCommandsService {
  readonly adopt: (
    scope: OperationalScope,
    input: AdoptChangesInput,
  ) => Effect.Effect<AccessChangesReceipt, AccessChangesCommandFailure>;
  /** Declining narrows and grants nothing, so it never changes a role and needs no preview (O35). */
  readonly decline: (
    scope: OperationalScope,
    input: DeclineChangesInput,
  ) => Effect.Effect<AccessChangesReceipt, AccessChangesCommandFailure>;
  /** The preview of an adoption or of an undo, which reach different sets of roles. */
  readonly preview: (
    scope: OperationalScope,
    input: {
      readonly itemIds: readonly string[];
      readonly mode: 'adopt' | 'undo';
      /** The roles an adoption would reach per item; absent means every suggested role. */
      readonly roleChoices?: readonly RoleChoice[];
    },
  ) => Effect.Effect<AccessChangesPreview, AccessChangesCommandFailure>;
  /** The Novinky screen of one tenant, gated by the caller before it is read. */
  readonly read: (scope: OperationalScope) => Effect.Effect<AccessChangesView, AccessChangesCommandFailure>;
  /**
   * The published release on its own, for a reader that asks the gate about a declaration the
   * release published (Proč?). Items, decisions, roles and the holder preview are all tenant state
   * of the Novinky screen, so none of them is read here: the catalog is platform-wide and there is
   * no scope to narrow it by, and `None` means nothing has been published yet.
   */
  readonly readRelease: () => Effect.Effect<Option.Option<AccessChangesReleaseView>, AccessChangesCommandFailure>;
  /**
   * The name of every role of the tenant, for a reader that renders a role id it already holds: an
   * explanation names the role that granted a decision. Roles only - no release, no intent projection,
   * no memberships, no holder counts - and, like `readRelease`, no policy inside, so the caller gates
   * the read with its own capability first.
   */
  readonly roleNames: (
    scope: OperationalScope,
  ) => Effect.Effect<ReadonlyMap<RoleId, string>, AccessChangesCommandFailure>;
  /** Undoes the exact cells one adoption wrote, never something revoked afterwards (D7, D7d). */
  readonly undo: (
    scope: OperationalScope,
    input: UndoChangesInput,
  ) => Effect.Effect<AccessChangesReceipt, AccessChangesCommandFailure>;
}

export class AccessChangesCommands extends Context.Service<AccessChangesCommands, AccessChangesCommandsService>()(
  '@app/core-runtime/access/changes/commands/AccessChangesCommands',
) {}

const principalHolder = (principalId: PrincipalId): Holder => ({ _tag: 'Principal', principalId });

/** Every assignment of a tenant, whatever scope it belongs to: the preview filters by its own instant. */
const assignmentsOf = (intent: TenantProjectionIntent): readonly Assignment[] =>
  intent.scopes.flatMap(({ assignments }) => assignments);

/**
 * The cells an adoption writes into one role are the module's own placement, never a browser's: the
 * entry declares the modes and the record scope it supports. A capability that declares several
 * record scopes cannot be adopted blind, because choosing one is the person's decision.
 */
export const adoptionTargetsOf = (
  entry: CatalogSnapshotEntry,
  roleId: RoleId,
): Result.Result<readonly AdoptionTarget[], AccessChangesError> => {
  const selectors = entry.selectors.length === 0 ? (['all'] as const) : entry.selectors;
  const [selector] = selectors;
  if (selector === undefined) {
    return Result.fail(
      accessChangesError('access_changes_target_invalid', `capability ${entry.key} declares no adoptable record scope`),
    );
  }
  if (selectors.length > 1) {
    return Result.fail(
      accessChangesError(
        'access_changes_target_invalid',
        `capability ${entry.key} declares several record scopes (${selectors.join(', ')}); an administrator chooses one instead of adopting all of them`,
      ),
    );
  }
  const target: AdoptionTarget = { modes: [...entry.modes], roleId, selector };
  const issue = targetIssue(entry, target);
  return issue === undefined
    ? Result.succeed([target])
    : Result.fail(accessChangesError('access_changes_target_invalid', issue));
};

const orderedChanges = (changes: readonly CellChange[]): readonly CellChange[] =>
  changes.toSorted(
    (left, right) =>
      compareText(left.roleId, right.roleId) || compareText(cellSlotKey(left.cell), cellSlotKey(right.cell)),
  );

const reintroduced = (item: AccessChangeItem, releases: readonly CatalogSnapshot[]): boolean => {
  const index = releases.findIndex(({ id }) => id === item.catalogSnapshotId);
  return (
    item.kind === 'new' &&
    index > 0 &&
    releases.slice(0, index).some(({ entries }) => entries.some(({ key }) => key === item.capabilityKey))
  );
};

/** Why a stated mode and record scope cannot be used for this Role. */
const unusableChoice = (input: AdoptedCellsRequest, firstGrant: boolean): AccessChangesError =>
  accessChangesError(
    'access_changes_target_invalid',
    !firstGrant && carriesPredecessor(input)
      ? `role ${input.role.role.id} carries its own grant over; clear the modes and record scope, or leave the role out`
      : 'choose distinct modes and a record scope for a new or changed capability',
  );

const exactCellsFor = (
  input: {
    readonly entry: CatalogSnapshotEntry;
    readonly history: readonly RoleRevision[];
    readonly item: AccessChangeItem;
    readonly releases: readonly CatalogSnapshot[];
    readonly returned: boolean;
    readonly role: RoleWithRevision;
  },
  choice?: RoleChoice,
): Result.Result<readonly Cell[], AccessChangesError> => {
  const { entry, item, role } = input;
  const held = cellsOfCapability(role, item.capabilityKey);
  const explicit = choice?.modes !== undefined || choice?.selector !== undefined;
  const declaration = item.kind === 'declaration_changed';
  const firstGrant = takesFirstGrant(input);
  if (!explicit) {
    if (declaration) {
      return Result.succeed(held.filter((cell) => declarationHolds(entry, cell)));
    }
    return adoptedCellsOf(input, () =>
      Result.map(adoptionTargetsOf(entry, role.role.id), (targets) =>
        targets.flatMap((target) => targetsCells(entry, target)),
      ),
    );
  }
  const [first, ...rest] = choice.modes ?? [];
  if (
    first === undefined ||
    choice.selector === undefined ||
    new Set(choice.modes).size !== rest.length + 1 ||
    (!declaration && item.kind !== 'new' && !firstGrant)
  ) {
    return Result.fail(unusableChoice(input, firstGrant));
  }
  const target: AdoptionTarget = { modes: [first, ...rest], roleId: role.role.id, selector: choice.selector };
  const issue = targetIssue(entry, target);
  if (issue !== undefined) {
    return Result.fail(accessChangesError('access_changes_target_invalid', issue));
  }
  // An explicit choice can introduce a new mode, but never silently remove a local ceiling.
  const cells = targetsCells(entry, target).map(
    (cell) => held.find((current) => cellSlotKey(current) === cellSlotKey(cell)) ?? cell,
  );
  if (declaration || input.returned || firstGrant) {
    return Result.succeed(cells);
  }
  const adopted = adoptedCellsOf(input, () => Result.succeed(cells));
  const heldSlots = new Set(held.map(cellSlotKey));
  // A Role that ever held the key takes nothing from an adoption, so a new slot chosen for it would vanish.
  if (
    Result.isSuccess(adopted) &&
    adopted.success.length === 0 &&
    cells.some((cell) => !heldSlots.has(cellSlotKey(cell)))
  ) {
    return Result.fail(
      accessChangesError(
        'access_changes_target_invalid',
        `role ${role.role.id} holds or held ${item.capabilityKey}, so adopting does not change it; leave the role out or change it in the Role editor`,
      ),
    );
  }
  return adopted;
};

/**
 * What adopting one item would change, read from the release and the roles' cells and history — never
 * from the item's risk. A role that already holds the capability changes nothing for it (M1), a removed
 * capability takes away what the role still holds, and a target the module does not publish is not
 * adoptable at all, so it is never reported as a batchable no-op.
 */
export const adoptionDeltaOf = (
  item: AccessChangeItem,
  entries: ReadonlyMap<string, CatalogSnapshotEntry>,
  roles: readonly RoleWithRevision[],
  history: readonly RoleRevision[] = [],
  choice?: RoleChoice,
  returned = false,
  releases: readonly CatalogSnapshot[] = [],
): Result.Result<{ readonly added: readonly CellChange[]; readonly removed: readonly CellChange[] }, string> => {
  const entry = entries.get(item.capabilityKey);
  const added: CellChange[] = [];
  const removed: CellChange[] = [];
  for (const role of item.suggestedRoleIds.flatMap((suggested) => findRole(roles, suggested) ?? [])) {
    const roleId = role.role.id;
    if (entry === undefined) {
      removed.push(...cellsOfCapability(role, item.capabilityKey).map((cell) => ({ cell, roleId })));
    } else {
      const cells = exactCellsFor({ entry, history, item, releases, returned, role }, choice);
      if (Result.isFailure(cells)) {
        return Result.fail(cells.failure.reason);
      }
      if (item.kind === 'declaration_changed' || returned) {
        const slots = new Set(cells.success.map(cellSlotKey));
        removed.push(
          ...role.revision.cells.flatMap((cell) => (slots.has(cellSlotKey(cell)) ? [{ cell, roleId }] : [])),
        );
      }
      added.push(...cells.success.map((cell) => ({ cell, roleId })));
    }
  }
  return Result.succeed({ added: orderedChanges(added), removed: orderedChanges(removed) });
};

/**
 * The unchanged Full access role follows every release by itself (ADR-0030, accepted amendment of 19 December
 * 2026, #2249), so reading and deciding leave it out of every item, including one recorded before that rule.
 * Stored suggestions still name it (items.ts), so once a person changes it, it is offered again.
 */
const withoutFollowers = (item: AccessChangeItem, roles: readonly RoleWithRevision[]): AccessChangeItem => {
  const followers = new Set(roles.flatMap((role) => (followsFullAccess(role) ? [role.role.id] : [])));
  return followers.size === 0
    ? item
    : { ...item, suggestedRoleIds: item.suggestedRoleIds.filter((roleId) => !followers.has(roleId)) };
};

/** A split or risk change no Role holds anything of: without an explicit choice it could only be declined. */
const offersFirstGrant = ({ kind, suggestedRoleIds }: AccessChangeItem): boolean =>
  (kind === 'split' || kind === 'risk_changed') && suggestedRoleIds.length === 0;

/** What one item targets in each of its suggested roles; an empty cell list only acknowledges. */
const targetsOfItem = (
  item: AccessChangeItem,
  entry: CatalogSnapshotEntry | undefined,
  state: AccessChangesState,
  releases: readonly CatalogSnapshot[],
  choice?: RoleChoice,
): Result.Result<readonly AdoptionTarget[], AccessChangesError> => {
  const targets: AdoptionTarget[] = [];
  const returned = reintroduced(item, releases);
  // The offer as published: a chosen Role must not turn a suggestion-less offer into an ordinary one.
  const firstGrantOffer = offersFirstGrant(
    withoutFollowers(state.items.find(({ id }) => id === item.id) ?? item, state.roles),
  );
  for (const roleId of item.suggestedRoleIds) {
    const role = findRole(state.roles, roleId);
    // A removed capability grants no cell: the adoption strips it from the roles that still hold it,
    // so its target set names exactly those roles. A role the tenant lost is refused by the plan.
    const cells =
      entry === undefined || role === undefined
        ? Result.succeed<readonly Cell[]>([])
        : exactCellsFor({ entry, history: state.revisions, item, releases, returned, role }, choice);
    if (Result.isFailure(cells)) {
      return Result.fail(cells.failure);
    }
    // Where the Role's effect can be chosen, an empty one would close the offer without the person saying so.
    // Other kinds take no choice: an empty effect there is the acknowledgement the receipt records.
    if (
      (item.kind === 'new' || item.kind === 'declaration_changed' || firstGrantOffer) &&
      entry !== undefined &&
      role !== undefined &&
      cells.success.length === 0 &&
      !cellsOfCapability(role, item.capabilityKey).some((cell) => declarationHolds(entry, cell))
    ) {
      return Result.fail(
        accessChangesError(
          'access_changes_target_invalid',
          item.kind === 'declaration_changed' || returned || firstGrantOffer
            ? `role ${roleId} holds nothing of ${item.capabilityKey} to preserve; choose modes and a record scope, or leave the role out`
            : `role ${roleId} held ${item.capabilityKey} before and adopting does not restore it; leave the role out or change it in the Role editor`,
        ),
      );
    }
    targets.push({ cells: cells.success, roleId });
  }
  return Result.succeed(targets);
};

/**
 * The Roles one offered item (already without followers) can be adopted into: its suggestions, and for a new or changed
 * capability or a first-grant offer every other Role of the Tenant. The unchanged Full access role is never one.
 */
export const adoptableRoleIdsOf = (item: AccessChangeItem, roles: readonly RoleWithRevision[]): readonly RoleId[] =>
  item.kind === 'new' || item.kind === 'declaration_changed' || offersFirstGrant(item)
    ? [
        ...new Set([
          ...item.suggestedRoleIds,
          ...roles.flatMap((candidate) =>
            candidate.role.tenantId === item.tenantId && !followsFullAccess(candidate) ? [candidate.role.id] : [],
          ),
        ]),
      ]
    : item.suggestedRoleIds;

/**
 * Resolve choices only against the tenant's Role inventory. Suggestions are defaults, while a
 * cleanup or lineage change with a suggestion can only operate on Roles holding the predecessor.
 */
export const withChosenRoles = (
  items: readonly AccessChangeItem[],
  choices?: readonly RoleChoice[],
  roles: readonly RoleWithRevision[] = [],
): Result.Result<readonly AccessChangeItem[], AccessChangesError> => {
  const offered = items.map((item) => withoutFollowers(item, roles));
  const available = (item: AccessChangeItem): readonly RoleId[] => adoptableRoleIdsOf(item, roles);
  const named = new Set<string>();
  for (const choice of choices ?? []) {
    if (named.has(choice.itemId)) {
      return Result.fail(
        accessChangesError('access_changes_target_invalid', `item ${choice.itemId} names its roles twice`),
      );
    }
    named.add(choice.itemId);
    const item = offered.find(({ id }) => id === choice.itemId);
    if (item === undefined) {
      return Result.fail(
        accessChangesError(
          'access_changes_target_invalid',
          `roles were chosen for ${choice.itemId}, which is not decided`,
        ),
      );
    }
    const unique = new Set(choice.roleIds);
    if (unique.size === 0 || unique.size !== choice.roleIds.length) {
      return Result.fail(
        accessChangesError('access_changes_target_invalid', `item ${choice.itemId} needs at least one distinct role`),
      );
    }
    const foreign = choice.roleIds.find((roleId) => !available(item).some((candidate) => candidate === roleId));
    if (foreign !== undefined) {
      return Result.fail(
        accessChangesError('access_changes_target_invalid', `role ${foreign} is unavailable for item ${choice.itemId}`),
      );
    }
  }
  return Result.succeed(
    offered.map((item) => {
      const choice = choices?.find(({ itemId }) => itemId === item.id);
      return choice === undefined
        ? item
        : {
            ...item,
            suggestedRoleIds: available(item).filter((suggested) => choice.roleIds.some((id) => id === suggested)),
          };
    }),
  );
};

/** The selection a batch of items means: each item adopted into its own suggested roles. */
const selectionOf = (
  items: readonly AccessChangeItem[],
  entries: ReadonlyMap<string, CatalogSnapshotEntry>,
  state: AccessChangesState,
  releases: readonly CatalogSnapshot[],
  choices?: readonly RoleChoice[],
): Result.Result<readonly AdoptionSelection[], AccessChangesError> => {
  const selection: AdoptionSelection[] = [];
  for (const item of items) {
    const choice = choices?.find(({ itemId }) => itemId === item.id);
    if (item.kind === 'removed' && (choice?.selector !== undefined || choice?.modes !== undefined)) {
      return Result.fail(
        accessChangesError('access_changes_target_invalid', 'a removal cannot add a mode or record scope'),
      );
    }
    const targets = targetsOfItem(item, entries.get(item.capabilityKey), state, releases, choice);
    if (Result.isFailure(targets)) {
      return Result.fail(targets.failure);
    }
    const [firstTarget, ...restTargets] = targets.success;
    if (firstTarget === undefined) {
      return Result.fail(
        accessChangesError(
          'access_changes_target_invalid',
          `capability ${item.capabilityKey} suggests no role to adopt it into; choose a Role explicitly`,
        ),
      );
    }
    selection.push({ itemId: item.id, targets: [firstTarget, ...restTargets] });
  }
  return Result.succeed(selection);
};

// Length-prefix each value so punctuation inside a label cannot alias another intent.
const identity = (parts: readonly (string | undefined)[]): string =>
  parts.map((value) => (value === undefined ? '-' : `${value.length}:${value}`)).join('');

const choicesIdentity = (choices?: readonly RoleChoice[]): string =>
  identity(
    (choices ?? [])
      .toSorted((left, right) => compareText(left.itemId, right.itemId))
      .map(({ itemId, modes, reconsiderDeclineId, roleIds, selector }) =>
        identity([
          itemId,
          identity(roleIds.toSorted(compareText)),
          modes === undefined ? undefined : identity(modes.toSorted(compareText)),
          selector,
          reconsiderDeclineId,
        ]),
      ),
  );

/**
 * The token a decision echoes back. It covers the affected holders and the head revision of every role
 * the decision reaches, so a role edited or revoked since the preview makes it stale (D7b).
 */
const decisionToken = (
  preview: AdoptionPreview,
  roles: readonly RoleWithRevision[],
  binding: {
    readonly choices?: readonly RoleChoice[] | undefined;
    readonly mode: 'adopt' | 'undo';
    readonly scope: OperationalScope;
    readonly snapshot: CatalogSnapshot;
  },
): AccessPreviewFingerprint => {
  const lines: string[] = [
    preview.fingerprint,
    binding.mode,
    binding.scope.tenantId,
    binding.scope.principalId,
    binding.snapshot.id,
    binding.snapshot.digest,
    choicesIdentity(binding.choices),
  ];
  const roleIds = new Set(preview.items.flatMap((item) => item.roleIds));
  for (const roleId of [...roleIds].toSorted(compareText)) {
    lines.push(`${roleId}:${findRole(roles, roleId)?.revision.id ?? ''}`);
  }
  return AccessPreviewFingerprintSchema.make(Hex.encode(sha256(utf8ToBytes(lines.join('\n')))));
};

/** The declaration one item's release replaced, and the one it published. */
const declarationChangeOf = (item: AccessChangeItem, releases: readonly CatalogSnapshot[]): DeclarationChange => {
  const index = releases.findIndex(({ id }) => id === item.catalogSnapshotId);
  const after = releases[index]?.entries.find(({ key }) => key === item.capabilityKey);
  const previous = releases[index - 1];
  const predecessorKeys = [
    item.capabilityKey,
    ...(item.lineageFrom.length > 0 || after === undefined ? item.lineageFrom : lineageParents(after)),
  ];
  const before = predecessorKeys
    .map((key) => previous?.entries.find((entry) => entry.key === key))
    .find((entry) => entry !== undefined);
  return withOptional(withOptional({}, before === undefined ? {} : { before }), after === undefined ? {} : { after });
};

/** The first plan that succeeds under any basis this person holds; the first refusal if none does. */
const firstAcceptedPlan = <Plan>(
  bases: readonly AccessConfigureBasis[],
  plan: (basis: AccessConfigureBasis) => Result.Result<Plan, AccessChangesError>,
): Result.Result<Plan, AccessChangesError> => {
  let refused: AccessChangesError | undefined;
  for (const basis of bases) {
    const planned = plan(basis);
    if (Result.isSuccess(planned)) {
      return planned;
    }
    refused ??= planned.failure;
  }
  return Result.fail(refused ?? accessChangesError('access_changes_authority_missing', 'no basis was checked'));
};

const individualIdsOf = (views: readonly AccessChangesItemView[]): readonly string[] => {
  const ids: string[] = [];
  for (const { id, requiresIndividualDecision } of views) {
    if (requiresIndividualDecision) {
      ids.push(id);
    }
  }
  return ids;
};

/**
 * Request identity: the same person, tenant, command and idempotency key always derive the same
 * batch, decision and successor-revision identifiers. A retry therefore finds its own recorded
 * decision instead of taking a second one (O54: a decision is never repeated).
 */
const batchIdOf = (input: {
  readonly command: 'adopt' | 'decline' | 'undo';
  readonly idempotencyKey: string;
  readonly tenantId: string;
}): string => stableUuid(['ontos.access.changes.batch', input.tenantId, input.command, input.idempotencyKey].join(':'));

/** A preview takes no decision, so its identities are derived from the tenant and never recorded. */
const previewBatchId = (tenantId: string): string => stableUuid(['ontos.access.changes.preview', tenantId].join(':'));

const decisionIdOf = (batchId: string, itemId: string, request?: AdoptChangesInput | DeclineChangesInput): string =>
  stableUuid(
    identity([
      'ontos.access.changes.decision',
      batchId,
      itemId,
      request?.catalogSnapshotId,
      request !== undefined && 'previewToken' in request ? request.previewToken : undefined,
      request !== undefined && 'namedEffect' in request ? request.namedEffect : undefined,
      request !== undefined && 'roleChoices' in request ? choicesIdentity(request.roleChoices) : undefined,
    ]),
  );

const replayIssue = (
  decisions: readonly AccessChangeDecision[],
  scope: OperationalScope,
  input: AdoptChangesInput | DeclineChangesInput,
) => {
  const requested = new Set(input.itemIds);
  return decisions.length !== input.itemIds.length ||
    decisions.some(
      (decision) =>
        decision.decidedBy !== scope.principalId ||
        !requested.has(decision.itemId) ||
        decision.id !== decisionIdOf(decision.batchId, decision.itemId, input),
    )
    ? accessChangesCommandError(
        'access_changes_command_conflict',
        'this idempotency key already identifies a different decision',
      )
    : undefined;
};

/*
 * The previous release recorded a decision under a colon-joined identity that binds no payload, and
 * stored no receipt. Those rows are only ever read back.
 */
const previousReleaseDecisionId = (batchId: string, itemId: string): string =>
  stableUuid(['ontos.access.changes.decision', batchId, itemId].join(':'));

/** Whether a written revision contradicts the Role choice the retry submits for its item. */
const contradictsChoice = (revision: RoleRevision, capabilityKey: CapabilityKey, choice: RoleChoice): boolean => {
  if (!choice.roleIds.some((roleId) => roleId === revision.roleId)) {
    return true;
  }
  const { modes, selector } = choice;
  if (modes === undefined || selector === undefined) {
    return false;
  }
  const slots = new Set(revision.cells.map(cellSlotKey));
  // A slot is a key, a mode and a record scope, so whichever ceiling was written does not matter.
  const written = revision.cells.find((cell) => cell.capabilityKey === capabilityKey)?.amountCeiling;
  return modes.some((mode) => !slots.has(cellSlotKey(cellOf(capabilityKey, mode, selector, written))));
};

/**
 * What the stored facts still prove about a previous release decision: who decided which items, and,
 * through the revisions it wrote, the release and the Roles. A retry they disprove is another
 * decision; everything they cannot prove is named, never filled in.
 */
const previousReleaseReceipt = (
  state: AccessChangesState,
  recorded: readonly AccessChangeDecision[],
  scope: OperationalScope,
  input: AdoptChangesInput | DeclineChangesInput,
  choices: readonly RoleChoice[],
): Result.Result<AccessChangesReceipt, AccessChangesCommandFailure> => {
  const requested = new Set(input.itemIds);
  const items = new Map<string, AccessChangeItem>(state.items.map((item) => [item.id, item]));
  const revisions = new Map<string, RoleRevision>(state.revisions.map((revision) => [revision.id, revision]));
  const chosen = new Map(choices.map((choice) => [choice.itemId, choice]));
  const releases: CatalogSnapshotId[] = [];
  let disproved =
    recorded.length !== input.itemIds.length ||
    recorded.some(({ decidedBy, itemId }) => decidedBy !== scope.principalId || !requested.has(itemId)) ||
    choices.some(({ itemId }) => !requested.has(itemId));
  for (const { itemId, roleRevisionIds } of recorded) {
    const item = items.get(itemId);
    const choice = chosen.get(itemId);
    for (const revisionId of roleRevisionIds) {
      const revision = revisions.get(revisionId);
      if (
        item === undefined ||
        revision === undefined ||
        revision.catalogSnapshotId !== input.catalogSnapshotId ||
        (choice !== undefined && contradictsChoice(revision, item.capabilityKey, choice))
      ) {
        disproved = true;
      } else {
        releases.push(revision.catalogSnapshotId);
      }
    }
  }
  if (disproved) {
    return Result.fail(
      accessChangesCommandError(
        'access_changes_command_conflict',
        'this idempotency key already identifies a different decision',
      ),
    );
  }
  const unproven: UnprovenDecisionFact[] = ['request_payload'];
  const [release] = releases;
  if (release === undefined) {
    unproven.push('catalog_release');
  }
  if (recorded.some(({ decision }) => decision === 'undo')) {
    unproven.push('skipped_cells');
  }
  return Result.succeed({
    catalogSnapshotId: release ?? CatalogSnapshotIdSchema.make(input.catalogSnapshotId),
    decisionIds: recorded.map(({ id }) => id),
    recovery: { recordedBy: 'previous_release', unproven },
    skipped: [],
    tenantId: TenantIdSchema.make(scope.tenantId),
  });
};

const revisionIdOf = (batchId: string, roleId: RoleId): string =>
  stableUuid(['ontos.access.changes.revision', batchId, roleId].join(':'));

const recordedBatch = (state: AccessChangesState, batchId: string): readonly AccessChangeDecision[] | undefined => {
  const recorded: AccessChangeDecision[] = [];
  for (const decision of state.decisions) {
    if (decision.batchId === batchId) {
      recorded.push(decision);
    }
  }
  return recorded.length === 0 ? undefined : recorded;
};

const selectionsByDecisionOf = (state: AccessChangesState) =>
  new Map(
    state.decisions.flatMap(({ batchId, id, itemId }) => {
      const selection = state.receipts?.get(batchId)?.selections?.find((candidate) => candidate.itemId === itemId);
      return selection === undefined
        ? []
        : [[id, { acknowledgedRoleIds: selection.acknowledgedRoleIds, roleIds: selection.roleIds }] as const];
    }),
  );

const decisionIdsOf = (decisions: readonly AccessChangeDecision[]): readonly AccessChangeDecisionId[] =>
  decisions.map(({ id }) => id);

const targetedRoleIds = (selection: readonly AdoptionSelection[]): readonly RoleId[] => {
  const seen = new Set<RoleId>();
  for (const { targets } of selection) {
    for (const { roleId } of targets) {
      seen.add(roleId);
    }
  }
  return [...seen].toSorted(compareText);
};

const roleIdsOfAdoption = (state: AccessChangesState, adoption: AccessChangeDecision): readonly RoleId[] => {
  const seen = new Set<RoleId>();
  for (const revisionId of adoption.roleRevisionIds) {
    const revision = state.revisions.find(({ id }) => id === revisionId);
    if (revision !== undefined) {
      seen.add(revision.roleId);
    }
  }
  return [...seen].toSorted(compareText);
};

const entryMapOf = (snapshot: CatalogSnapshot): ReadonlyMap<string, CatalogSnapshotEntry> =>
  new Map(snapshot.entries.map((entry) => [entry.key, entry]));

/** No release yet: every item is then a pending descriptor nothing may be adopted from (O1). */
const EMPTY_ENTRIES: ReadonlyMap<string, CatalogSnapshotEntry> = new Map();

const roleSummary = (role: RoleWithRevision, assignments: readonly Assignment[], at: Date): RoleSummary => {
  let holderCount = 0;
  for (const assignment of assignments) {
    if (assignment.roleId === role.role.id && isActiveAssignment(assignment, at)) {
      holderCount += 1;
    }
  }
  const head = withOptional(
    {
      catalogSnapshotId: role.revision.catalogSnapshotId,
      cells: Object.freeze([...role.revision.cells]),
      createdAt: role.revision.createdAt,
      createdBy: role.revision.createdBy,
      provenance: role.revision.provenance,
      revision: role.revision.revision,
      roleRevisionId: role.revision.id,
    },
    role.revision.templateKey === undefined ? {} : { templateKey: role.revision.templateKey },
  );
  const summary = withOptional(
    {
      cells: Object.freeze([...role.revision.cells]),
      headRevision: Object.freeze(head),
      holderCount,
      name: role.role.name,
      roleId: role.role.id,
      scope: role.role.legalEntityId === undefined ? ('tenant' as const) : ('company' as const),
    },
    role.role.legalEntityId === undefined ? {} : { legalEntityId: role.role.legalEntityId },
  );
  return Object.freeze(summary);
};

const holdersOf = (item: AccessChangeItem, assignments: readonly Assignment[], at: Date): readonly AffectedHolder[] => {
  const suggested = new Set<RoleId>(item.suggestedRoleIds);
  const holders: AffectedHolder[] = [];
  for (const assignment of assignments) {
    if (suggested.has(assignment.roleId) && isActiveAssignment(assignment, at)) {
      holders.push({
        assignmentIncarnationId: assignment.incarnationId,
        holder: assignment.holder,
        roleId: assignment.roleId,
      });
    }
  }
  return holders.toSorted(
    (left, right) =>
      compareText(left.roleId, right.roleId) ||
      compareText(left.assignmentIncarnationId, right.assignmentIncarnationId),
  );
};

/** The same before/after from the plans an undo would take, which already computed the next cells. */
const roleChangesOfEdits = (
  edits: readonly { readonly cells: readonly Cell[]; readonly roleId: RoleId; readonly sourceRevisionId: string }[],
  roles: readonly RoleWithRevision[],
): readonly RoleCellChange[] => {
  const roleChanges: RoleCellChange[] = [];
  for (const edit of edits) {
    const role = findRole(roles, edit.roleId);
    if (role !== undefined) {
      roleChanges.push({
        after: edit.cells,
        before: role.revision.cells,
        expectedRevisionId: edit.sourceRevisionId,
        roleId: edit.roleId,
      });
    }
  }
  return roleChanges;
};

/** What one item would do to the tenant's roles, and the batch rule read from it (never from risk). */
export interface ItemDecisionFacts {
  readonly addedCells: readonly CellChange[];
  readonly batchEligible: boolean;
  readonly removedCells: readonly CellChange[];
  /** This item may grant authority a Role does not hold today (P10 safety rule). */
  readonly widens: boolean;
}

export interface ItemDecisionFactsRequest {
  readonly choice?: RoleChoice | undefined;
  readonly entries: ReadonlyMap<string, CatalogSnapshotEntry>;
  readonly item: AccessChangeItem;
  /** The release being adopted: an item of an older release is never batched with this one. */
  readonly releaseId: string;
  readonly releases?: readonly CatalogSnapshot[];
  /** Every revision of the tenant's roles; without it only the current revisions are the history. */
  readonly revisions?: readonly RoleRevision[];
  readonly roles: readonly RoleWithRevision[];
}

/**
 * Whether the release's descriptor is proven to offer nothing any earlier one did not. Every earlier
 * descriptor counts, because a Role may still hold the meaning of any of them (C1); no history, or a
 * return after removal, proves nothing.
 */
const provenNotWider = (input: ItemDecisionFactsRequest, returned: boolean): boolean => {
  const releases = input.releases ?? [];
  const index = releases.findIndex(({ id }) => id === input.item.catalogSnapshotId);
  const entry = input.entries.get(input.item.capabilityKey);
  if (index === -1 || entry === undefined || returned) {
    return false;
  }
  const keys = new Set([input.item.capabilityKey, ...input.item.lineageFrom, ...lineageParents(entry)]);
  const earlier = releases.slice(0, index).flatMap(({ entries }) => entries.filter(({ key }) => keys.has(key)));
  // Newly admitting the administration page adds no grant (O88), but the person reviewing must still be warned.
  const opensAdminPage =
    entry.admitsAdminSurface === true && earlier.some((before) => before.admitsAdminSurface === false);
  return earlier.length > 0 && !opensAdminPage && !widensSurface(entry, earlier);
};

/** Read from the permission surfaces: removing and re-adding one slot can still change its meaning. */
const widensAccess = (input: ItemDecisionFactsRequest, added: readonly CellChange[], returned: boolean): boolean => {
  if (added.length === 0) {
    return false;
  }
  if (!provenNotWider(input, returned)) {
    return true;
  }
  // A like-for-like rename replicates held cells under its new key.
  return (
    input.item.kind !== 'renamed' &&
    added.some(({ cell, roleId }) => {
      const held = findRole(input.roles, roleId)?.revision.cells ?? [];
      return !held.some((current) => cellContentKey(current) === cellContentKey(cell));
    })
  );
};

/**
 * A new routine capability may add cells in a batch. A change to an existing capability needs
 * individual review even when the number of cells stays the same.
 */
export const itemDecisionFactsOf = (input: ItemDecisionFactsRequest): ItemDecisionFacts => {
  const entry = input.entries.get(input.item.capabilityKey);
  const risk = entry === undefined ? input.item.risk : higherRisk(input.item.risk, entry.risk);
  const returned = reintroduced(input.item, input.releases ?? []);
  const delta = adoptionDeltaOf(
    input.item,
    input.entries,
    input.roles,
    input.revisions,
    input.choice,
    returned,
    input.releases,
  );
  const added = Result.isSuccess(delta) ? delta.success.added : [];
  const removed = Result.isSuccess(delta) ? delta.success.removed : [];
  const widens = Result.isFailure(delta) ? true : widensAccess(input, added, returned);
  return {
    addedCells: added,
    batchEligible:
      input.item.status === 'pending' &&
      !needsIndividualDecision(risk, input.item.kind, returned) &&
      (Result.isSuccess(delta) ||
        (input.choice === undefined && input.item.kind === 'new' && (entry?.selectors.length ?? 0) > 1)) &&
      (input.item.kind === 'removed' ? entry === undefined : entry !== undefined) &&
      input.item.catalogSnapshotId === input.releaseId,
    removedCells: removed,
    widens,
  };
};

/**
 * The first later release that changed the meaning an item was offered with, even if a release after
 * it restored the old descriptor.
 */
const supersedingReleaseOf = (
  item: AccessChangeItem,
  releases: readonly CatalogSnapshot[],
): CatalogSnapshot | undefined => {
  const index = releases.findIndex(({ id }) => id === item.catalogSnapshotId);
  if (index === -1) {
    return undefined;
  }
  const original = releases[index]?.entries.find(({ key }) => key === item.capabilityKey);
  return releases.slice(index + 1).find(({ entries }) => {
    const current = entries.find(({ key }) => key === item.capabilityKey);
    return original === undefined
      ? current !== undefined || item.kind !== 'removed'
      : current === undefined || !sameCatalogEffect(original, current);
  });
};

/** Reject a superseded backlog item. Equivalent releases do not invalidate a single-item preview. */
const currentItem = (
  item: AccessChangeItem,
  releases: readonly CatalogSnapshot[],
  snapshot: CatalogSnapshot,
): boolean =>
  item.catalogSnapshotId === snapshot.id ||
  (releases.some(({ id }) => id === item.catalogSnapshotId) &&
    releases.at(-1)?.id === snapshot.id &&
    supersedingReleaseOf(item, releases) === undefined);

interface ItemViewRequest {
  readonly assignments: readonly Assignment[];
  readonly at: Date;
  readonly choice?: RoleChoice | undefined;
  readonly entries: ReadonlyMap<string, CatalogSnapshotEntry>;
  /** The cells the release step gives an unchanged Full access role over the current release (`followedFullAccessCells`). */
  readonly followedCells: readonly Cell[];
  readonly item: AccessChangeItem;
  readonly releaseId: string;
  readonly releases: readonly CatalogSnapshot[];
  readonly revisions: readonly RoleRevision[];
  readonly roles: readonly RoleWithRevision[];
}

const NO_RELEASE_FOLLOW: ReleaseFollowOfItem = { automaticPendingRoleIds: [], automaticRoleIds: [] };

const itemView = (input: ItemViewRequest): AccessChangesItemView => {
  const { assignments, at, releaseId, releases, revisions, roles } = input;
  const item = withoutFollowers(input.item, roles);
  // A superseded offer is shown as it was made; the latest descriptor would describe another effect.
  const superseding = supersedingReleaseOf(item, releases);
  const offered = releases.find(({ id }) => id === item.catalogSnapshotId);
  const entries = superseding === undefined || offered === undefined ? input.entries : entryMapOf(offered);
  const entry = entries.get(item.capabilityKey);
  const risk = entry === undefined ? item.risk : higherRisk(item.risk, entry.risk);
  const facts = itemDecisionFactsOf({ choice: input.choice, entries, item, releaseId, releases, revisions, roles });
  const added = facts.addedCells;
  const removed = facts.removedCells;
  const { batchEligible, widens } = facts;
  // A new capability is never written into a Role that holds or held it, so a screen must not offer those.
  const unchangeableRoleIds =
    superseding === undefined
      ? roles.flatMap((role) => {
          const held =
            (item.kind === 'new' && !reintroduced(item, releases) && everHeld(role, revisions, item.capabilityKey)) ||
            (offersFirstGrant(item) &&
              entry !== undefined &&
              !takesFirstGrant({ entry, history: revisions, item, releases, role }) &&
              !carriesPredecessor({ entry, history: revisions, item, role }));
          return held && !followsFullAccess(role) ? [role.role.id] : [];
        })
      : [];
  const unchangeable = new Set(unchangeableRoleIds);
  // A change only the unchanged Full access role could take has no Role to adopt it into, so no batch carries it.
  const adoptable = adoptableRoleIdsOf(item, roles).length > 0;
  // The release step follows the current release; an offer a later release superseded claims nothing for it.
  const follow =
    superseding === undefined ? releaseFollowOf(input.item, input.followedCells, roles) : NO_RELEASE_FOLLOW;
  const view = withOptional(
    withOptional(
      {
        addedCells: Object.freeze(added),
        automaticPendingRoleIds: Object.freeze([...follow.automaticPendingRoleIds]),
        automaticRoleIds: Object.freeze([...follow.automaticRoleIds]),
        batchEligible: batchEligible && adoptable && unchangeable.isDisjointFrom(new Set(item.suggestedRoleIds)),
        capabilityKey: item.capabilityKey,
        catalogSnapshotId: item.catalogSnapshotId,
        createdAt: item.createdAt,
        declaration: declarationChangeOf(item, releases),
        holders: Object.freeze(holdersOf(item, assignments, at)),
        id: item.id,
        kind: item.kind,
        lineageFrom: Object.freeze([...item.lineageFrom]),
        removedCells: Object.freeze(removed),
        requiresIndividualDecision: needsIndividualDecision(risk, item.kind, reintroduced(item, releases)),
        risk,
        status: item.status,
        suggestedRoleIds: Object.freeze([...item.suggestedRoleIds]),
        unchangeableRoleIds: Object.freeze(unchangeableRoleIds),
        widens,
      },
      withOptional(
        entry === undefined ? {} : { entry },
        superseding === undefined ? {} : { supersededByCatalogSnapshotId: superseding.id },
      ),
    ),
    // A removal has no entry to name, so its effect is named from the item itself.
    entry === undefined && item.kind !== 'removed' ? {} : { namedEffect: adoptionEffectLabel(item, entry) },
  );
  return Object.freeze(view);
};

const releaseView = (snapshot: CatalogSnapshot): AccessChangesReleaseView =>
  Object.freeze({
    catalogSnapshotId: snapshot.id,
    digest: snapshot.digest,
    entries: Object.freeze([...snapshot.entries]),
    publishedAt: snapshot.publishedAt,
  });

/** The published release as a consumer reads it: the release and nothing of the tenant. */
export const publishedReleaseView = (
  snapshot: Option.Option<CatalogSnapshot>,
): Option.Option<AccessChangesReleaseView> =>
  Option.isSome(snapshot) ? Option.some(releaseView(snapshot.value)) : Option.none();

/** The names of a tenant's roles, keyed by id: the only part of the screen a label read needs. */
export const roleNamesOf = (roles: readonly RoleWithRevision[]): ReadonlyMap<RoleId, string> =>
  new Map(roles.map(({ role }) => [role.id, role.name]));

/**
 * A decision taken for one company reaches that company's roles only (O88), and a tenant decision keeps
 * reaching whichever roles tenant authority already covers - a tenant-wide decision narrowed by hand
 * would write into a company the person was not validated for. Refused, never silently filtered: a
 * partially written decision is the one outcome nobody can review afterwards.
 */
export const decisionScopeIssue = (input: {
  readonly legalEntityId?: LegalEntityId;
  readonly roleIds: readonly RoleId[];
  readonly roles: readonly RoleWithRevision[];
}): AccessChangesError | undefined => {
  const { legalEntityId } = input;
  if (legalEntityId === undefined) {
    return undefined;
  }
  const outside: string[] = [];
  for (const roleId of input.roleIds) {
    const role = findRole(input.roles, roleId);
    if (role !== undefined && role.role.legalEntityId !== legalEntityId) {
      outside.push(roleId);
    }
  }
  return outside.length === 0
    ? undefined
    : accessChangesError(
        'access_changes_target_invalid',
        `the decision is taken for company ${legalEntityId}, and roles ${outside.toSorted(compareText).join(', ')} belong to another scope`,
      );
};

const storeFailure = (failure: { readonly code: string; readonly reason: string }) =>
  failure.code === 'access_changes_store_unavailable'
    ? accessChangesCommandError('access_changes_command_unavailable', `${failure.code}: ${failure.reason}`)
    : accessChangesCommandError('access_changes_command_conflict', `${failure.code}: ${failure.reason}`);

const intentFailure = (failure: AccessIntentError) =>
  failure.code === 'access_intent_unavailable'
    ? accessChangesCommandError('access_changes_command_unavailable', `${failure.code}: ${failure.reason}`)
    : accessChangesCommandError('access_changes_command_conflict', `${failure.code}: ${failure.reason}`);

/**
 * Reconciliation runs only after a decision is recorded, or while replaying one, so no refusal of it means
 * "nothing was saved": the change is saved and its permissions are still pending. The caller says so, and a retry
 * of the same request finds the saved change and only runs its projection again.
 */
const projectionFailure = (failure: { readonly code: string; readonly reason: string }) =>
  failure.code === 'access_projection_write_plan_refused'
    ? accessChangesCommandError('access_changes_command_conflict', `${failure.code}: ${failure.reason}`)
    : accessChangesCommandError(
        'access_changes_command_saved_projection_pending',
        `${failure.code}: ${failure.reason}`,
      );

const releaseMissing = () =>
  accessChangesCommandError(
    'access_changes_command_release_missing',
    'No release has been published yet, so there is nothing to adopt',
  );

const authorityAbsent = () =>
  accessChangesCommandError(
    'access_changes_command_authority_absent',
    'This person administers no scope of this tenant, so they decide no change',
  );

const adoptionOf = (
  state: AccessChangesState,
  itemId: string,
): Result.Result<AccessChangeDecision, AccessChangesCommandFailure> => {
  const undone = new Set<string>();
  for (const decision of state.decisions) {
    if (decision.decision === 'undo' && decision.undoesDecisionId !== undefined) {
      undone.add(decision.undoesDecisionId);
    }
  }
  const adoption = state.decisions.find(
    (decision) => decision.decision === 'adopt' && decision.itemId === itemId && !undone.has(decision.id),
  );
  return adoption === undefined
    ? Result.fail(
        accessChangesError(
          'access_changes_adoption_not_undoable',
          `item ${itemId} has no adoption of this tenant that is still undoable`,
        ),
      )
    : Result.succeed(adoption);
};

const undoSelectionOf = (
  state: AccessChangesState,
  itemId: string,
): Result.Result<UndoSelection, AccessChangesCommandFailure> => {
  const item = state.items.find(({ id }) => id === itemId);
  return item === undefined
    ? Result.fail(
        accessChangesError('access_changes_item_unavailable', `item ${itemId} is not part of this tenant's changes`),
      )
    : Result.map(adoptionOf(state, itemId), (adoption) => ({ adoption, item }));
};

interface PrepareDecision {
  readonly assignments: readonly Assignment[];
  readonly at: Date;
  readonly bases: readonly AccessConfigureBasis[];
  readonly choices: readonly RoleChoice[] | undefined;
  readonly intent: TenantProjectionIntent;
  readonly items: readonly AccessChangeItem[];
  readonly releases: readonly CatalogSnapshot[];
  readonly scope: OperationalScope;
  readonly snapshot: CatalogSnapshot;
  readonly state: AccessChangesState;
  readonly write?: AdoptChangesInput;
}

const prepareDecision = (input: PrepareDecision) => {
  const { assignments, at, bases, choices, intent, items, releases, scope, snapshot, state, write } = input;
  const entries = entryMapOf(snapshot);
  const reconsideredItemIds: AccessChangeItem['id'][] = [];
  for (const item of items) {
    const prior = choices?.find(({ itemId }) => itemId === item.id)?.reconsiderDeclineId;
    if (prior !== undefined) {
      if (
        item.status !== 'declined' ||
        !state.decisions.some(
          (decision) =>
            decision.id === prior &&
            decision.itemId === item.id &&
            decision.decision === 'decline' &&
            decision.tenantId === scope.tenantId,
        )
      ) {
        return Result.fail(
          accessChangesError('access_changes_item_unavailable', 'the referenced Decline is not current for this item'),
        );
      }
      reconsideredItemIds.push(item.id);
    }
    if (!currentItem(item, releases, snapshot) || (items.length > 1 && item.catalogSnapshotId !== snapshot.id)) {
      return Result.fail(
        accessChangesError('access_changes_item_unavailable', 'the release changed the selected effect or batch'),
      );
    }
  }
  const selection = selectionOf(items, entries, state, releases, choices);
  if (Result.isFailure(selection)) {
    return Result.fail(selection.failure);
  }
  const preview = previewAdoption({
    assignments,
    at,
    items: selection.success.map(({ itemId, targets }) => ({ itemId, roleIds: targets.map(({ roleId }) => roleId) })),
  });
  const token = decisionToken(preview, state.roles, { choices, mode: 'adopt', scope, snapshot });
  if (write !== undefined && token !== write.previewToken) {
    return Result.fail(
      accessChangesError('access_changes_preview_stale', 'the reviewed release, targets, holders or Roles changed'),
    );
  }
  const batchId =
    write === undefined
      ? previewBatchId(scope.tenantId)
      : batchIdOf({ command: 'adopt', idempotencyKey: write.idempotencyKey, tenantId: scope.tenantId });
  const namedEffects = new Map<string, string>();
  for (const item of items) {
    const label = write === undefined ? adoptionEffectLabel(item, entries.get(item.capabilityKey)) : write.namedEffect;
    if (label !== undefined) {
      namedEffects.set(item.id, label);
    }
  }
  const planned = firstAcceptedPlan(bases, (authority) =>
    planAdoption({
      actor: principalHolder(PrincipalIdSchema.make(scope.principalId)),
      assignments,
      authority,
      batchId,
      decidedAt: at,
      decisionIds: new Map(items.map(({ id }) => [id, decisionIdOf(batchId, id, write)])),
      entries: snapshot.entries,
      items: state.items,
      membership: withGrantorHistory(intent, state.releaseForGrant, releases, snapshot.id),
      namedEffects,
      newRevisionIds: new Map(
        targetedRoleIds(selection.success).map((roleId) => [roleId, revisionIdOf(batchId, roleId)]),
      ),
      preview,
      reconsideredItemIds,
      reintroducedKeys: new Set(items.flatMap((item) => (reintroduced(item, releases) ? [item.capabilityKey] : []))),
      roles: state.roles,
      selections: selection.success,
      tenantId: scope.tenantId,
    }),
  );
  return Result.isSuccess(planned) ? Result.succeed({ plan: planned.success, token }) : Result.fail(planned.failure);
};

interface ConfigureBasesRequest {
  readonly at: Date;
  readonly held: readonly AccessMembership[];
  readonly intent: TenantProjectionIntent;
  readonly scope: OperationalScope;
}

const installedModules = (intent: TenantProjectionIntent) =>
  new Set(intent.scopes.flatMap(({ installations }) => installations.map(({ moduleKey }) => moduleKey)));

const basesFor = (input: ConfigureBasesRequest): readonly AccessConfigureBasis[] =>
  configureBasesOf({
    actor: PrincipalIdSchema.make(input.scope.principalId),
    at: input.at,
    intent: input.intent,
    memberships: input.held,
  });

/**
 * The seam as a service. Its collaborators are read from the request's context, so a caller cannot
 * hand it a store, a loader or a projection writer of its own choosing.
 */
/** The collaborators of the seam, as the request's context provides them (never a caller's choice). */
export type AccessChangesCommandContext =
  | AccessChangesStore
  | AccessMembershipStore
  | AccessProjectionWriter
  | TenantIntentLoader;

export const makeAccessChangesCommands = (
  context: Context.Context<AccessChangesCommandContext>,
): AccessChangesCommandsService => {
  const store: AccessChangesStoreService = Context.get(context, AccessChangesStore);
  const memberships: Pick<AccessMembershipStoreService, 'loadTenantMemberships'> = Context.get(
    context,
    AccessMembershipStore,
  );
  const projection: Pick<AccessProjectionWriterService, 'reconcileTenant'> = Context.get(
    context,
    AccessProjectionWriter,
  );
  const loader: Pick<TenantIntentLoaderService, 'loadProjection'> = Context.get(context, TenantIntentLoader);

  const loadProjection = (scope: OperationalScope) => loader.loadProjection(scope).pipe(Effect.mapError(intentFailure));
  const loadMemberships = (scope: OperationalScope) =>
    memberships.loadTenantMemberships(scope).pipe(Effect.mapError(intentFailure));
  const loadChanges = (scope: OperationalScope) => store.loadTenantChanges(scope).pipe(Effect.mapError(storeFailure));
  const loadRelease = store.loadPublishedCatalog().pipe(Effect.mapError(storeFailure));
  // Full history distinguishes first appearances from reintroductions and stale intermediate effects.
  const checkedHistory = (state: AccessChangesState, intent: TenantProjectionIntent) =>
    store.loadReleaseHistory().pipe(
      Effect.flatMap((releases) => requireCompleteHandoff(state, intent.tenantId, installedModules(intent), releases)),
      Effect.mapError(storeFailure),
    );
  const undoMembership = (
    bases: readonly AccessConfigureBasis[],
    state: AccessChangesState,
    intent: TenantProjectionIntent,
    snapshot: CatalogSnapshot,
  ) =>
    bases.some((basis) => Predicate.isTagged(basis, 'DelegatedManager'))
      ? store.loadReleaseHistory().pipe(
          Effect.mapError(storeFailure),
          Effect.map((releases) => withGrantorHistory(intent, state.releaseForGrant, releases, snapshot.id)),
        )
      : Effect.succeed(intent);
  // Idempotent, so a retry of a recorded batch repairs a projection the first attempt failed to write.
  const reconcile = (scope: OperationalScope) =>
    projection.reconcileTenant({ scope }).pipe(
      Effect.mapError(projectionFailure),
      Effect.flatMap(({ verified }) =>
        verified
          ? Effect.void
          : Effect.fail(
              accessChangesCommandError(
                'access_changes_command_unavailable',
                'the decision projection could not be verified',
              ),
            ),
      ),
    );

  const replay = Effect.fn('AccessChangesCommands.replay')(function* replayEffect(
    state: AccessChangesState,
    batchId: string,
    resumed: readonly AccessChangeDecision[],
    scope: OperationalScope,
    input: AdoptChangesInput | DeclineChangesInput,
    choices: readonly RoleChoice[] = [],
  ) {
    const receipt = state.receipts?.get(batchId);
    if (receipt === undefined && resumed.every(({ id, itemId }) => id === previousReleaseDecisionId(batchId, itemId))) {
      const recovered = previousReleaseReceipt(state, resumed, scope, input, choices);
      if (Result.isFailure(recovered)) {
        return yield* recovered.failure;
      }
      // Projects the intent that was already committed; the decision itself is never written again.
      yield* reconcile(scope);
      return recovered.success;
    }
    const conflict = replayIssue(resumed, scope, input);
    if (conflict !== undefined) {
      return yield* conflict;
    }
    yield* reconcile(scope);
    if (receipt === undefined) {
      return yield* accessChangesCommandError(
        'access_changes_command_unavailable',
        'the original decision receipt is unavailable',
      );
    }
    return { ...receipt, tenantId: TenantIdSchema.make(scope.tenantId) };
  });

  const read = Effect.fn('AccessChangesCommands.read')(function* readEffect(scope: OperationalScope) {
    const at = yield* DateTime.nowAsDate;
    const [state, release, intent] = yield* Effect.all(
      [loadChanges(scope), loadRelease, loadProjection(scope)] as const,
      { concurrency: 1 },
    );
    const releases = yield* checkedHistory(state, intent);
    const snapshot = Option.getOrUndefined(release);
    const entries = snapshot === undefined ? EMPTY_ENTRIES : entryMapOf(snapshot);
    const assignments = assignmentsOf(intent);
    const followed = snapshot === undefined ? undefined : followedFullAccessCells(snapshot, intent);
    // A release the template cannot compile fails the release step too, so the view claims no follow for it.
    const followedCells = followed !== undefined && Result.isSuccess(followed) ? followed.success : [];
    const pending: AdoptionPreviewItem[] = [];
    for (const item of state.items) {
      if (item.status === 'pending') {
        pending.push({
          itemId: AccessChangeItemIdSchema.make(item.id),
          roleIds: withoutFollowers(item, state.roles).suggestedRoleIds,
        });
      }
    }
    return withOptional(
      {
        decisions: Object.freeze([...state.decisions]),
        items: Object.freeze(
          state.items.map((item) =>
            itemView({
              assignments,
              at,
              entries,
              followedCells,
              item,
              releaseId: snapshot?.id ?? '',
              releases,
              revisions: state.revisions,
              roles: state.roles,
            }),
          ),
        ),
        preview: previewAdoption({ assignments, at, items: pending }),
        roleIdsByRevision: new Map(state.revisions.map(({ id, roleId }) => [id, roleId])),
        roles: Object.freeze(state.roles.map((role) => roleSummary(role, assignments, at))),
        selectionsByDecision: selectionsByDecisionOf(state),
        tenantId: TenantIdSchema.make(scope.tenantId),
      },
      snapshot === undefined ? {} : { release: releaseView(snapshot) },
    );
  });

  const preview = Effect.fn('AccessChangesCommands.preview')(function* previewEffect(
    scope: OperationalScope,
    input: {
      readonly itemIds: readonly string[];
      readonly mode: 'adopt' | 'undo';
      readonly roleChoices?: readonly RoleChoice[];
    },
  ) {
    const at = yield* DateTime.nowAsDate;
    const [state, release, intent, held] = yield* Effect.all(
      [loadChanges(scope), loadRelease, loadProjection(scope), loadMemberships(scope)] as const,
      { concurrency: 1 },
    );
    const snapshot = Option.getOrUndefined(release);
    if (snapshot === undefined) {
      return yield* releaseMissing();
    }
    let selected: AccessChangeItem[] = [];
    for (const itemId of input.itemIds) {
      const item = state.items.find(({ id }) => id === itemId);
      if (item !== undefined) {
        selected.push(item);
      }
    }
    if (selected.length !== input.itemIds.length) {
      return yield* accessChangesError(
        'access_changes_item_unavailable',
        `one of ${input.itemIds.join(', ')} is not part of this tenant's changes`,
      );
    }
    if (input.mode === 'adopt') {
      const chosen = withChosenRoles(selected, input.roleChoices, state.roles);
      if (Result.isFailure(chosen)) {
        return yield* chosen.failure;
      }
      selected = [...chosen.success];
    } else if (input.roleChoices !== undefined && input.roleChoices.length > 0) {
      return yield* accessChangesError('access_changes_target_invalid', 'an undo reaches the roles its adoption wrote');
    }
    const entries = entryMapOf(snapshot);
    const assignments = assignmentsOf(intent);
    const bases = basesFor({ at, held, intent, scope });
    if (bases.length === 0) {
      return yield* authorityAbsent();
    }
    if (input.mode === 'undo') {
      const selections: UndoSelection[] = [];
      for (const item of selected) {
        const resolved = undoSelectionOf(state, item.id);
        if (Result.isFailure(resolved)) {
          return yield* resolved.failure;
        }
        selections.push(resolved.success);
      }
      const previewItems: AdoptionPreviewItem[] = [];
      for (const { adoption, item } of selections) {
        previewItems.push({
          itemId: AccessChangeItemIdSchema.make(item.id),
          roleIds: roleIdsOfAdoption(state, adoption),
        });
      }
      const undoPreview = previewAdoption({ assignments, at, items: previewItems });
      const targeted = [...new Set(selections.flatMap(({ adoption }) => roleIdsOfAdoption(state, adoption)))].toSorted(
        compareText,
      );
      const batchId = previewBatchId(scope.tenantId);
      const revocations = laterRevocationsOf(state.revisions, selections);
      const membership = yield* undoMembership(bases, state, intent, snapshot);
      const planned = firstAcceptedPlan(bases, (basis) =>
        planUndo({
          acceptedSlots: state.acceptedSlots,
          actor: principalHolder(PrincipalIdSchema.make(scope.principalId)),
          assignments,
          authority: basis,
          batchId,
          decidedAt: at,
          decisionIds: new Map(selections.map(({ item }) => [item.id, decisionIdOf(batchId, item.id)])),
          entries: snapshot.entries,
          membership,
          newRevisionIds: new Map(targeted.map((roleId) => [roleId, revisionIdOf(batchId, roleId)])),
          preview: undoPreview,
          revisions: state.revisions,
          revocations,
          roles: state.roles,
          selections,
          tenantId: scope.tenantId,
        }),
      );
      if (Result.isFailure(planned)) {
        return yield* planned.failure;
      }
      const added: CellChange[] = [];
      const removed: CellChange[] = [];
      for (const edit of planned.success.roleEdits) {
        for (const cell of edit.addedCells) {
          added.push({ cell, roleId: edit.roleId });
        }
        for (const cell of edit.removedCells) {
          removed.push({ cell, roleId: edit.roleId });
        }
      }
      return {
        addedCells: orderedChanges(added),
        individualItemIds: [],
        items: [],
        preview: undoPreview,
        removedCells: orderedChanges(removed),
        roleChanges: roleChangesOfEdits(planned.success.roleEdits, state.roles),
        skipped: planned.success.skipped,
        token: decisionToken(undoPreview, state.roles, { mode: 'undo', scope, snapshot }),
      };
    }
    const releases = yield* checkedHistory(state, intent);
    const prepared = prepareDecision({
      assignments,
      at,
      bases,
      choices: input.roleChoices,
      intent,
      items: selected,
      releases,
      scope,
      snapshot,
      state,
    });
    if (Result.isFailure(prepared)) {
      return yield* prepared.failure;
    }
    const { plan, token } = prepared.success;
    yield* requireProjectable(snapshot, plan.roleEdits, intent);
    const followed = followedFullAccessCells(snapshot, intent);
    const followedCells = Result.isSuccess(followed) ? followed.success : [];
    const views = selected.map((item) =>
      itemView({
        assignments,
        at,
        choice: input.roleChoices?.find(({ itemId }) => itemId === item.id),
        entries,
        followedCells,
        item,
        releaseId: snapshot.id,
        releases,
        revisions: state.revisions,
        roles: state.roles,
      }),
    );
    return {
      addedCells: orderedChanges(
        plan.roleEdits.flatMap(({ addedCells, roleId }) => addedCells.map((cell) => ({ cell, roleId }))),
      ),
      individualItemIds: individualIdsOf(views),
      items: views,
      preview: plan.preview,
      removedCells: orderedChanges(
        plan.roleEdits.flatMap(({ removedCells, roleId }) => removedCells.map((cell) => ({ cell, roleId }))),
      ),
      roleChanges: roleChangesOfEdits(plan.roleEdits, state.roles),
      selections: plan.selections,
      skipped: [],
      token,
    };
  });

  const adopt = Effect.fn('AccessChangesCommands.adopt')(function* adoptEffect(
    scope: OperationalScope,
    input: AdoptChangesInput,
  ) {
    const at = yield* DateTime.nowAsDate;
    const batchId = batchIdOf({ command: 'adopt', idempotencyKey: input.idempotencyKey, tenantId: scope.tenantId });
    const [initial, release, intent, held] = yield* Effect.all(
      [loadChanges(scope), loadRelease, loadProjection(scope), loadMemberships(scope)] as const,
      { concurrency: 1 },
    );
    const snapshot = Option.getOrUndefined(release);
    if (snapshot === undefined) {
      return yield* releaseMissing();
    }
    const resumed = recordedBatch(initial, batchId);
    if (resumed !== undefined) {
      return yield* replay(initial, batchId, resumed, scope, input, input.roleChoices);
    }
    if (input.catalogSnapshotId !== snapshot.id) {
      return yield* accessChangesCommandError(
        'access_changes_command_conflict',
        `release ${snapshot.id} is published, not the ${input.catalogSnapshotId} this decision was prepared against`,
      );
    }
    const requested = new Set(input.itemIds);
    const selected = initial.items.filter(({ id }) => requested.has(id));
    if (selected.length !== input.itemIds.length) {
      return yield* accessChangesError(
        'access_changes_item_unavailable',
        'every selected item must be distinct and visible in this tenant',
      );
    }
    const chosen = withChosenRoles(selected, input.roleChoices, initial.roles);
    if (Result.isFailure(chosen)) {
      return yield* chosen.failure;
    }
    const bases = basesFor({ at, held, intent, scope });
    if (bases.length === 0) {
      return yield* authorityAbsent();
    }
    const prepared = prepareDecision({
      assignments: assignmentsOf(intent),
      at,
      bases,
      choices: input.roleChoices,
      intent,
      items: chosen.success,
      releases: yield* checkedHistory(initial, intent),
      scope,
      snapshot,
      state: initial,
      write: input,
    });
    if (Result.isFailure(prepared)) {
      return yield* prepared.failure;
    }
    const { plan } = prepared.success;
    yield* requireProjectable(snapshot, plan.roleEdits, intent);
    yield* store.recordAdoption({ catalogSnapshotId: snapshot.id, plan, scope }).pipe(Effect.mapError(storeFailure));
    yield* reconcile(scope);
    return {
      catalogSnapshotId: snapshot.id,
      decisionIds: decisionIdsOf(plan.decisions),
      selections: plan.selections,
      skipped: [],
      tenantId: TenantIdSchema.make(scope.tenantId),
    };
  });

  const decline = Effect.fn('AccessChangesCommands.decline')(function* declineEffect(
    scope: OperationalScope,
    input: DeclineChangesInput,
  ) {
    const at = yield* DateTime.nowAsDate;
    const batchId = batchIdOf({ command: 'decline', idempotencyKey: input.idempotencyKey, tenantId: scope.tenantId });
    const [state, release, intent, held] = yield* Effect.all(
      [loadChanges(scope), loadRelease, loadProjection(scope), loadMemberships(scope)] as const,
      { concurrency: 1 },
    );
    const snapshot = Option.getOrUndefined(release);
    if (snapshot === undefined) {
      return yield* releaseMissing();
    }
    const resumed = recordedBatch(state, batchId);
    if (resumed !== undefined) {
      return yield* replay(state, batchId, resumed, scope, input);
    }
    if (input.catalogSnapshotId !== snapshot.id) {
      return yield* accessChangesCommandError(
        'access_changes_command_conflict',
        `release ${snapshot.id} is published, not the ${input.catalogSnapshotId} this decision was prepared against`,
      );
    }
    // A tenant that has not received every owed item cannot have reviewed the release it would name.
    yield* checkedHistory(state, intent);
    const bases = basesFor({ at, held, intent, scope });
    if (bases.length === 0) {
      return yield* authorityAbsent();
    }
    const planned = firstAcceptedPlan(bases, (basis) =>
      planDecline({
        actor: principalHolder(PrincipalIdSchema.make(scope.principalId)),
        authority: basis,
        batchId,
        decidedAt: at,
        decisionIds: new Map(input.itemIds.map((itemId) => [itemId, decisionIdOf(batchId, itemId, input)])),
        itemIds: input.itemIds,
        items: state.items,
        tenantId: scope.tenantId,
      }),
    );
    if (Result.isFailure(planned)) {
      return yield* planned.failure;
    }
    yield* store
      .recordDecline({ catalogSnapshotId: snapshot.id, plan: planned.success, scope })
      .pipe(Effect.mapError(storeFailure));
    yield* reconcile(scope);
    return {
      catalogSnapshotId: snapshot.id,
      decisionIds: decisionIdsOf(planned.success.decisions),
      skipped: [],
      tenantId: TenantIdSchema.make(scope.tenantId),
    };
  });

  const readRelease = Effect.fn('AccessChangesCommands.readRelease')(function* readReleaseEffect() {
    return publishedReleaseView(yield* loadRelease);
  });

  const roleNames = Effect.fn('AccessChangesCommands.roleNames')(function* roleNamesEffect(scope: OperationalScope) {
    return roleNamesOf((yield* loadChanges(scope)).roles);
  });

  const undo = Effect.fn('AccessChangesCommands.undo')(function* undoEffect(
    scope: OperationalScope,
    input: UndoChangesInput,
  ) {
    const at = yield* DateTime.nowAsDate;
    const batchId = batchIdOf({ command: 'undo', idempotencyKey: input.idempotencyKey, tenantId: scope.tenantId });
    const [state, release, intent, held] = yield* Effect.all(
      [loadChanges(scope), loadRelease, loadProjection(scope), loadMemberships(scope)] as const,
      { concurrency: 1 },
    );
    const snapshot = Option.getOrUndefined(release);
    if (snapshot === undefined) {
      return yield* releaseMissing();
    }
    const resumed = recordedBatch(state, batchId);
    if (resumed !== undefined) {
      return yield* replay(state, batchId, resumed, scope, input);
    }
    if (input.catalogSnapshotId !== snapshot.id) {
      return yield* accessChangesCommandError(
        'access_changes_command_conflict',
        `release ${snapshot.id} is published, not the ${input.catalogSnapshotId} this decision was prepared against`,
      );
    }
    const selections: UndoSelection[] = [];
    for (const itemId of input.itemIds) {
      const resolved = undoSelectionOf(state, itemId);
      if (Result.isFailure(resolved)) {
        return yield* resolved.failure;
      }
      selections.push(resolved.success);
    }
    const assignments = assignmentsOf(intent);
    const previewItems: AdoptionPreviewItem[] = [];
    for (const { adoption, item } of selections) {
      previewItems.push({
        itemId: AccessChangeItemIdSchema.make(item.id),
        roleIds: roleIdsOfAdoption(state, adoption),
      });
    }
    const undoPreview = previewAdoption({ assignments, at, items: previewItems });
    const undoToken = decisionToken(undoPreview, state.roles, { mode: 'undo', scope, snapshot });
    if (undoToken !== input.previewToken) {
      return yield* accessChangesError(
        'access_changes_preview_stale',
        `the affected holders or roles changed since the preview was shown (${input.previewToken} -> ${undoToken})`,
      );
    }
    const bases = basesFor({ at, held, intent, scope });
    if (bases.length === 0) {
      return yield* authorityAbsent();
    }
    const targeted = [...new Set(selections.flatMap(({ adoption }) => roleIdsOfAdoption(state, adoption)))].toSorted(
      compareText,
    );
    const revocations = laterRevocationsOf(state.revisions, selections);
    const membership = yield* undoMembership(bases, state, intent, snapshot);
    const planned = firstAcceptedPlan(bases, (basis) =>
      planUndo({
        acceptedSlots: state.acceptedSlots,
        actor: principalHolder(PrincipalIdSchema.make(scope.principalId)),
        assignments,
        authority: basis,
        batchId,
        decidedAt: at,
        decisionIds: new Map(selections.map(({ item }) => [item.id, decisionIdOf(batchId, item.id, input)])),
        entries: snapshot.entries,
        membership,
        newRevisionIds: new Map(targeted.map((roleId) => [roleId, revisionIdOf(batchId, roleId)])),
        preview: undoPreview,
        revisions: state.revisions,
        revocations,
        roles: state.roles,
        selections,
        tenantId: scope.tenantId,
      }),
    );
    if (Result.isFailure(planned)) {
      return yield* planned.failure;
    }
    yield* requireProjectable(snapshot, planned.success.roleEdits, intent);
    yield* store
      .recordUndo({ catalogSnapshotId: snapshot.id, plan: planned.success, scope })
      .pipe(Effect.mapError(storeFailure));
    yield* reconcile(scope);
    return {
      catalogSnapshotId: snapshot.id,
      decisionIds: decisionIdsOf(planned.success.decisions),
      skipped: planned.success.skipped,
      tenantId: TenantIdSchema.make(scope.tenantId),
    };
  });

  return Object.freeze({ adopt, decline, preview, read, readRelease, roleNames, undo });
};

export const AccessChangesCommandsLive: Layer.Layer<
  AccessChangesCommands,
  never,
  AccessChangesStore | AccessMembershipStore | AccessProjectionWriter | TenantIntentLoader
> = Layer.effect(
  AccessChangesCommands,
  Effect.gen(function* accessChangesCommandsLayer() {
    const context = yield* Effect.context<AccessChangesCommandContext>();
    return makeAccessChangesCommands(context);
  }),
);

/** The wire contract re-exports what a consumer needs, so no consumer reaches into Core's internals. */
export { AccessPreviewFingerprintSchema } from './preview.ts';
export { CellSchema, HolderSchema } from '../model.ts';
export { AccessChangesError, accessChangesError } from './errors.ts';
export type { AffectedHolder, AdoptionPreview } from './preview.ts';
export type { Cell, CatalogSnapshotEntry } from '../model.ts';
export type { RoleWithRevision } from './role-edits.ts';
export type { UndoSkip, UndoSkipReason } from './undo.ts';
export {
  AccessChangesCommandError,
  accessChangesCommandError,
  ACCESS_CHANGES_COMMAND_ERROR_CODES,
} from './command-errors.ts';
export type { AccessChangesCommandErrorCode, AccessChangesCommandFailure } from './command-errors.ts';
