// Asset card (S02) in a resizable SidePanel: card, value/event timeline, revisions and depreciation (S03).
// Every action switches the panel body to its form; the footer carries Zpět and ends with the shared save bar: the
// card edit's own, or the action form's Uložit rendered into the footer slot. Owned by ops-assets.
import {
  DetailList,
  SaveBar,
  SidePanel,
  UnsavedChangesBoundary,
  UnsavedChangesDialog,
  formatMoney,
  saveLabelsFor,
  surfaceTileClassName,
  useUnsavedChangesScope,
} from '@app/admin-ui';
import type { PrincipalRef } from '@app/core-runtime/permissions/principal-ref';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Link } from '@techsio/ui-kit/atoms/link';
import { Tabs } from '@techsio/ui-kit/molecules/tabs';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import { Table } from '@techsio/ui-kit/organisms/table';
import type { Effect } from 'effect';
import { Match } from 'effect';
import type { CommandOutcome } from '../../../../ui/use-agenda.ts';
import type { TOptions } from 'i18next';
import { useState } from 'react';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import type { OpsCommand } from '../../../../../shared/agendas.ts';
import type {
  Asset,
  AssetEvent,
  AssetsState,
  DepreciationPlan,
  DepreciationType,
  ServiceRecord,
} from '../../../../../shared/domain/assets.ts';
import { assetStatusOf, currentServiceRecords, isActiveAsset } from '../../../../../shared/domain/assets.ts';
import type { AssetCardDraft } from './asset-card-draft.ts';
import { useAssetCardDraft } from './asset-card-save.ts';
import { useEditGuard } from '../../../../ui/edit-guard.tsx';
import {
  ArchiveForm,
  AssetCardForm,
  DisposeForm,
  EntryForm,
  EventForm,
  PlanForm,
  ServiceForm,
  ValueChangeForm,
} from './asset-forms.tsx';
import {
  dueBadgeVariant,
  dueState,
  instantLabel,
  isoDateLabel,
  money,
  nextDueOf,
  planOf,
  principalLabel,
  propertyHref,
  remainingOf,
  todayIsoDate,
} from './assets-model.ts';
import { CommentThread } from '../../../../ui/comment-thread.tsx';
import { ChangeHistory } from '../../../../ui/change-history.tsx';
import { LinkedDocuments } from '../../../../ui/linked-documents.tsx';
import { AssetDepreciation, ConnectionBadge } from './depreciation.tsx';
import { usePropertyTree } from './property-tree.ts';
import type { AssetSubmit } from './form-kit.tsx';
import { FooterSlotProvider, useFooterSlot } from '../../../../ui/footer-slot.tsx';

export type DetailMode =
  | { readonly kind: 'view' }
  | { readonly kind: 'archive' }
  | { readonly kind: 'edit' }
  | { readonly kind: 'value' }
  | { readonly kind: 'event' }
  | { readonly kind: 'dispose' }
  | { readonly kind: 'service' }
  | { readonly kind: 'plan'; readonly type: DepreciationType }
  | { readonly kind: 'entry'; readonly planId: string };

const ARCHIVE_LABEL = 'actions.archive';
const kindVariants = { building: 'info', equipment: 'neutral', technology: 'secondary' } as const;
const permitVariants = {
  expired: 'danger',
  granted: 'success',
  in_progress: 'info',
  rejected: 'danger',
  requested: 'info',
} as const;
const serviceVariants = { defects: 'warning', failed: 'danger', ok: 'success' } as const;

const useK = () => {
  const { t } = useModernI18n();
  return (key: string, options: TOptions = {}) => t(`facility-operations.assets.${key}`, options);
};

export const KindBadge = ({ asset }: { readonly asset: Asset }) => {
  const k = useK();
  const kind = asset.kind ?? 'equipment';
  return (
    <Badge severity={kindVariants[kind]} size="sm">
      {k(`kind.${kind}`)}
    </Badge>
  );
};

export const StatusBadge = ({ asset }: { readonly asset: Asset }) => {
  const k = useK();
  return assetStatusOf(asset) === 'active' ? (
    <Badge severity="success" size="sm">
      {k('status.active')}
    </Badge>
  ) : (
    <Badge appearance="outline" severity="neutral" size="sm">
      {k(`disposal.${asset.disposal?.kind ?? 'retirement'}`)}
    </Badge>
  );
};

