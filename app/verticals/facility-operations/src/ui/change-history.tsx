import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
// Per-record change history (S00 audit, S12 contracts, S15): who, when and old → new values.
// Entries are written by the server in the same transaction as the change (shared/domain/change-log.ts).
//   <ChangeHistory entityId={document.id} refreshKey={envelope.revision} />
import { formatDate, formatDateTime, surfaceTileClassName } from '@app/admin-ui';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { DateTime, Effect } from 'effect';
import { useEffect, useState } from 'react';
import type { ChangeEntry, FieldChange } from '../../shared/domain/change-log.ts';
import { loadRecords } from './use-agenda.ts';

const k = 'facility-operations.common.history';

/** Czech labels of the fields the agendas use most; unknown fields fall back to their key. */
const fieldLabels = new Map(
  Object.entries({
    acquisitionDate: 'Datum pořízení',
    acquisitionMethod: 'Způsob pořízení',
    acquisitionValueMinor: 'Pořizovací hodnota',
    actualAmountMinor: 'Skutečná částka',
    amountTerms: 'Částka / podmínky',
    category: 'Kategorie',
    'contract.amountTerms': 'Částka / podmínky',
    'contract.contractType': 'Typ smlouvy',
    'contract.noticeDate': 'Poslední den výpovědi',
    'contract.noticePeriod': 'Výpovědní lhůta',
    'contract.owner': 'Odpovědná osoba',
    'contract.parties': 'Smluvní strany',
    'contract.status': 'Stav smlouvy',
    'contract.subject': 'Předmět smlouvy',
    'contract.validFrom': 'Platnost od',
    'contract.validTo': 'Platnost do',
    counterparty: 'Protistrana',
    currentValueMinor: 'Aktuální hodnota',
    date: 'Datum',
    deliveries: 'Dodávky',
    description: 'Popis',
    disposal: 'Vyřazení',
    dueDate: 'Termín',
    expectedDate: 'Očekávané dodání',
    inventoryNumber: 'Inventární číslo',
    invoices: 'Faktury',
    kind: 'Druh',
    lines: 'Řádky',
    links: 'Vazby',
    location: 'Umístění',
    name: 'Název',
    nextInspectionDate: 'Příští revize',
    note: 'Poznámka',
    number: 'Číslo',
    owner: 'Vlastník',
    plannedAmountMinor: 'Plánovaná částka',
    plannedDate: 'Plánovaný termín',
    priority: 'Priorita',
    related: 'Vazba',
    responsible: 'Odpovědná osoba',
    serialNumber: 'Výrobní číslo',
    status: 'Stav',
    title: 'Název',
    unit: 'Jednotka',
    validUntil: 'Platnost do',
    valueChanges: 'Změny hodnoty',
    warehouseId: 'Sklad',
  }),
);

const valueLabels = new Map(
  Object.entries({
    accepted: 'Přijato',
    active: 'Aktivní',
    approved: 'Schváleno',
    cancelled: 'Zrušeno',
    completed: 'Dokončeno',
    confirmed: 'Potvrzeno',
    disposed: 'Vyřazeno',
    done: 'Hotovo',
    draft: 'Návrh',
    expired: 'Vypršela',
    false: 'Ne',
    high: 'Vysoká',
    in_progress: 'Probíhá',
    invoiced: 'Vyfakturováno',
    low: 'Nízká',
    medium: 'Střední',
    ordered: 'Objednáno',
    partially_delivered: 'Částečně dodáno',
    planned: 'Plánováno',
    received: 'Přijato',
    rejected: 'Zamítnuto',
    sent: 'Odesláno',
    sold: 'Prodáno',
    terminated: 'Ukončená',
    true: 'Ano',
  }),
);

const currencyFormatters = {
  cs: new Intl.NumberFormat('cs-CZ', { currency: 'CZK', style: 'currency' }),
  en: new Intl.NumberFormat('en-GB', { currency: 'CZK', style: 'currency' }),
};

const leaf = (field: string) => field.split('.').at(-1) ?? field;

type Load =
  | { readonly status: 'loading' }
  | { readonly status: 'unavailable' }
  | { readonly entries: readonly ChangeEntry[]; readonly status: 'ready' };

