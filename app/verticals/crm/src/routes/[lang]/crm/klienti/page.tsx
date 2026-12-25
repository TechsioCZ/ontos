import { DateTime, Effect, Schema, Option } from 'effect';
import { PageHeader, formatNumber } from '@app/admin-ui';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useRouterState } from '@modern-js/plugin-tanstack/runtime';
import {
  FormBuilder,
  FormReact,
  FormRoot,
  SelectTemplateField,
  TextField,
  useAtomSet,
  useAtomSubscribe,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import { Button } from '@techsio/ui-kit/atoms/button';
import { DataTable } from '@techsio/ui-kit/organisms/data-table';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import { useEffect, useRef, useState } from 'react';
import type { RecordsResponse } from '../../../../../shared/apis/records.ts';
import { canSeeEverything } from '../../../../../shared/domain/access.ts';
import { uncorrelatedCustomerLinks } from '../../../../../shared/commands/clients.ts';
import { toCsv } from '../../../../../shared/domain/reports.ts';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { CrmPage } from '../../../../crm/crm-page.tsx';
import { useCrmRecords } from '../../../../crm/records.ts';
import { CrmStateGate, useCrmRouteSelection, crmPaginationProps, crmTableTranslations } from '../../../../crm/ui.tsx';
import { salespersonOptions } from '../../../../crm/option-labels.ts';
import { CrmSalesKpiStrip } from '../prehled-prodeju/sales-kpi-strip.tsx';
import { downloadCsv } from '../prehled-prodeju/report-format.ts';
import { ClientCard, ContactUnavailable } from './client-card.tsx';
import { ClientFormDialog } from './client-form-dialog.tsx';
import { TeamPanel } from './team-panel.tsx';
import { clientSegments, contactSelectionOf, contactsCsv, segmentLabels } from './clients-model.ts';
import ClientFilterPanel from './client-filter-panel.tsx';
import { clientColumns, contactColumns } from './client-table-columns.tsx';
import {
  KPI_ALL,
  KPI_UNASSIGNED,
  clientQueryForViewer,
  buildClientRows,
  buildContactRows,
  filterClientRows,
  filterContactRows,
  defaultClientFilters,
  metricCount,
  kpiMetricEntity,
  clientMetricsForViewer,
  kpiEntities,
  metricQuery,
  selectedMetric,
  parseClientQuery,
  serializeClientQuery,
  resetClientFilters,
  sameClientFilters,
  kpiStatusOf as clientStatusOf,
  kpiRegistryOf as clientRegistryOf,
  kpiRecencyOf as clientRecencyOf,
  kpiSegmentOf as clientSegmentOf,
} from './client-filters.ts';
import type { ClientEntity, ClientFilters, ClientMetric, ClientQuery } from './client-filters.ts';

const statusArchivedKey = 'crm.clientFilters.filters.statusArchived';
const metricLabelKey = {
  activeClients: 'crm.clientFilters.metrics.activeClients',
  archivedClients: 'crm.clientFilters.metrics.archivedClients',
  contactedRecently: 'crm.clientFilters.metrics.contactedRecently',
  contacts: 'crm.clientFilters.metrics.contacts',
  linkedActive: 'crm.clientFilters.metrics.linkedActive',
  unassignedClients: 'crm.clientFilters.metrics.unassignedClients',
  unlinkedActive: 'crm.clientFilters.metrics.unlinkedActive',
} satisfies Record<ClientMetric, string>;
const entityLabelKey = { client: 'crm.clientFilters.entity.client', contact: 'crm.clientFilters.entity.contact' };

/** `?klient=<client id>` or `?osoba=<contact id>` of the current URL; one detail selection applies. */
const useCrmDetailParam = (key: 'klient' | 'osoba') => {
  const [selected, setSelected] = useCrmRouteSelection(key);
  const setDetail = (id: string | undefined) => {
    setSelected(id);
    const url = new URL(globalThis.location.href);
    if (id === undefined) {
      url.searchParams.delete(key);
    } else {
      url.searchParams.set(key, id);
      url.searchParams.delete(key === 'klient' ? 'osoba' : 'klient');
    }
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
  };
  return [selected, setDetail] as const;
};

const HistoryIndexSchema = Schema.Struct({ __TSR_index: Schema.Int });
const writeClientQuery = (query: ClientQuery, mode: 'push' | 'replace') => {
  const url = new URL(globalThis.location.href);
  url.search = serializeClientQuery(url.search, query);
  if (mode === 'replace') {
    history.replaceState(history.state, '', url);
    return;
  }
  const index = Option.match(Schema.decodeUnknownOption(HistoryIndexSchema)(history.state), {
    onNone: () => 0,
    onSome: (state) => state.__TSR_index,
  });
  const key = `clients-${String(index + 1)}`;
  history.pushState({ __TSR_index: index + 1, __TSR_key: key, key }, '', url);
};

interface FiltersBarProps {
  readonly entity: ClientEntity;
  readonly filters: ClientFilters;
  readonly manager: boolean;
  readonly onChange: (patch: Partial<ClientFilters>, mode: 'push' | 'replace') => void;
  readonly onReset: () => void;
  readonly records: RecordsResponse;
}

/**
 * The filters of the client list as the toolbar edits them. The URL keeps them, so the form follows the URL and every
 * change of the form goes to the URL: typing replaces the entry, a pick adds a history step. The toolbar is never
 * submitted.
 */
const clientFilterForm = FormReact.make(
  FormBuilder.empty
    .addField('owner', Schema.String)
    .addField('recency', Schema.String)
    .addField('registry', Schema.String)
    .addField('search', Schema.String)
    .addField('segment', Schema.String)
    .addField('status', Schema.String),
  {
    fields: {
      owner: SelectTemplateField,
      recency: SelectTemplateField,
      registry: SelectTemplateField,
      search: TextField,
      segment: SelectTemplateField,
      status: SelectTemplateField,
    },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);

type ClientFilterValues = typeof clientFilterForm.schema.Encoded;

const filterKeys = ['owner', 'recency', 'registry', 'search', 'segment', 'status'] as const;
const showsFilters = (values: ClientFilterValues, filters: ClientFilters) =>
  filterKeys.every((key) => values[key] === filters[key]);

/** The filters a pick in the toolbar asks for; a value no filter knows keeps the filter as it is. */
const pickedFilters = (values: ClientFilterValues, filters: ClientFilters): ClientFilters => ({
  owner: values.owner === '' ? KPI_ALL : values.owner,
  recency: clientRecencyOf(values.recency) ?? filters.recency,
  registry: clientRegistryOf(values.registry) ?? filters.registry,
  search: filters.search,
  segment: clientSegmentOf(values.segment) ?? KPI_ALL,
  status: clientStatusOf(values.status) ?? filters.status,
});

/**
 * Rendered inside `FormRoot`, which renders its children only once this mount initialized the form: until then the
 * form's atoms can still hold what an earlier visit left, so its values are read only after this.
 */
const FormReady = ({ onReady }: { readonly onReady: (ready: boolean) => void }) => {
  useEffect(() => onReady(true), [onReady]);
  return null;
};

const FiltersBar = ({ entity, filters, manager, onChange, onReset, records }: FiltersBarProps) => {
  const { t } = useModernI18n();
  const active = !sameClientFilters(filters, defaultClientFilters);
  const [ready, setReady] = useState(false);
  const values = Option.filter(useAtomValue(clientFilterForm.values), () => ready);
  const setValues = useAtomSet(clientFilterForm.setValues);
  useAtomSubscribe(
    clientFilterForm.values,
    (next) => {
      if (!ready || Option.isNone(next)) {
        return;
      }
      if (next.value.search !== filters.search) {
        onChange({ search: next.value.search }, 'replace');
        return;
      }
      const picked = pickedFilters(next.value, filters);
      if (!sameClientFilters(picked, filters)) {
        onChange(picked, 'push');
      }
    },
    { immediate: false },
  );
  // The URL changes without the toolbar too (Back, a shortcut, Zrušit filtry): the toolbar then shows it.
  const seen = useRef(filters);
  useEffect(() => {
    if (sameClientFilters(seen.current, filters)) {
      return;
    }
    seen.current = filters;
    if (Option.exists(values, (shown) => !showsFilters(shown, filters))) {
      setValues({ ...filters });
    }
  }, [filters, setValues, values]);
  return (
    <FormRoot
      className="flex flex-col gap-100"
      defaultValues={{ ...filters }}
      form={clientFilterForm}
      translateMessage={(message) => t(message, { defaultValue: message })}
    >
      <FormReady onReady={setReady} />
      <div className="flex flex-wrap items-end gap-150">
        <div className="w-full sm:w-80">
          <clientFilterForm.search
            aria-label={t('crm.clientFilters.filters.search')}
            label={<span className="sr-only">{t('crm.clientFilters.filters.search')}</span>}
            placeholder={t(
              entity === 'contact'
                ? 'crm.clientFilters.table.searchContacts'
                : 'crm.clientFilters.filters.searchPlaceholder',
            )}
            size="sm"
            type="search"
          />
        </div>
        <div className="w-full sm:w-44">
          <clientFilterForm.status
            items={[
              { label: t('crm.clientFilters.filters.statusActive'), value: 'active' },
              { label: t(statusArchivedKey), value: 'archived' },
              { label: t('crm.clientFilters.filters.statusAll'), value: 'all' },
            ]}
            label={t('crm.clientFilters.filters.status')}
            name="status"
            size="sm"
          />
        </div>
        {manager && (
          <div className="w-full sm:w-52">
            <clientFilterForm.owner
              items={[
                { label: t('crm.clientFilters.filters.ownerAll'), value: KPI_ALL },
                ...salespersonOptions(records.state.salespeople),
                { label: t('crm.clientFilters.filters.ownerNone'), value: KPI_UNASSIGNED },
              ]}
              label={t('crm.clientFilters.filters.owner')}
              name="owner"
              size="sm"
            />
          </div>
        )}
        {manager && (
          <div className="w-full sm:w-52">
            <clientFilterForm.registry
              items={[
                { label: t('crm.clientFilters.filters.registryAll'), value: 'all' },
                { label: t('crm.clientFilters.filters.registryLinked'), value: 'linked' },
                { label: t('crm.clientFilters.filters.registryUnlinked'), value: 'unlinked' },
              ]}
              label={t('crm.clientFilters.filters.registry')}
              name="registry"
              size="sm"
            />
          </div>
        )}
        <div className="w-full sm:w-48">
          <clientFilterForm.recency
            items={[
              { label: t('crm.clientFilters.filters.recencyAll'), value: 'all' },
              { label: t('crm.clientFilters.filters.recency30'), value: 'recent30' },
            ]}
            label={t('crm.clientFilters.filters.recency')}
            name="recency"
            size="sm"
          />
        </div>
        <div className="w-full sm:w-52">
          <clientFilterForm.segment
            items={[
              { label: t('crm.clientFilters.filters.segmentAll'), value: KPI_ALL },
              ...clientSegments.map((key) => ({ label: segmentLabels[key], value: key })),
            ]}
            label={t('crm.clientFilters.filters.segment')}
            name="segment"
            size="sm"
          />
        </div>
        {active && (
          <Button
            appearance="ghost"
            icon="icon-[mdi--filter-remove-outline]"
            onClick={onReset}
            severity="secondary"
            size="sm"
          >
            {t('crm.clientFilters.filters.reset')}
          </Button>
        )}
      </div>
    </FormRoot>
  );
};

const ClientsList = ({
  busy,
  onOpen,
  onOpenContact,
  records,
  submit,
}: {
  readonly busy: boolean;
  readonly onOpen: (id: string | undefined) => void;
  readonly onOpenContact: (contactId: string) => void;
  readonly records: RecordsResponse;
  readonly submit: ReturnType<typeof useCrmRecords>['submit'];
}) => {
  const { t } = useModernI18n();
  const search = useRouterState({ select: (state) => state.location.searchStr });
  const [createOpen, setCreateOpen] = useState(false);
  const [teamOpen, setTeamOpen] = useState(false);
  const toaster = useToast();
  // Every hook stays above this line: React Compiler reuses the filtered rows between renders only then.
  const query = clientQueryForViewer(parseClientQuery(search), records.viewer);
  const manager = canSeeEverything(records.viewer);
  const canCreate = records.viewer.writeAll || records.viewer.writeAssigned;
  const visible = query.entity === 'client' ? filterClientRows(records, buildClientRows(records), query.filters) : [];
  const contacts =
    query.entity === 'contact' ? filterContactRows(records, buildContactRows(records), query.filters) : [];
  const visibleCount = query.entity === 'contact' ? contacts.length : visible.length;
  const filtered = !sameClientFilters(query.filters, defaultClientFilters);
  const activeCount = metricCount(records, 'activeClients');
  const linkedCount = metricCount(records, 'linkedActive');
  const pendingCorrelations = uncorrelatedCustomerLinks(records.state);
  const emptyDescription = filtered
    ? t('crm.clientFilters.table.adjustFilters')
    : t(manager ? 'crm.clientFilters.table.emptyManager' : 'crm.clientFilters.table.emptyAssigned');
  const groups = kpiEntities.map((entity) => ({
    entity,
    label: t(entityLabelKey[entity]),
    metrics: clientMetricsForViewer(records.viewer).flatMap((metricId) =>
      kpiMetricEntity(metricId) === entity
        ? [
            {
              countLabel: formatNumber(metricCount(records, metricId)),
              label: t(metricLabelKey[metricId]),
              metricId,
            },
          ]
        : [],
    ),
  }));
  const exportCsv = () =>
    query.entity === 'contact'
      ? toCsv(
          [
            t('crm.clientFilters.table.person'),
            t('crm.clientFilters.table.role'),
            t('crm.clientFilters.table.email'),
            t('crm.clientFilters.table.phone'),
            t('crm.clientFilters.table.owningClient'),
          ],
          contacts.map((row) => [
            row.contact.name,
            row.contact.role,
            row.contact.email,
            row.contact.phone,
            row.client.name,
          ]),
        )
      : contactsCsv(
          records,
          visible.map((row) => row.client),
        );
  return (
    <>
      <PageHeader
        actions={
          <div className="flex flex-wrap gap-100">
            <Button
              appearance="outline"
              disabled={visibleCount === 0}
              icon="icon-[mdi--download]"
              onClick={() => downloadCsv(exportCsv(), `kontakty-${DateTime.formatIsoDateUtc(records.now)}.csv`)}
              severity="secondary"
              size="sm"
              title={t('crm.ciClientsVisits.clients.exportDescription')}
            >
              {t('crm.clientFilters.actions.export')}
            </Button>
            {records.viewer.assign && (
              <Button
                appearance="outline"
                icon="icon-[mdi--account-group-outline]"
                onClick={() => setTeamOpen(true)}
                severity="secondary"
                size="sm"
              >
                {t('crm.clientFilters.actions.team')}
              </Button>
            )}
            {canCreate && (
              <Button icon="icon-[mdi--plus]" onClick={() => setCreateOpen(true)} severity="primary" size="sm">
                {t('crm.clientFilters.actions.create')}
              </Button>
            )}
          </div>
        }
        description={manager ? t('crm.pages.clients.description') : t('crm.clientFilters.assignedDescription')}
        title={manager ? t('crm.pages.clients.title') : t('crm.clientFilters.assignedTitle')}
      />
      {records.viewer.writeAll && (activeCount > linkedCount || pendingCorrelations > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-150 rounded-lg bg-bg-light-warning-base px-200 py-150">
          <p className="text-sm">
            {activeCount > linkedCount
              ? `${formatNumber(activeCount - linkedCount)} aktivních klientů zatím nemá identitu v evidenci zákazníků.`
              : `${formatNumber(pendingCorrelations)} schválených externích ID zákazníků čeká na převod na evidenci zákazníků.`}{' '}
            Systém je založí nebo dohledá podle IČO a názvu a propojí.
          </p>
          <Button
            appearance="outline"
            disabled={busy}
            icon="icon-[mdi--link-variant]"
            onClick={() => {
              browserRuntime.runFork(
                submit({ _tag: 'SyncClientParties' }).pipe(
                  Effect.tap((outcome) =>
                    Effect.sync(() =>
                      toaster.create(
                        outcome.ok
                          ? { title: 'Klienti propojeni s evidencí zákazníků', type: 'success' }
                          : {
                              description: outcome.message ?? 'Zkuste to prosím znovu.',
                              title: 'Propojení se nezdařilo',
                              type: 'error',
                            },
                      ),
                    ),
                  ),
                ),
              );
            }}
            severity="secondary"
            size="sm"
          >
            Propojit s evidencí zákazníků
          </Button>
        </div>
      )}

      <ClientFilterPanel
        groups={groups}
        label={t('crm.clientFilters.navigation')}
        onOpenMetric={(metric) => writeClientQuery(metricQuery(metric), 'push')}
        selectedMetric={selectedMetric(query, records.viewer)}
      >
        <div className="flex min-w-0 flex-col gap-200">
          <FiltersBar
            entity={query.entity}
            filters={query.filters}
            manager={manager}
            onChange={(patch, mode) => writeClientQuery({ ...query, filters: { ...query.filters, ...patch } }, mode)}
            onReset={() => writeClientQuery(resetClientFilters(query), 'push')}
            records={records}
          />
          {query.entity === 'contact' ? (
            <DataTable
              columns={contactColumns(t)}
              data={contacts}
              enablePagination
              enableSorting
              getRowId={(row) => row.contact.id}
              getRowLabel={(row) => row.original.contact.name}
              key="contacts"
              onRowClick={(row) => onOpenContact(row.original.contact.id)}
              pageSizeOptions={[25, 50, 100]}
              paginationProps={crmPaginationProps}
              size="sm"
              tableLayout="fixed"
              translations={{
                ...crmTableTranslations,
                emptyDescription,
                emptyTitle: t('crm.clientFilters.table.emptyContacts'),
              }}
            />
          ) : (
            <DataTable
              columns={clientColumns(t, { manager, showStatus: query.filters.status === 'all' })}
              data={visible}
              enablePagination
              enableSorting
              getRowId={(row) => row.client.id}
              getRowLabel={(row) => row.original.client.name}
              key="clients"
              onRowClick={(row) => onOpen(row.original.client.id)}
              pageSizeOptions={[25, 50, 100]}
              paginationProps={crmPaginationProps}
              size="sm"
              tableLayout="fixed"
              translations={{
                ...crmTableTranslations,
                emptyDescription,
                emptyTitle: t('crm.clientFilters.table.emptyClients'),
              }}
            />
          )}
        </div>
      </ClientFilterPanel>
      {records.state.imports.orders.length > 0 && <CrmSalesKpiStrip records={records} />}
      {teamOpen && <TeamPanel busy={busy} onClose={() => setTeamOpen(false)} records={records} submit={submit} />}
      {createOpen && (
        <ClientFormDialog
          busy={busy}
          mode="create"
          onClose={() => setCreateOpen(false)}
          onSaved={(id) => {
            setCreateOpen(false);
            onOpen(id);
          }}
          records={records}
          submit={submit}
        />
      )}
    </>
  );
};

const ClientsContent = () => {
  const { t } = useModernI18n();
  const { busy, load, state, submit } = useCrmRecords();
  const [openClientId, setOpenClientId] = useCrmDetailParam('klient');
  const [openContactId, setOpenContactId] = useCrmDetailParam('osoba');
  const openClient = (id: string | undefined) => {
    if (id !== undefined) {
      setOpenContactId(undefined);
    }
    setOpenClientId(id);
  };
  const openContact = (contactId: string) => {
    setOpenClientId(undefined);
    setOpenContactId(contactId);
  };
  const closeDetail = () => {
    setOpenClientId(undefined);
    setOpenContactId(undefined);
  };
  return (
    <CrmStateGate loadingTitle={t('crm.pages.clients.title')} onRetry={load} state={state}>
      {(records) => {
        const contactSelection =
          openClientId === undefined && openContactId !== undefined
            ? contactSelectionOf(records, openContactId)
            : undefined;
        return (
          <>
            <ClientsList
              busy={busy}
              onOpen={openClient}
              onOpenContact={openContact}
              records={records}
              submit={submit}
            />
            {openClientId !== undefined && (
              <ClientCard busy={busy} clientId={openClientId} onClose={closeDetail} records={records} submit={submit} />
            )}
            {openClientId === undefined && contactSelection !== undefined && (
              <ClientCard
                busy={busy}
                clientId={contactSelection.client.id}
                onClose={closeDetail}
                records={records}
                selectedContactId={contactSelection.contact.id}
                submit={submit}
              />
            )}
            {openClientId === undefined && openContactId !== undefined && contactSelection === undefined && (
              <ContactUnavailable onClose={closeDetail} />
            )}
          </>
        );
      }}
    </CrmStateGate>
  );
};

export const ClientsPage = () => (
  <CrmPage titleKey="crm.pages.clients.title">
    <ClientsContent />
  </CrmPage>
);

/** The Shell awaits this before it reveals the page, so the first render already has the records. */
export { preloadCrmRecords as preloadPage } from '../../../../crm/records.ts';
export default ClientsPage;