const eventTone = (event: AssetEvent) => {
  if (event.kind === 'value_change') {
    return 'bg-info';
  }
  if (event.kind === 'sale' || event.kind === 'retirement' || event.kind === 'liquidation') {
    return 'bg-danger';
  }
  if (event.kind === 'acquisition' || event.kind === 'placed_in_service') {
    return 'bg-success';
  }
  return 'bg-border-primary';
};

const Timeline = ({ actor, asset }: { readonly actor: PrincipalRef | undefined; readonly asset: Asset }) => {
  const k = useK();
  const events = (asset.events ?? []).toSorted((left, right) =>
    right.date === left.date ? right.id.localeCompare(left.id) : right.date.localeCompare(left.date),
  );
  if (events.length === 0) {
    return <p className="text-fg-secondary text-sm">{k('history.empty')}</p>;
  }
  return (
    <ol className="relative flex flex-col gap-250 border-border-primary border-l pl-250">
      {events.map((event) => (
        <li className="relative" key={event.id}>
          <span
            className={`absolute top-[0.35rem] -left-[1.4rem] h-[0.7rem] w-[0.7rem] rounded-full ${eventTone(event)}`}
          />
          <div className="flex flex-wrap items-baseline gap-100">
            <span className="font-medium text-sm">{k(`event.${event.kind}`)}</span>
            <span className="text-fg-secondary text-xs">{isoDateLabel(event.date)}</span>
          </div>
          {(event.previousValueMinor !== undefined || event.newValueMinor !== undefined) && (
            <p className="mt-50 text-sm tabular-nums">
              {event.previousValueMinor !== undefined && (
                <span className="text-fg-secondary line-through">{formatMoney(event.previousValueMinor)}</span>
              )}
              {event.previousValueMinor !== undefined && event.newValueMinor !== undefined && ' → '}
              {event.newValueMinor !== undefined && (
                <span className="font-semibold">{formatMoney(event.newValueMinor)}</span>
              )}
            </p>
          )}
          {event.note !== '' && <p className="mt-50 text-sm">{event.note}</p>}
          <p className="mt-50 text-fg-secondary text-xs">
            {event.documentRef === undefined ? '' : `${k('fields.documentRef')}: ${event.documentRef} · `}
            {k('history.recorded', { at: instantLabel(event.at), by: principalLabel(event.by, actor, k('you')) })}
          </p>
        </li>
      ))}
    </ol>
  );
};

const ServiceResultBadge = ({ record }: { readonly record: ServiceRecord }) => {
  const k = useK();
  if (record.kind === 'permit') {
    const permitState = record.permitState ?? 'requested';
    return (
      <Badge severity={permitVariants[permitState]} size="sm">
        {k(`permit.${permitState}`)}
      </Badge>
    );
  }
  if (record.result === undefined) {
    return '—';
  }
  return (
    <Badge severity={serviceVariants[record.result]} size="sm">
      {k(`result.${record.result}`)}
    </Badge>
  );
};

const ServiceDue = ({
  current,
  record,
  today,
}: {
  readonly current: boolean;
  readonly record: ServiceRecord;
  readonly today: string;
}) => {
  const k = useK();
  if (record.nextDueOn === undefined) {
    return '—';
  }
  if (current) {
    const due = dueState(record.nextDueOn, today);
    return (
      <span className="flex flex-col items-start gap-50">
        <span>{isoDateLabel(record.nextDueOn)}</span>
        <Badge severity={dueBadgeVariant(due)} size="sm">
          {k(`due.${due}`)}
        </Badge>
      </span>
    );
  }
  return <span className="text-fg-secondary line-through">{isoDateLabel(record.nextDueOn)}</span>;
};

