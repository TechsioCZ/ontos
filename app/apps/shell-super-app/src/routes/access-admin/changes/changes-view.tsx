import {
  FormBuilder,
  FormReact,
  FormRoot,
  MemberCheckboxField,
  SubmitButton,
  useAtomSubscribe,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';

import { browserAtomRuntime } from '../../../runtime/browser-effect-runtime.ts';

import { ChangeCells, ChangeDeclaration, ChangeRoleDiff, ChangeSkips, scopeKeys } from './changes-diff.tsx';
import {
  canConfirmPreview,
  canPreviewDecision,
  emptyChosenRoleIds,
  hasChosenRole,
  hasNoRoleLeft,
  isBatchEligible,
  isOpenOffer,
  modeKey,
  sameBatch,
  selectorKey,
  targetDeclaration,
  followsWithoutDecision,
  targetRoles,
  offersRoleChoice,
  roleChoiceKey,
  roleChoicesFor,
} from './changes-model.ts';
import type {
  ChangeDecision,
  ChangeItemView,
  ChangePreviewView,
  ChangeReceiptView,
  ChangeRoleChoice,
  ChangesNotice,
  SelectedRolesView,
  UnconfirmedDecisionView,
} from './changes-model.ts';

export interface ChangesViewProps {
  readonly busy: boolean;
  readonly hasMore: boolean;
  readonly items: readonly ChangeItemView[];
  readonly notice: ChangesNotice | null;
  readonly onCancel: () => void;
  /** Decides the previewed changes with the effects the person confirmed one by one. */
  readonly onConfirm: (confirmedItemIds: readonly string[]) => void;
  /** Gives up on an unconfirmed decision; whatever Core recorded stays in the history. */
  readonly onDiscard: () => void;
  readonly onLoadMore: () => void;
  /** The exact Role and record scope the administrator wants to preview. */
  readonly onPreview: (
    ids: readonly string[],
    decision: ChangeDecision,
    roleChoices?: readonly ChangeRoleChoice[],
  ) => void;
  readonly onRefresh: () => void;
  /** Sends the unconfirmed decision again, unchanged. */
  readonly onResend: () => void;
  /** The batch selection changed, so any preview of the previous selection is stale. */
  readonly onSelectionChange: () => void;
  readonly preview: ChangePreviewView | undefined;
  readonly receipt: ChangeReceiptView | undefined;
  readonly requiresRefresh: boolean;
  /** A new value starts an empty batch selection. */
  readonly selection: number;
  /** A sent decision whose outcome is unknown. */
  readonly unconfirmed: UnconfirmedDecisionView | undefined;
  /** No authorized read backs the facts, so none are shown. */
  readonly withheld: boolean;
  readonly writesAvailable: boolean;
}

/**
 * The routine changes picked for one batch preview, and the suggested roles an item is adopted into
 * (D7: every suggested role starts checked, and a person unchecks the ones that must not get it).
 * Its submit previews adopting all the picked changes.
 */
const changeSelectionForm = FormReact.make(
  FormBuilder.empty
    .addField('selectedIds', Schema.Array(Schema.String))
    .addField('chosenRoleKeys', Schema.Array(Schema.String)),
  {
    fields: { chosenRoleKeys: MemberCheckboxField, selectedIds: MemberCheckboxField },
    onSubmit: (_submit, { decoded }) => Effect.succeed(decoded.selectedIds),
    runtime: browserAtomRuntime,
  },
);

/** The named effects of one preview the person confirmed; its submit decides the preview. */
const changeConfirmationForm = FormReact.make(
  FormBuilder.empty.addField('confirmedItemIds', Schema.Array(Schema.String)),
  {
    fields: { confirmedItemIds: MemberCheckboxField },
    onSubmit: (_submit, { decoded }) => Effect.succeed(decoded.confirmedItemIds),
    runtime: browserAtomRuntime,
  },
);

const selectedIdsValue = changeSelectionForm.getFieldAtoms(changeSelectionForm.fields.selectedIds).value;
const chosenRoleKeysValue = changeSelectionForm.getFieldAtoms(changeSelectionForm.fields.chosenRoleKeys).value;
const confirmedItemIdsValue = changeConfirmationForm.getFieldAtoms(
  changeConfirmationForm.fields.confirmedItemIds,
).value;
const noIds: readonly string[] = [];

const showsWideningWarning = (item: ChangeItemView): boolean => item.widening === true && !isBatchEligible(item);

const roleList = (item: ChangeItemView, roleIds: readonly string[]): string =>
  roleIds.map((roleId) => item.roleNames[roleId] ?? roleId).join(', ');

const ChangeStatus = ({ item }: { readonly item: ChangeItemView }) => {
  const { t } = useModernI18n();
  return (
    <Badge appearance="outline" severity="neutral">
      {followsWithoutDecision(item) && (item.automaticPendingRoleIds ?? []).length === 0
        ? t('shell.accessAdmin.changes.appliedByRelease')
        : t(`shell.accessAdmin.changes.status.${item.status}`)}
    </Badge>
  );
};

/** What the access release step does for the unchanged Full access roles by itself, as Core states it; pending items only. */
const AutomaticRoles = ({ item }: { readonly item: ChangeItemView }) => {
  const { t } = useModernI18n();
  if (item.status !== 'pending') {
    return null;
  }
  const automatic = item.automaticRoleIds ?? [];
  const pending = item.automaticPendingRoleIds ?? [];
  return (
    <>
      {automatic.length > 0 && (
        <StatusText status="default">
          {t('shell.accessAdmin.changes.automaticRoles', { roles: roleList(item, automatic) })}
        </StatusText>
      )}
      {pending.length > 0 && (
        <StatusText status="default">
          {t('shell.accessAdmin.changes.automaticRolesPending', { roles: roleList(item, pending) })}
        </StatusText>
      )}
    </>
  );
};

const SelectedRoles = ({
  item,
  selection,
}: {
  readonly item: ChangeItemView;
  readonly selection: SelectedRolesView;
}) => {
  const { t } = useModernI18n();
  return (
    <>
      <p>{t('shell.accessAdmin.changes.selectedRoles', { roles: roleList(item, selection.roleIds) })}</p>
      {selection.acknowledgedRoleIds.length > 0 && (
        <p>
          {t('shell.accessAdmin.changes.acknowledgedRoles', {
            roles: roleList(item, selection.acknowledgedRoleIds),
          })}
        </p>
      )}
    </>
  );
};

const ChangeDetails = ({ item }: { readonly item: ChangeItemView }) => {
  const { t } = useModernI18n();
  const unavailable = t('shell.accessAdmin.common.notAvailable');
  const none = t('shell.accessAdmin.common.none');
  return (
    <>
      {item.supersededByCatalogSnapshotId !== undefined && isOpenOffer(item) && (
        <StatusText status="warning">
          {t(
            item.status === 'declined'
              ? 'shell.accessAdmin.changes.supersededDeclined'
              : 'shell.accessAdmin.changes.superseded',
            { release: item.supersededByCatalogSnapshotId },
          )}
        </StatusText>
      )}
      <ChangeDeclaration declaration={item.declaration} />
      {item.history?.map((record) => (
        <div className="grid gap-100" key={record.id}>
          <h4>{t(`shell.accessAdmin.changes.history.${record.decision}`)}</h4>
          {record.selection !== undefined && <SelectedRoles item={item} selection={record.selection} />}
          {record.roles.map(({ revisionId, roleId }) => (
            <p key={revisionId}>
              {t('shell.accessAdmin.changes.historyRoleRevision', {
                revision: revisionId,
                role: item.roleNames[roleId] ?? roleId,
              })}
            </p>
          ))}
        </div>
      ))}
      {!followsWithoutDecision(item) &&
        item.status === 'pending' &&
        item.supersededByCatalogSnapshotId === undefined &&
        item.addedCells.length === 0 &&
        item.removedCells.length === 0 &&
        targetDeclaration(item) === undefined && (
          <StatusText status="default">
            {t(
              item.suggestedRoles.length === 0
                ? 'shell.accessAdmin.changes.noSuggestedRole'
                : 'shell.accessAdmin.changes.acknowledgeOnly',
            )}
          </StatusText>
        )}
      <dl className="grid gap-150 text-sm">
        <dt>{t('shell.accessAdmin.changes.provenance')}</dt>
        <dd>
          {item.provenance === null
            ? unavailable
            : t('shell.accessAdmin.changes.offeredBy', { release: item.provenance })}
        </dd>
        <dt>{t('shell.accessAdmin.changes.lineage')}</dt>
        <dd>{item.lineage.join(', ') || none}</dd>
        <dt>{t('shell.accessAdmin.changes.suggestedRoles')}</dt>
        <dd>{item.suggestedRoles.join(', ') || none}</dd>
        {(item.status === 'pending' || item.status === 'declined') && (
          <>
            <dt>{t('shell.accessAdmin.changes.affectedHolders')}</dt>
            <dd>{item.affectedHolders.join(', ') || unavailable}</dd>
            <dt>{t('shell.accessAdmin.changes.addedCells')}</dt>
            <dd>
              {item.addedCells.length === 0
                ? none
                : item.addedCells.map(({ cell, roleId }) => (
                    <div key={`${roleId}:${cell.capabilityKey}:${cell.mode}:${cell.selector._tag}`}>
                      <h4>{item.roleNames[roleId] ?? roleId}</h4>
                      <ChangeCells cells={[cell]} />
                    </div>
                  ))}
            </dd>
            <dt>{t('shell.accessAdmin.changes.removedCells')}</dt>
            <dd>
              {item.removedCells.length === 0
                ? none
                : item.removedCells.map(({ cell, roleId }) => (
                    <div key={`${roleId}:${cell.capabilityKey}:${cell.mode}:${cell.selector._tag}`}>
                      <h4>{item.roleNames[roleId] ?? roleId}</h4>
                      <ChangeCells cells={[cell]} />
                    </div>
                  ))}
            </dd>
          </>
        )}
      </dl>
    </>
  );
};

/** What a previewed decision does: shown before it is confirmed and while it stays unconfirmed. */
const PreviewFacts = ({ preview }: { readonly preview: ChangePreviewView }) => {
  const { t } = useModernI18n();
  return (
    <>
      <p>
        {preview.affectedHumanCount === null
          ? t('shell.accessAdmin.common.notAvailable')
          : t('shell.accessAdmin.changes.affectedPeopleCount', { count: preview.affectedHumanCount })}
      </p>
      {preview.items.map((item) => {
        const selection = preview.selections?.find(({ itemId }) => itemId === item.id);
        return (
          <div className="grid gap-150" key={item.id}>
            <h4>{item.capabilityKey}</h4>
            <ChangeDetails item={item} />
            {selection !== undefined && <SelectedRoles item={item} selection={selection} />}
            {preview.decision === 'adopt' && showsWideningWarning(item) && (
              <StatusText status="warning">{t('shell.accessAdmin.changes.wideningWarning')}</StatusText>
            )}
          </div>
        );
      })}
      <ChangeRoleDiff changes={preview.roleChanges} />
      {preview.decision === 'decline' && (
        <StatusText status="warning">{t('shell.accessAdmin.changes.tenantDecline')}</StatusText>
      )}
      {preview.decision === 'adopt' && (
        <StatusText status="default">{t('shell.accessAdmin.changes.tenantDecision')}</StatusText>
      )}
      {preview.decision === 'undo' && (
        <>
          <p>{t('shell.accessAdmin.changes.undoHelp')}</p>
          <p>{t('shell.accessAdmin.changes.noRevocationRestore')}</p>
          <ChangeSkips skipped={preview.undoSkips} />
        </>
      )}
    </>
  );
};

/**
 * What a request kept across a reload asks for. Its preview is gone, so this is read from the request
 * itself: the named effects and every role, mode and record scope it sends.
 */
const KeptRequestFacts = ({
  items,
  request,
}: {
  readonly items: readonly ChangeItemView[];
  readonly request: UnconfirmedDecisionView['request'];
}) => {
  const { t } = useModernI18n();
  return (
    <>
      <p>
        {t(`shell.accessAdmin.changes.keptRequest.${request.decision}`, {
          items: request.items.map((item) => item.capabilityKey).join(', '),
        })}
      </p>
      {request.items.map(({ capabilityKey, id }) => {
        const item = items.find((listed) => listed.id === id);
        const choice = request.roleChoices.find(({ itemId }) => itemId === id);
        const selection = request.selections?.find(({ itemId }) => itemId === id);
        const roleIds = choice?.roleIds ?? selection?.roleIds ?? [];
        return (
          <div className="grid gap-100" key={id}>
            <h4>{capabilityKey}</h4>
            {request.effects.flatMap(({ description, itemId }) =>
              itemId === id ? [<p key={description}>{description}</p>] : [],
            )}
            {item !== undefined && selection !== undefined ? (
              <SelectedRoles item={item} selection={selection} />
            ) : (
              roleIds.length > 0 && (
                <p>
                  {t('shell.accessAdmin.changes.selectedRoles', {
                    roles: roleIds.map((roleId) => item?.roleNames[roleId] ?? roleId).join(', '),
                  })}
                </p>
              )
            )}
            {choice !== undefined && (
              <>
                {choice.modes !== undefined && (
                  <p>
                    {`${t('shell.accessAdmin.changes.declaration.modes')}: ${choice.modes
                      .map((mode) => t(`shell.accessAdmin.mode.${mode}`))
                      .join(', ')}`}
                  </p>
                )}
                {choice.selector !== undefined && (
                  <p>{`${t('shell.accessAdmin.changes.declaration.selectors')}: ${t(scopeKeys[choice.selector])}`}</p>
                )}
              </>
            )}
          </div>
        );
      })}
    </>
  );
};

/**
 * A sent decision with no known outcome. Sending it again is the identical request, so Core answers
 * with the recorded receipt and finishes its projection, or records it for the first time.
 */
const UnconfirmedDecision = ({
  busy,
  decision: { facts, kept, request },
  items,
  onDiscard,
  onResend,
  withheld,
  writesAvailable,
}: {
  readonly busy: boolean;
  readonly decision: UnconfirmedDecisionView;
  readonly items: readonly ChangeItemView[];
  readonly onDiscard: () => void;
  readonly onResend: () => void;
  /** No authorized read backs the tenant's facts, so they are not shown. */
  readonly withheld: boolean;
  readonly writesAvailable: boolean;
}) => {
  const { t } = useModernI18n();
  return (
    <section aria-labelledby="access-changes-unconfirmed" className="grid gap-150">
      <h3 className="text-xl" id="access-changes-unconfirmed">
        {t('shell.accessAdmin.changes.unconfirmedTitle')}
      </h3>
      <StatusText status="warning">{t('shell.accessAdmin.changes.unconfirmed')}</StatusText>
      <p>{t('shell.accessAdmin.changes.resendHelp')}</p>
      {!kept && <StatusText status="warning">{t('shell.accessAdmin.changes.unconfirmedNotKept')}</StatusText>}
      {!withheld && facts !== undefined && <PreviewFacts preview={facts} />}
      {!withheld && facts === undefined && <KeptRequestFacts items={items} request={request} />}
      {withheld && <StatusText status="warning">{t('shell.accessAdmin.changes.resendAfterRefresh')}</StatusText>}
      <div className="flex flex-wrap gap-150">
        <Button disabled={busy || withheld || !writesAvailable} onClick={onResend} type="button">
          {t('shell.accessAdmin.changes.resendDecision')}
        </Button>
        <Button disabled={busy} onClick={onDiscard} severity="secondary" type="button">
          {t('shell.accessAdmin.changes.discardDecision')}
        </Button>
      </div>
    </section>
  );
};

/** What Core recorded, including what a read-back of an older decision cannot prove. */
const ChangeReceipt = ({ receipt }: { readonly receipt: ChangeReceiptView }) => {
  const { t } = useModernI18n();
  const unproven = receipt.recovery?.unproven ?? [];
  return (
    <section aria-labelledby="access-changes-receipt" className="grid gap-150">
      <h3 className="text-xl" id="access-changes-receipt">
        {t('shell.accessAdmin.changes.receipt.title')}
      </h3>
      {receipt.recovery !== undefined && (
        <>
          <StatusText status="warning">{t('shell.accessAdmin.changes.receipt.recovered')}</StatusText>
          <ul className="grid gap-100">
            {unproven.map((fact) => (
              <li key={fact}>{t(`shell.accessAdmin.changes.receipt.unproven.${fact}`)}</li>
            ))}
          </ul>
        </>
      )}
      {!unproven.includes('catalog_release') && (
        <p>{t('shell.accessAdmin.changes.receipt.release', { release: receipt.catalogSnapshotId })}</p>
      )}
      {receipt.decisionIds.length > 0 && (
        <>
          <p>{t('shell.accessAdmin.changes.receipt.decisions')}</p>
          <ul className="grid gap-100">
            {receipt.decisionIds.map((id) => (
              <li key={id}>{id}</li>
            ))}
          </ul>
        </>
      )}
      {receipt.skipped.length > 0 && (
        <>
          <p>{t('shell.accessAdmin.changes.undoHelp')}</p>
          <p>{t('shell.accessAdmin.changes.noRevocationRestore')}</p>
          <ChangeSkips skipped={receipt.skipped} />
        </>
      )}
    </section>
  );
};

const ChangePreview = ({
  busy,
  disabled,
  onCancel,
  onConfirm,
  preview,
  writesAvailable,
}: {
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: (confirmedItemIds: readonly string[]) => void;
  readonly preview: ChangePreviewView;
  readonly writesAvailable: boolean;
}) => {
  const { t } = useModernI18n();
  const confirmedItemIds = Option.getOrElse(useAtomValue(confirmedItemIdsValue), () => noIds);
  useAtomSubscribe(changeConfirmationForm.submit, (result) => {
    if (AsyncResult.isSuccess(result) && !result.waiting) {
      onConfirm(result.value);
    }
  });
  return (
    <FormRoot
      aria-labelledby="access-changes-preview"
      className="grid gap-150"
      defaultValues={{ confirmedItemIds: [] }}
      form={changeConfirmationForm}
      key={preview.token}
      translateMessage={t}
    >
      <h3 className="text-xl" id="access-changes-preview">
        {t('shell.accessAdmin.common.preview')}
      </h3>
      <PreviewFacts preview={preview} />
      {preview.effects.map((effect) => (
        <changeConfirmationForm.confirmedItemIds
          disabled={disabled}
          id={`confirm-change-${effect.itemId}`}
          key={effect.itemId}
          label={t('shell.accessAdmin.changes.confirmItem', { effect: effect.description })}
          member={effect.itemId}
        />
      ))}
      <div className="flex flex-wrap gap-150">
        <SubmitButton disabled={disabled || !writesAvailable || !canConfirmPreview(preview, confirmedItemIds)}>
          {t(`shell.accessAdmin.changes.${preview.decision}`)}
        </SubmitButton>
        <Button disabled={busy} onClick={onCancel} severity="secondary" type="button">
          {t('shell.accessAdmin.common.cancel')}
        </Button>
      </div>
    </FormRoot>
  );
};

const ChangesNoticeBanner = ({
  notice,
  unconfirmed,
}: {
  readonly notice: ChangesNotice | null;
  /** The unconfirmed decision states its own uncertainty, so it is not repeated here. */
  readonly unconfirmed: boolean;
}) => {
  const { t } = useModernI18n();
  if (notice === null) {
    return null;
  }
  const saved = notice === 'saved' || notice === 'savedNotReloaded';
  return (
    <>
      <StatusText aria-live="polite" status={saved ? 'success' : 'error'}>
        {t(`shell.accessAdmin.common.${saved ? 'saved' : notice}`)}
      </StatusText>
      {notice === 'savedNotReloaded' && (
        <StatusText status="warning">{t('shell.accessAdmin.changes.listNotReloaded')}</StatusText>
      )}
      {notice === 'unavailable' && !unconfirmed && (
        <StatusText status="warning">{t('shell.accessAdmin.changes.unconfirmed')}</StatusText>
      )}
      {notice === 'stalePreview' && (
        <StatusText status="warning">{t('shell.accessAdmin.changes.staleFingerprint')}</StatusText>
      )}
    </>
  );
};

/** Why the chosen Roles cannot be previewed yet, naming the ones the change would leave empty. */
const RoleChoiceProblem = ({
  chosenRoleKeys,
  item,
}: {
  readonly chosenRoleKeys: readonly string[];
  readonly item: ChangeItemView;
}) => {
  const { t } = useModernI18n();
  const emptyRoleIds = emptyChosenRoleIds(item, chosenRoleKeys);
  if (emptyRoleIds.length > 0) {
    return (
      <StatusText status="error">
        {t('shell.accessAdmin.changes.emptyRoleChoose', { roles: roleList(item, emptyRoleIds) })}
      </StatusText>
    );
  }
  return hasChosenRole(item, chosenRoleKeys) ? null : (
    <StatusText status="error">{t('shell.accessAdmin.changes.chooseOneRole')}</StatusText>
  );
};

/** The Roles to adopt into; one that adopting never writes into is shown, disabled, with the reason. */
const RoleCheckboxes = ({ disabled, item }: { readonly disabled: boolean; readonly item: ChangeItemView }) => {
  const { t } = useModernI18n();
  const unchangeable = new Set(item.unchangeableRoleIds);
  return (
    <>
      {targetRoles(item).map((roleId) => (
        <changeSelectionForm.chosenRoleKeys
          disabled={disabled || unchangeable.has(roleId)}
          helpText={
            item.roleCompanies?.[roleId] === undefined
              ? t('shell.accessAdmin.role.createScopeTenant')
              : t('shell.accessAdmin.role.companyScope', { id: item.roleCompanies[roleId] })
          }
          id={`change-role-${item.id}-${roleId}`}
          key={roleId}
          label={item.roleNames[roleId] ?? roleId}
          member={roleChoiceKey(item.id, roleId)}
        />
      ))}
      {unchangeable.size > 0 && (
        <StatusText status="warning">
          {t('shell.accessAdmin.changes.unchangeableRoles', { roles: roleList(item, [...unchangeable]) })}
        </StatusText>
      )}
      {hasNoRoleLeft(item) && <StatusText status="warning">{t('shell.accessAdmin.changes.noRoleLeft')}</StatusText>}
    </>
  );
};

/** The previews an open offer can be asked for; a superseded offer can only be declined. */
const OfferActions = ({
  chosenRoleKeys,
  disabled,
  item,
  onPreview,
}: {
  readonly chosenRoleKeys: readonly string[];
  readonly disabled: boolean;
  readonly item: ChangeItemView;
  readonly onPreview: ChangesViewProps['onPreview'];
}) => {
  const { t } = useModernI18n();
  return (
    <div className="flex flex-wrap gap-150">
      <Button
        disabled={disabled || item.supersededByCatalogSnapshotId !== undefined || !hasChosenRole(item, chosenRoleKeys)}
        onClick={() => onPreview([item.id], 'adopt', roleChoicesFor([item], chosenRoleKeys))}
        type="button"
      >
        {t(
          item.status === 'declined'
            ? 'shell.accessAdmin.changes.reconsider'
            : 'shell.accessAdmin.changes.previewAdopt',
        )}
      </Button>
      {item.status === 'pending' && (
        <Button disabled={disabled} onClick={() => onPreview([item.id], 'decline')} severity="secondary" type="button">
          {t('shell.accessAdmin.changes.previewDecline')}
        </Button>
      )}
    </div>
  );
};

export const ChangesView = (props: ChangesViewProps) => {
  const { t } = useModernI18n();
  const selection = Option.getOrElse(useAtomValue(selectedIdsValue), () => noIds);
  const chosenRoleKeys = Option.getOrElse(useAtomValue(chosenRoleKeysValue), () => noIds);
  const selectedIds = new Set(selection);
  const chosen = new Set(chosenRoleKeys);
  const selected = props.items.filter((item) => selectedIds.has(item.id));
  const disabled = props.busy || props.requiresRefresh || props.unconfirmed !== undefined;
  const defaultRoleKeys = props.items.flatMap((item) => {
    if (item.status !== 'pending' && item.status !== 'declined') {
      return [];
    }
    const entry = targetDeclaration(item);
    const unchangeable = new Set(item.unchangeableRoleIds);
    const defaults = item.suggestedRoleIds.flatMap((id) => (unchangeable.has(id) ? [] : [roleChoiceKey(item.id, id)]));
    if (item.kind === 'new' && entry !== undefined) {
      if (entry.modes.length === 1) {
        defaults.push(modeKey(item.id, entry.modes[0]));
      }
      if (entry.selectors.length === 1 && entry.selectors[0] !== undefined) {
        defaults.push(selectorKey(item.id, entry.selectors[0]));
      }
    }
    return defaults;
  });
  // The field also notifies when a submit records its state; only a different selection is a change.
  useAtomSubscribe(
    selectedIdsValue,
    (next) => {
      const ids = Option.getOrElse(next, () => noIds);
      if (ids.length !== selection.length || ids.some((id, index) => id !== selection[index])) {
        props.onSelectionChange();
      }
    },
    { immediate: false },
  );
  // A different set of chosen roles is a different decision: the preview of the earlier one is stale.
  useAtomSubscribe(
    chosenRoleKeysValue,
    (next) => {
      const keys = Option.getOrElse(next, () => noIds);
      if (keys.length !== chosenRoleKeys.length || keys.some((key, index) => key !== chosenRoleKeys[index])) {
        props.onSelectionChange();
      }
    },
    { immediate: false },
  );
  useAtomSubscribe(changeSelectionForm.submit, (result) => {
    if (AsyncResult.isSuccess(result) && !result.waiting) {
      props.onPreview(result.value, 'adopt', roleChoicesFor(selected, chosenRoleKeys));
    }
  });
  return (
    <section aria-busy={props.busy} aria-label={t('shell.accessAdmin.changes.title')} className="grid gap-300">
      <p>{t('shell.accessAdmin.changes.description')}</p>
      <p>{t('shell.accessAdmin.changes.routineBatch')}</p>
      <p>{t('shell.accessAdmin.changes.individualOnly')}</p>
      {!props.writesAvailable && !props.withheld && (
        <StatusText status="warning">{t('shell.accessAdmin.changes.writesUnavailable')}</StatusText>
      )}
      <ChangesNoticeBanner notice={props.notice} unconfirmed={props.unconfirmed !== undefined} />
      <FormRoot
        className="grid gap-300"
        defaultValues={{ chosenRoleKeys: defaultRoleKeys, selectedIds: [] }}
        form={changeSelectionForm}
        key={props.selection}
        translateMessage={t}
      >
        <div className="flex flex-wrap gap-150">
          <Button disabled={props.busy} onClick={props.onRefresh} severity="secondary" type="button">
            {t('shell.accessAdmin.common.refresh')}
          </Button>
          <SubmitButton
            disabled={
              disabled ||
              !canPreviewDecision(selected, 'adopt') ||
              !selected.every((item) => hasChosenRole(item, chosenRoleKeys))
            }
          >
            {t('shell.accessAdmin.changes.previewBatch')}
          </SubmitButton>
        </div>
        {props.items.length === 0 && !props.withheld && (props.notice === null || props.notice === 'saved') && (
          <StatusText status="default">{t('shell.accessAdmin.changes.empty')}</StatusText>
        )}
        {props.items.length > 0 && (
          <ul aria-label={t('shell.accessAdmin.accessible.changeList')} className="grid gap-300">
            {props.items.map((item) => {
              const entry = targetDeclaration(item);
              const canAdopt = canPreviewDecision([item], 'adopt');
              return (
                <li className="grid gap-150" key={item.id}>
                  <h3 className="text-xl">{item.capabilityKey}</h3>
                  <div className="flex flex-wrap gap-150">
                    <Badge appearance="outline" severity="neutral">
                      {t(`shell.accessAdmin.changes.kind.${item.kind}`)}
                    </Badge>
                    <ChangeStatus item={item} />
                    <Badge severity={item.risk === 'routine' ? 'info' : 'warning'}>
                      {t(`shell.accessAdmin.risk.${item.risk}`)}
                    </Badge>
                  </div>
                  <ChangeDetails item={item} />
                  <AutomaticRoles item={item} />
                  {canAdopt && showsWideningWarning(item) && (
                    <StatusText status="warning">{t('shell.accessAdmin.changes.wideningWarning')}</StatusText>
                  )}
                  {isBatchEligible(item) && !followsWithoutDecision(item) && (
                    <changeSelectionForm.selectedIds
                      disabled={disabled || !sameBatch(item, selected[0])}
                      id={`change-select-${item.id}`}
                      label={t('shell.accessAdmin.changes.selectItem', { item: item.capabilityKey })}
                      member={item.id}
                    />
                  )}
                  {canAdopt && offersRoleChoice(item) && !followsWithoutDecision(item) && (
                    <fieldset className="grid gap-100">
                      <legend>{t('shell.accessAdmin.changes.chooseRoles')}</legend>
                      {item.suggestedRoleIds.length === 0 && (
                        <StatusText status="default">{t('shell.accessAdmin.changes.noSuggestedRole')}</StatusText>
                      )}
                      <RoleCheckboxes disabled={disabled} item={item} />
                      {entry !== undefined && !hasNoRoleLeft(item) && (
                        <>
                          <p>
                            {t(
                              item.kind === 'declaration_changed'
                                ? 'shell.accessAdmin.changes.preserveScope'
                                : 'shell.accessAdmin.changes.chooseScope',
                            )}
                          </p>
                          <fieldset className="grid gap-100">
                            <legend>{t('shell.accessAdmin.changes.declaration.modes')}</legend>
                            {entry.modes.map((mode) => (
                              <changeSelectionForm.chosenRoleKeys
                                disabled={disabled}
                                id={`change-mode-${item.id}-${mode}`}
                                key={mode}
                                label={t(`shell.accessAdmin.mode.${mode}`)}
                                member={modeKey(item.id, mode)}
                              />
                            ))}
                          </fieldset>
                          {entry.selectors.length > 0 && (
                            <fieldset className="grid gap-100">
                              <legend>{t('shell.accessAdmin.changes.declaration.selectors')}</legend>
                              {entry.selectors.map((scope) => (
                                <changeSelectionForm.chosenRoleKeys
                                  disabled={
                                    disabled ||
                                    entry.selectors.some(
                                      (other) => other !== scope && chosen.has(selectorKey(item.id, other)),
                                    )
                                  }
                                  id={`change-selector-${item.id}-${scope}`}
                                  key={scope}
                                  label={t(scopeKeys[scope])}
                                  member={selectorKey(item.id, scope)}
                                />
                              ))}
                            </fieldset>
                          )}
                        </>
                      )}
                      {!hasNoRoleLeft(item) && <RoleChoiceProblem chosenRoleKeys={chosenRoleKeys} item={item} />}
                    </fieldset>
                  )}
                  {isOpenOffer(item) && !followsWithoutDecision(item) && (
                    <OfferActions
                      chosenRoleKeys={chosenRoleKeys}
                      disabled={disabled}
                      item={item}
                      onPreview={props.onPreview}
                    />
                  )}
                  {item.status === 'adopted' && (
                    <Button disabled={disabled} onClick={() => props.onPreview([item.id], 'undo')} type="button">
                      {t('shell.accessAdmin.changes.previewUndo')}
                    </Button>
                  )}
                  {item.status === 'undone' && (
                    <StatusText status="default">{t('shell.accessAdmin.changes.undoneTerminal')}</StatusText>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {props.hasMore && (
          <Button disabled={props.busy} onClick={props.onLoadMore} severity="secondary" type="button">
            {t('shell.accessAdmin.changes.loadMore')}
          </Button>
        )}
      </FormRoot>
      {props.receipt !== undefined && <ChangeReceipt receipt={props.receipt} />}
      {props.unconfirmed !== undefined && (
        <UnconfirmedDecision
          busy={props.busy}
          decision={props.unconfirmed}
          items={props.items}
          onDiscard={props.onDiscard}
          onResend={props.onResend}
          withheld={props.withheld}
          writesAvailable={props.writesAvailable}
        />
      )}
      {props.preview !== undefined && (
        <ChangePreview
          busy={props.busy}
          disabled={disabled}
          onCancel={props.onCancel}
          onConfirm={props.onConfirm}
          preview={props.preview}
          writesAvailable={props.writesAvailable}
        />
      )}
    </section>
  );
};