export const ChangeHistory = ({
  entityId,
  refreshKey,
}: {
  readonly entityId: string;
  /** Change it (e.g. the agenda revision) to reload after a save. */
  readonly refreshKey?: number | string | DateTime.Utc;
}) => {
  const { language, t } = useModernI18n();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [showAll, setShowAll] = useState(false);
  const czech = !language.startsWith('en');
  const refreshToken = DateTime.isDateTime(refreshKey) ? DateTime.toEpochMillis(refreshKey) : refreshKey;

  useEffect(() => {
    let alive = true;
    browserRuntime.runFork(
      loadRecords({ agendas: [], historyFor: entityId }).pipe(
        Effect.withSpan('FacilityOperations.changeHistory', {
          attributes: { entityId, refreshToken: refreshToken ?? 'initial' },
        }),
        Effect.tap((outcome) =>
          Effect.sync(() => {
            if (alive) {
              setLoad(
                outcome.ok ? { entries: outcome.data.history ?? [], status: 'ready' } : { status: 'unavailable' },
              );
            }
          }),
        ),
      ),
    );
    return () => {
      alive = false;
    };
  }, [entityId, refreshToken]);

  const label = (field: string) => (czech ? (fieldLabels.get(field) ?? fieldLabels.get(leaf(field)) ?? field) : field);
  const value = (field: string, raw: string | undefined) => {
    if (raw === undefined) {
      return t(`${k}.emptyValue`);
    }
    if (/^#\d+$/u.test(raw)) {
      return t(`${k}.items`, { count: Number(raw.slice(1)) });
    }
    if (leaf(field).endsWith('Minor') && /^-?\d+$/u.test(raw)) {
      return currencyFormatters[czech ? 'cs' : 'en'].format(Number(raw) / 100);
    }
    if (/^\d{4}-\d{2}-\d{2}$/u.test(raw)) {
      return formatDate(raw);
    }
    return czech ? (valueLabels.get(raw) ?? raw) : raw;
  };

  const renderChange = (change: FieldChange) => (
    <li className="break-words text-sm" key={change.field}>
      <span className="font-medium">{label(change.field)}:</span>{' '}
      <span className="text-fg-secondary line-through decoration-1">{value(change.field, change.before)}</span>
      {' → '}
      <span>{value(change.field, change.after)}</span>
    </li>
  );

  const entries = load.status === 'ready' ? load.entries : [];
  const visible = showAll ? entries : entries.slice(0, 8);
  return (
    <section aria-label={t(`${k}.title`)} className="flex flex-col gap-150">
      <div>
        <h3 className="font-semibold text-fg-primary text-sm">{t(`${k}.title`)}</h3>
        <p className="text-fg-secondary text-xs">{t(`${k}.description`)}</p>
      </div>
      {load.status === 'loading' && (
        <p className="text-fg-secondary text-sm">{t('facility-operations.common.loading')}</p>
      )}
      {load.status === 'unavailable' && <p className="text-fg-secondary text-sm">{t(`${k}.unavailable`)}</p>}
      {load.status === 'ready' && entries.length === 0 && (
        <p className="text-fg-secondary text-sm">{t(`${k}.empty`)}</p>
      )}
      {visible.length > 0 && (
        <ol className="flex flex-col gap-150">
          {visible.map((entry, index) => (
            <li className={`${surfaceTileClassName} p-150`} key={`${DateTime.formatIso(entry.at)}-${index}`}>
              <div className="flex flex-wrap items-baseline gap-x-150 gap-y-50 text-xs">
                <span className="font-semibold text-fg-primary">{t(`${k}.${entry.kind}`)}</span>
                <span className="text-fg-secondary">{entry.at.pipe(DateTime.formatIso, formatDateTime)}</span>
              </div>
              {entry.changes.length > 0 && (
                <ul className="mt-100 flex flex-col gap-50">{entry.changes.map(renderChange)}</ul>
              )}
            </li>
          ))}
        </ol>
      )}
      {!showAll && entries.length > visible.length && (
        <div>
          <Button appearance="ghost" onClick={() => setShowAll(true)} severity="secondary" size="sm">
            {t(`${k}.more`, { count: entries.length - visible.length })}
          </Button>
        </div>
      )}
    </section>
  );
};