const ServicesTable = ({ actor, asset }: { readonly actor: PrincipalRef | undefined; readonly asset: Asset }) => {
  const k = useK();
  const today = todayIsoDate();
  const current = new Set(currentServiceRecords(asset).map((record) => record.id));
  const records = (asset.services ?? []).toSorted((left, right) =>
    (right.performedOn ?? right.nextDueOn ?? '').localeCompare(left.performedOn ?? left.nextDueOn ?? ''),
  );
  if (records.length === 0) {
    return <p className="text-fg-secondary text-sm">{k('services.empty')}</p>;
  }
  return (
    <Table appearance="line" size="sm">
      <Table.Header>
        <Table.Row>
          <Table.ColumnHeader>{k('fields.serviceTitle')}</Table.ColumnHeader>
          <Table.ColumnHeader>{k('fields.performedOn')}</Table.ColumnHeader>
          <Table.ColumnHeader>{k('fields.result')}</Table.ColumnHeader>
          <Table.ColumnHeader>{k('fields.nextDueOn')}</Table.ColumnHeader>
          <Table.ColumnHeader>{k('fields.supplier')}</Table.ColumnHeader>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {records.map((record) => (
          <Table.Row key={record.id}>
            <Table.Cell>
              <span className="flex flex-col">
                <span className="font-medium">{record.title}</span>
                <span className="text-fg-secondary text-xs">
                  {k(`serviceKind.${record.kind}`)}
                  {record.documentRef === undefined ? '' : ` · ${record.documentRef}`}
                  {` · ${principalLabel(record.by, actor, k('you'))}`}
                </span>
                {record.note !== undefined && <span className="text-fg-secondary text-xs">{record.note}</span>}
              </span>
            </Table.Cell>
            <Table.Cell>{isoDateLabel(record.performedOn)}</Table.Cell>
            <Table.Cell>
              <ServiceResultBadge record={record} />
            </Table.Cell>
            <Table.Cell>
              <ServiceDue current={current.has(record.id)} record={record} today={today} />
            </Table.Cell>
            <Table.Cell>
              <span className="flex flex-col gap-50">
                <span>{record.supplier ?? k('notProvided')}</span>
                <span className="text-fg-secondary text-xs">
                  {k('fields.responsible')}: {record.responsible ?? k('notProvided')}
                </span>
              </span>
            </Table.Cell>
          </Table.Row>
        ))}
      </Table.Body>
    </Table>
  );
};

/** S02-01: from a building card open its units (property-portfolio) and every asset with its next revision. */
const BuildingContents = ({
  asset,
  language,
  onOpenAsset,
  state,
}: {
  readonly asset: Asset;
  readonly language: string;
  readonly onOpenAsset: (asset: Asset) => void;
  readonly state: AssetsState;
}) => {
  const k = useK();
  const tree = usePropertyTree();
  const today = todayIsoDate();
  const propertyId = asset.propertyId ?? (asset.location?.kind === 'property' ? asset.location.id : undefined);
  if (propertyId === undefined) {
    return null;
  }
  const units = tree.status === 'ready' ? (tree.nodes.find((node) => node.ref.id === propertyId)?.units ?? []) : [];
  const contained = state.assets.filter(
    (entry) => entry.id !== asset.id && entry.propertyId === propertyId && isActiveAsset(entry),
  );
  return (
    <div className={`${surfaceTileClassName} flex flex-col gap-150 p-200`}>
      <p className="font-semibold text-sm">{k('card.inProperty')}</p>
      {units.length > 0 && (
        <div className="flex flex-wrap items-center gap-100 text-sm">
          <span className="text-fg-secondary">{k('card.units')}</span>
          {units.map((unit) => (
            <Link
              className="rounded-md border border-border-primary px-100 py-50 text-inherit no-underline hover:bg-fill-hover"
              href={propertyHref(language, unit.id)}
              key={unit.id}
              size="current"
            >
              {unit.label.split(' › ').at(-1)}
            </Link>
          ))}
        </div>
      )}
      <ul className="flex flex-col divide-y divide-border-primary text-sm">
        {contained.map((entry) => {
          const next = nextDueOf(entry);
          return (
            <li key={entry.id}>
              <Button
                className="block w-full py-100 text-left hover:bg-fill-hover"
                composition
                onClick={() => onOpenAsset(entry)}
                size="current"
                unstyled
              >
                <span className="flex flex-wrap items-center justify-between gap-100">
                  <span className="flex min-w-0 flex-col">
                    <span className="font-medium">{entry.name}</span>
                    <span className="text-fg-secondary text-xs tabular-nums">
                      {entry.inventoryNumber} · {entry.location?.label.split(' › ').at(-1) ?? ''}
                    </span>
                  </span>
                  {next?.nextDueOn === undefined ? (
                    <span className="text-fg-secondary text-xs">{k('due.none')}</span>
                  ) : (
                    <Badge severity={dueBadgeVariant(dueState(next.nextDueOn, today))} size="sm">
                      {`${next.title} · ${isoDateLabel(next.nextDueOn)}`}
                    </Badge>
                  )}
                </span>
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
};

const AssetLocation = ({
  asset,
  language,
  missing,
}: {
  readonly asset: Asset;
  readonly language: string;
  readonly missing: string;
}) => {
  if (asset.location === undefined) {
    return missing;
  }
  if (asset.location.id.startsWith('label:')) {
    return asset.location.label;
  }
  return (
    <Link
      className="text-primary no-underline underline-offset-2 hover:underline"
      href={propertyHref(language, asset.location.id)}
      size="current"
    >
      {asset.location.label}
    </Link>
  );
};

const planVariant = (plan: DepreciationPlan | undefined) => {
  if (plan === undefined) {
    return 'neutral' as const;
  }
  return plan.status === 'confirmed' ? ('success' as const) : ('warning' as const);
};

const CardTab = ({
  actor,
  asset,
  language,
  onOpenAsset,
  state,
}: {
  readonly actor: PrincipalRef | undefined;
  readonly asset: Asset;
  readonly language: string;
  readonly onOpenAsset: (asset: Asset) => void;
  readonly state: AssetsState;
}) => {
  const k = useK();
  const missing = k('notProvided');
  const accounting = remainingOf(asset, 'accounting');
  const tax = remainingOf(asset, 'tax');
  return (
    <div className="flex flex-col gap-250">
      <div className="grid grid-cols-1 gap-150 sm:grid-cols-3">
        <div className={`${surfaceTileClassName} p-200`}>
          <p className="text-fg-secondary text-xs">{k('fields.acquisitionValue')}</p>
          <p className="font-semibold text-lg tabular-nums">{money(asset.acquisitionValueMinor, missing)}</p>
          <p className="text-fg-secondary text-xs">
            {asset.acquisitionDate === undefined ? missing : isoDateLabel(asset.acquisitionDate)}
          </p>
        </div>
        <div className={`${surfaceTileClassName} p-200`}>
          <p className="text-fg-secondary text-xs">{k('fields.currentValue')}</p>
          <p className="font-semibold text-lg tabular-nums">{money(asset.currentValueMinor, missing)}</p>
          <p className="text-fg-secondary text-xs">
            {asset.currentValueDate === undefined
              ? missing
              : k('card.confirmedOn', { date: isoDateLabel(asset.currentValueDate) })}
          </p>
        </div>
        <div className={`${surfaceTileClassName} p-200`}>
          <p className="text-fg-secondary text-xs">{k('card.bookValues')}</p>
          <p className="text-sm tabular-nums">
            {k('depreciation.accountingShort')}: <span className="font-semibold">{money(accounting, missing)}</span>
          </p>
          <p className="text-sm tabular-nums">
            {k('depreciation.taxShort')}: <span className="font-semibold">{money(tax, missing)}</span>
          </p>
        </div>
      </div>
      <DetailList
        items={[
          { label: k('fields.inventoryNumber'), value: <span className="tabular-nums">{asset.inventoryNumber}</span> },
          { label: k('fields.kind'), value: <KindBadge asset={asset} /> },
          { label: k('fields.category'), value: asset.category },
          { label: k('fields.serialNumber'), value: asset.serialNumber ?? missing },
          {
            label: k('fields.location'),
            value: <AssetLocation asset={asset} language={language} missing={missing} />,
          },
          { label: k('fields.responsible'), value: asset.responsible ?? missing },
          {
            label: k('fields.acquisitionMethod'),
            value: asset.acquisitionMethod === undefined ? missing : k(`method.${asset.acquisitionMethod}`),
          },
          {
            label: k('fields.placedInService'),
            value: asset.placedInServiceDate === undefined ? missing : isoDateLabel(asset.placedInServiceDate),
          },
          { label: k('depreciation.connection'), value: <ConnectionBadge asset={asset} /> },
          {
            label: k('depreciation.plans'),
            value: (
              <span className="flex flex-wrap gap-50">
                {(['accounting', 'tax'] as const).map((type) => {
                  const plan = planOf(asset, type);
                  const label = k(`depreciation.${type}`);
                  const status = plan === undefined ? k('depreciation.none') : k(`planStatus.${plan.status}`);
                  return (
                    <Badge key={type} severity={planVariant(plan)} size="sm">
                      {`${label}: ${status}`}
                    </Badge>
                  );
                })}
              </span>
            ),
          },
          {
            label: k('card.created'),
            value: `${instantLabel(asset.createdAt)} · ${principalLabel(asset.createdBy, actor, k('you'))}`,
          },
          {
            label: k('card.updated'),
            value: `${instantLabel(asset.updatedAt)} · ${principalLabel(asset.updatedBy, actor, k('you'))}`,
          },
        ]}
      />
      {asset.disposal !== undefined && (
        <div className={`${surfaceTileClassName} flex flex-col gap-50 p-200 text-sm`}>
          <p className="font-medium">
            {k(`disposal.${asset.disposal.kind}`)} · {isoDateLabel(asset.disposal.date)}
          </p>
          <p>{asset.disposal.reason}</p>
          {asset.disposal.proceedsMinor !== undefined && (
            <p className="tabular-nums">
              {k('fields.proceeds')}: {formatMoney(asset.disposal.proceedsMinor)}
            </p>
          )}
          {asset.disposal.documentRef !== undefined && (
            <p className="text-fg-secondary">
              {k('fields.documentRef')}: {asset.disposal.documentRef}
            </p>
          )}
          <p className="text-fg-secondary text-xs">{k('card.disposedNote')}</p>
        </div>
      )}
      {asset.archive !== undefined && (
        <div className={`${surfaceTileClassName} flex flex-col gap-50 p-200 text-sm`}>
          <p className="font-medium">
            {k('archive.title', {
              at: instantLabel(asset.archive.at),
              by: principalLabel(asset.archive.by, actor, k('you')),
            })}
          </p>
          <p>{asset.archive.reason}</p>
          <p className="text-fg-secondary text-xs">{k('archive.note')}</p>
        </div>
      )}
      {asset.note !== undefined && (
        <div className="text-sm">
          <p className="text-fg-secondary text-xs">{k('fields.note')}</p>
          <p className="whitespace-pre-line">{asset.note}</p>
        </div>
      )}
      {asset.kind === 'building' && (
        <BuildingContents asset={asset} language={language} onOpenAsset={onOpenAsset} state={state} />
      )}
    </div>
  );
};

interface AssetDetailProps {
  readonly actor: PrincipalRef | undefined;
  readonly asset: Asset | undefined;
  readonly busy: boolean;
  readonly canWrite: boolean;
  readonly language: string;
  readonly onClose: () => void;
  readonly onOpenAsset: (asset: Asset) => void;
  /** Runs the command; returns true when it was saved (the page reloads data and toasts). */
  readonly onSubmit: (command: OpsCommand, successKey: string) => Effect.Effect<boolean>;
  /**
   * The agenda's own runner: the card edit saves through the runner of the read its draft was built on, so a
   * revision conflict reaches the save bar.
   */
  readonly run: (command: OpsCommand) => Effect.Effect<CommandOutcome>;
  readonly state: AssetsState;
}

const AssetDetailContent = ({
  actor,
  asset,
  busy,
  canWrite,
  language,
  onClose,
  onOpenAsset,
  onSubmit,
  run,
  state,
}: AssetDetailProps & { readonly asset: Asset }) => {
  const k = useK();
  const [mode, setMode] = useState<DetailMode>({ kind: 'view' });
  const [tab, setTab] = useState('card');
  // The card draft lives here, so the panel footer can save it and show its status.
  const record = useAssetCardDraft({ asset, run });
  const { draft, reloadLatest, save, setDraft, status } = record;
  const guard = useEditGuard(record, record.discard);
  const labels = saveLabelsFor(language);
  const changeDraft = (patch: Partial<AssetCardDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const closePanel = () => {
    onClose();
  };
  const active = isActiveAsset(asset);
  // Every way out of a form (Zpět, the panel's dismissal, closing) asks the form before typed input is lost.
  const scope = useUnsavedChangesScope();
  const footer = useFooterSlot();
  const toast = useToast();
  /** An action form sends its command on Uložit; a confirmed save toasts and goes back to the card. */
  const submit = (successKey: string, nextTab?: string): AssetSubmit => ({
    onSaved: () => {
      toast.create({ title: k(successKey), type: 'success' });
      setMode({ kind: 'view' });
      if (nextTab !== undefined) {
        setTab(nextTab);
      }
    },
    run,
  });
  const confirmPlan = (plan: DepreciationPlan) => {
    void browserRuntime.runPromise(
      onSubmit({ _tag: 'AssetDepreciationPlanConfirm', assetId: asset.id, planId: plan.id }, 'messages.planConfirmed'),
    );
  };
  const entryPlan =
    mode.kind === 'entry' ? (asset.depreciationPlans ?? []).find((plan) => plan.id === mode.planId) : undefined;

  const formTitle = {
    archive: k(ARCHIVE_LABEL),
    dispose: k('actions.dispose'),
    edit: k('actions.edit'),
    entry: k('actions.recordEntry'),
    event: k('actions.recordEvent'),
    plan: mode.kind === 'plan' ? k(`actions.createPlan.${mode.type}`) : '',
    service: k('actions.recordService'),
    value: k('actions.changeValue'),
  };

  const body = Match.value(mode).pipe(
    Match.when({ kind: 'archive' }, () => (
      <ArchiveForm
        asset={asset}
        onSubmit={{
          onSaved: () => {
            toast.create({ title: k('messages.archived'), type: 'success' });
            onClose();
          },
          run,
        }}
      />
    )),
    Match.when({ kind: 'edit' }, () => (
      <AssetCardForm asset={asset} draft={draft} onChange={changeDraft} state={state} />
    )),
    Match.when({ kind: 'value' }, () => (
      <ValueChangeForm asset={asset} onSubmit={submit('messages.valueChanged', 'history')} />
    )),
    Match.when({ kind: 'event' }, () => (
      <EventForm asset={asset} onSubmit={submit('messages.eventRecorded', 'history')} />
    )),
    Match.when({ kind: 'dispose' }, () => <DisposeForm asset={asset} onSubmit={submit('messages.disposed', 'card')} />),
    Match.when({ kind: 'service' }, () => (
      <ServiceForm asset={asset} onSubmit={submit('messages.serviceRecorded', 'services')} />
    )),
    Match.when({ kind: 'plan' }, (value) => (
      <PlanForm
        asset={asset}
        onSubmit={submit('messages.planCreated', 'depreciation')}
        state={state}
        type={value.type}
      />
    )),
    Match.when({ kind: 'entry' }, () =>
      entryPlan === undefined ? null : (
        <EntryForm asset={asset} onSubmit={submit('messages.entryRecorded', 'depreciation')} plan={entryPlan} />
      ),
    ),
    Match.when({ kind: 'view' }, () => (
      <Tabs appearance="line" onValueChange={setTab} value={tab}>
        <Tabs.List className="overflow-x-auto whitespace-nowrap">
          <Tabs.Trigger className="shrink-0 whitespace-nowrap" value="card">
            {k('detail.tabs.card')}
          </Tabs.Trigger>
          <Tabs.Trigger className="shrink-0 whitespace-nowrap" value="history">
            {k('detail.tabs.history', { count: (asset.events ?? []).length })}
          </Tabs.Trigger>
          <Tabs.Trigger className="shrink-0 whitespace-nowrap" value="services">
            {k('detail.tabs.services', { count: (asset.services ?? []).length })}
          </Tabs.Trigger>
          <Tabs.Trigger className="shrink-0 whitespace-nowrap" value="depreciation">
            {k('detail.tabs.depreciation')}
          </Tabs.Trigger>
          <Tabs.Trigger className="shrink-0 whitespace-nowrap" value="documents">
            {k('detail.tabs.documents')}
          </Tabs.Trigger>
          <Tabs.Indicator />
        </Tabs.List>
        <Tabs.Content className="py-250" value="card">
          <CardTab actor={actor} asset={asset} language={language} onOpenAsset={onOpenAsset} state={state} />
        </Tabs.Content>
        <Tabs.Content className="flex flex-col gap-200 py-250" value="history">
          {canWrite && active && (
            <div className="flex flex-wrap gap-100">
              <Button appearance="outline" onClick={() => setMode({ kind: 'value' })} severity="secondary" size="sm">
                {k('actions.changeValue')}
              </Button>
              <Button appearance="outline" onClick={() => setMode({ kind: 'event' })} severity="secondary" size="sm">
                {k('actions.recordEvent')}
              </Button>
            </div>
          )}
          <Timeline actor={actor} asset={asset} />
        </Tabs.Content>
        <Tabs.Content className="flex flex-col gap-200 py-250" value="services">
          {canWrite && active && (
            <div>
              <Button appearance="outline" onClick={() => setMode({ kind: 'service' })} severity="secondary" size="sm">
                {k('actions.recordService')}
              </Button>
            </div>
          )}
          <ServicesTable actor={actor} asset={asset} />
        </Tabs.Content>
        <Tabs.Content className="py-250" value="depreciation">
          <AssetDepreciation
            actor={actor}
            asset={asset}
            canWrite={canWrite}
            onConfirm={confirmPlan}
            onCreate={(type) => setMode({ kind: 'plan', type })}
            onRecord={(plan) => setMode({ kind: 'entry', planId: plan.id })}
          />
        </Tabs.Content>
        <Tabs.Content className="flex flex-col gap-300 py-250" value="documents">
          <LinkedDocuments
            subject={{ id: asset.id, kind: 'asset', label: `${asset.inventoryNumber} · ${asset.name}` }}
          />
          <CommentThread subject={{ id: asset.id, kind: 'asset', label: `${asset.inventoryNumber} · ${asset.name}` }} />
          <ChangeHistory entityId={asset.id} refreshKey={asset.updatedAt} />
        </Tabs.Content>
      </Tabs>
    )),
    Match.exhaustive,
  );

  /**
   * The panel footer: the card edit ends with the save bar instead of a submit button; Zpět asks before it drops an
   * unsaved draft.
   */
  const footerActions = () => {
    if (mode.kind === 'view') {
      return (
        <>
          <Button appearance="outline" onClick={closePanel} severity="secondary">
            {k('actions.close')}
          </Button>
          {canWrite && !active && asset.archive === undefined && (
            <Button
              appearance="outline"
              disabled={busy}
              onClick={() => {
                setMode({ kind: 'archive' });
              }}
              severity="danger"
            >
              {k(ARCHIVE_LABEL)}
            </Button>
          )}
          {canWrite && asset.archive !== undefined && (
            <Button
              appearance="outline"
              disabled={busy}
              onClick={() => {
                void browserRuntime.runPromise(
                  onSubmit({ _tag: 'AssetArchiveRestore', assetId: asset.id }, 'messages.restored'),
                );
              }}
              severity="secondary"
            >
              {k('actions.restoreArchived')}
            </Button>
          )}
          {canWrite && active && (
            <>
              <Button appearance="outline" onClick={() => setMode({ kind: 'dispose' })} severity="danger">
                {k('actions.dispose')}
              </Button>
              <Button onClick={() => setMode({ kind: 'edit' })} severity="primary">
                {k('actions.edit')}
              </Button>
            </>
          )}
        </>
      );
    }
    if (mode.kind === 'edit') {
      return (
        <>
          <Button
            appearance="outline"
            onClick={() => {
              guard.request(() => {
                setMode({ kind: 'view' });
              });
            }}
            severity="secondary"
          >
            {k('actions.back')}
          </Button>
          <SaveBar labels={labels} onReloadLatest={reloadLatest} onSave={save} status={status} />
        </>
      );
    }
    // An action form renders its Uložit into the slot, last in the footer.
    return (
      <>
        <Button
          appearance="outline"
          onClick={() => scope.request(() => setMode({ kind: 'view' }))}
          severity="secondary"
        >
          {k('actions.back')}
        </Button>
        {footer.target}
      </>
    );
  };

  return (
    <UnsavedChangesBoundary scope={scope}>
      <SidePanel
        actions={footerActions()}
        className="lg:min-w-[62rem]"
        description={
          <span className="flex flex-wrap items-center gap-100">
            <span className="tabular-nums">{asset.inventoryNumber}</span>
            <span>·</span>
            <span>{asset.location?.label ?? k('notProvided')}</span>
            <KindBadge asset={asset} />
            <StatusBadge asset={asset} />
          </span>
        }
        // The card edit's draft is guarded here; an action form's guard is asked by the panel on its own.
        guard={mode.kind === 'edit' ? guard : undefined}
        onOpenChange={(next) => {
          if (!next) {
            closePanel();
          }
        }}
        open
        resizeLabel={k('resize')}
        size="xl"
        title={mode.kind === 'view' ? asset.name : `${formTitle[mode.kind]} · ${asset.name}`}
      >
        <FooterSlotProvider slot={footer.slot}>{body}</FooterSlotProvider>
      </SidePanel>
      <UnsavedChangesDialog labels={labels} prompt={guard.prompt} />
    </UnsavedChangesBoundary>
  );
};

export const AssetDetailPanel = (props: AssetDetailProps) =>
  props.asset === undefined ? null : <AssetDetailContent {...props} asset={props.asset} key={props.asset.id} />;
