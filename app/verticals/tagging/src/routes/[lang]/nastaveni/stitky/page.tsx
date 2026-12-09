import { pendingProposalMessage } from '../../../../tags/action-result.ts';
import {
  EmptyState,
  PageHeader,
  SidePanel,
  TagBadge,
  Toaster,
  dialogCloseLabel,
  paginationTranslations,
} from '@app/admin-ui';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Dialog } from '@techsio/ui-kit/molecules/dialog';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import { DataTable } from '@techsio/ui-kit/organisms/data-table';
import type { ColumnDef } from '@techsio/ui-kit/organisms/data-table';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import type { UseModernI18nReturn } from '@modern-js/plugin-i18n/runtime';
import { modulePagePreload } from '@app/shared-contracts/page-data';
import { useRouterState } from '@modern-js/plugin-tanstack/runtime';
import { Effect, Predicate, Schema } from 'effect';
import { useEffect, useState } from 'react';
import { applyTaggingCommand } from '../../../../tags/records-commands.ts';
import { subjectsWithTag } from '../../../../tags/tag-records.ts';
import { loadSubjectNames } from '../../../../api/subject-names.ts';
import type { SubjectNames } from '../../../../api/subject-names.ts';
import { runTagEffect } from '../../../../tags/run-tag-effect.ts';
import {
  preloadTagCatalog,
  refreshTagCatalog,
  tagCatalogStatusOf,
  useTagCatalogSnapshot,
} from '../../../../tags/tag-catalog.ts';
import { tagColorClass } from '../../../../tags/tag-colors.ts';
import { TagI18n } from '../../../../tags/tag-i18n.tsx';
import { subjectKindValues } from '../../../../../shared/apis/records.ts';
import type { SubjectId, SubjectKind, TagId, TagWithCounts } from '../../../../../shared/apis/records.ts';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';
import { TagCreatePanel } from './tag-create-panel.tsx';
import { TagEditPanel } from './tag-edit-panel.tsx';

type Translate = UseModernI18nReturn['t'];

const noTags: TagWithCounts[] = [];
const newTagKey = 'tagging.tags.new';
const searchKey = 'tagging.tags.table.search';
const resizeKey = 'tagging.sidePanel.resize';

/** The kinds a tag applies to, in the canonical order. */
const kindsOf = (tag: TagWithCounts) => {
  const applies = new Set(tag.subjectKinds);
  return subjectKindValues.filter((kind) => applies.has(kind));
};

const CancelButton = ({ onClick }: { onClick: () => void }) => {
  const { t } = useModernI18n();
  return (
    <Button appearance="outline" onClick={() => onClick()} severity="secondary">
      {t('tagging.tags.form.cancel')}
    </Button>
  );
};

type DeleteError = Effect.Error<ReturnType<typeof applyTaggingCommand>>;
const DeleteFailureSchema = Schema.Literals(['conflict', 'failure', 'forbidden']);
type DeleteFailure = typeof DeleteFailureSchema.Type;

/**
 * What a failed delete means. A tag the owner no longer has, or a delete it already committed, is gone, so the
 * dialog reports it as deleted. A refusal and a concurrent change each get their own message; anything else is a
 * plain failure the user may retry.
 */
const deleteOutcomeOf = (error: DeleteError): DeleteFailure | 'gone' => {
  if (
    Predicate.isTagged(error, 'DeleteTagActionAlreadyCommittedProblem') ||
    (Predicate.isTagged(error, 'DeleteTagActionNotFoundProblem') && error.code === 'tagging_not_found')
  ) {
    return 'gone';
  }
  if (Predicate.isTagged(error, 'DeleteTagActionForbiddenProblem')) {
    return 'forbidden';
  }
  return Predicate.isTagged(error, 'DeleteTagActionConflictProblem') ? 'conflict' : 'failure';
};

const DeleteTagDialog = ({
  onClose,
  onDeleted,
  onRefresh,
  tag,
}: {
  onClose: () => void;
  onDeleted: () => void;
  /** Re-reads the table after a failed delete, so its counts show what the owner holds now. */
  onRefresh: () => void;
  tag: TagWithCounts;
}) => {
  const { t } = useModernI18n();
  const toaster = useToast();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<DeleteFailure | null>(null);
  const [pendingMessage, setPendingMessage] = useState<string | null>(null);

  const confirm = () => {
    setBusy(true);
    setFailure(null);
    runTagEffect(applyTaggingCommand({ _tag: 'DeleteTag', id: tag.id }), {
      onFailure: (error) => {
        setBusy(false);
        setPendingMessage(pendingProposalMessage(error) ?? null);
        const outcome = deleteOutcomeOf(error);
        if (outcome === 'gone') {
          toaster.create({ title: t('tagging.tags.delete.alreadyDeleted'), type: 'info' });
          onDeleted();
          onClose();
          return;
        }
        setFailure(outcome);
        onRefresh();
      },
      onSuccess: () => {
        setBusy(false);
        toaster.create({ title: t('tagging.tags.deleted'), type: 'success' });
        onDeleted();
        onClose();
      },
    });
  };

  return (
    <Dialog
      actions={
        <>
          <CancelButton onClick={onClose} />
          <Button
            isLoading={busy}
            loadingText={t('tagging.tags.delete.busy')}
            onClick={() => confirm()}
            severity="danger"
          >
            {t('tagging.tags.delete.submit')}
          </Button>
        </>
      }
      closeLabel={dialogCloseLabel}
      customTrigger
      description={t('tagging.tags.delete.description')}
      onOpenChange={(details) => {
        if (!details.open) {
          onClose();
        }
      }}
      open
      role="alertdialog"
      size="sm"
      title={t('tagging.tags.delete.title', { name: tag.name })}
    >
      {failure !== null && (
        <div className="py-200">
          <StatusText showIcon status="error">
            {pendingMessage ?? t(`tagging.tags.delete.${failure}`)}
          </StatusText>
        </div>
      )}
    </Dialog>
  );
};

type KindState =
  | { readonly status: 'loading' }
  | { readonly status: 'error' }
  | { readonly ids: readonly SubjectId[]; readonly names: SubjectNames; readonly status: 'ready' };

const unknownNameKey = (kind: SubjectKind) =>
  kind === 'customer' ? 'tagging.tags.assigned.unknownCustomer' : 'tagging.tags.assigned.unknown';

/** Rows of one expanded kind: human names, with a muted fallback for ids that have no readable record. */
const KindRows = ({ kind, state }: { kind: SubjectKind; state: KindState }) => {
  const { t } = useModernI18n();
  if (state.status === 'loading') {
    return <p className="text-fg-secondary text-sm">{t('tagging.tags.assigned.loading')}</p>;
  }
  if (state.status === 'error') {
    return (
      <StatusText showIcon status="error">
        {t('tagging.tags.assigned.failed')}
      </StatusText>
    );
  }
  if (state.ids.length === 0) {
    return <p className="text-fg-secondary text-sm">{t('tagging.tags.assigned.empty')}</p>;
  }
  return (
    <ul className="flex flex-col gap-50">
      {state.ids.map((id) => {
        const name = state.names.get(id);
        return (
          <li className="text-sm" key={id}>
            {name ?? <span className="text-fg-secondary">{t(unknownNameKey(kind))}</span>}
          </li>
        );
      })}
    </ul>
  );
};

/** One kind of the drill-down. Its subject ids and names load the first time it expands. */
const KindSection = ({ kind, tagId, total }: { kind: SubjectKind; tagId: TagId; total: number }) => {
  const { t } = useModernI18n();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<KindState>({ status: 'loading' });

  useEffect(() => {
    let active = true;
    if (open) {
      runTagEffect(
        subjectsWithTag(kind, tagId).pipe(
          Effect.flatMap((ids) => loadSubjectNames(kind, ids).pipe(Effect.map((names) => ({ ids, names })))),
        ),
        {
          onFailure: () => {
            if (active) {
              setState({ status: 'error' });
            }
          },
          onSuccess: ({ ids, names }) => {
            if (active) {
              setState({ ids, names, status: 'ready' });
            }
          },
        },
      );
    }
    return () => {
      active = false;
    };
  }, [kind, open, tagId]);

  // The rows load on the first expand; the loading state is set here, not inside the effect.
  const toggle = () => {
    if (!open) {
      setState({ status: 'loading' });
    }
    setOpen(!open);
  };

  return (
    <section className="flex flex-col gap-100">
      <Button
        aria-expanded={open}
        className="flex text-left font-semibold text-sm"
        composition
        onClick={() => toggle()}
        size="current"
        type="button"
        unstyled
      >
        <span className="flex w-full items-center justify-between gap-100">
          <span className="flex items-center gap-100">
            <span aria-hidden className={open ? 'token-icon-accordion-chevron' : 'token-icon-breadcrumb-separator'} />
            {t(`tagging.kinds.${kind}`)}
          </span>
          <span className="tabular-nums">{total}</span>
        </span>
      </Button>
      {open && <KindRows kind={kind} state={state} />}
    </section>
  );
};

const TagAssignmentsDialog = ({ onClose, tag }: { onClose: () => void; tag: TagWithCounts }) => {
  const { t } = useModernI18n();
  return (
    <SidePanel
      actions={<CancelButton onClick={onClose} />}
      description={t('tagging.tags.assigned.description')}
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
      open
      resizeLabel={t(resizeKey)}
      size="md"
      title={t('tagging.tags.assigned.title', { name: tag.name })}
    >
      <div className="flex flex-col gap-200 py-200">
        {kindsOf(tag).map((kind) => (
          <KindSection key={kind} kind={kind} tagId={tag.id} total={tag.counts[kind] ?? 0} />
        ))}
      </div>
    </SidePanel>
  );
};

const tagColumns = (t: Translate): ColumnDef<TagWithCounts>[] => [
  {
    accessorKey: 'name',
    cell: (info) => <TagBadge colorClass={tagColorClass[info.row.original.color]} name={info.row.original.name} />,
    header: t('tagging.tags.table.name'),
    meta: { width: 240 },
  },
  {
    accessorFn: (row) => row.description ?? '',
    cell: (info) => {
      const value = info.getValue<string>();
      return value === '' ? '—' : <span className="text-fg-secondary">{value}</span>;
    },
    header: t('tagging.tags.table.description'),
    id: 'description',
    meta: { width: 320 },
  },
  {
    cell: (info) => {
      const { counts, subjectKinds } = info.row.original;
      return (
        <span className="flex flex-wrap gap-50">
          {subjectKinds.flatMap((kind) => {
            const count = counts[kind] ?? 0;
            if (count === 0) {
              return [];
            }
            const kindLabel = t(`tagging.kinds.${kind}`);
            return [
              <Badge appearance="outline" key={kind} severity="neutral" size="sm">
                {`${kindLabel} ${count}`}
              </Badge>,
            ];
          })}
        </span>
      );
    },
    enableSorting: false,
    header: t('tagging.tags.table.appliesTo'),
    id: 'appliesTo',
    meta: { width: 360 },
  },
];

const TagsPageContent = () => {
  const { t } = useModernI18n();
  // The Shell preloads the shared catalog before it reveals the page, so the rows are here in the first render.
  const catalog = useTagCatalogSnapshot(true);
  const status = tagCatalogStatusOf(catalog);
  const [globalFilter, setGlobalFilter] = useState('');
  const [editor, setEditor] = useState<{ readonly tag: TagWithCounts | null } | null>(null);
  const [removing, setRemoving] = useState<TagWithCounts | null>(null);
  const [inspecting, setInspecting] = useState<TagWithCounts | null>(null);

  // A refresh keeps the rows on screen; only a failed read without rows shows the loading state while it retries.
  const reload = refreshTagCatalog;
  const tags = catalog.state === 'ready' ? catalog.value : noTags;
  // The Popis column only earns its width when at least one tag has a description.
  const hasDescriptions = tags.some((tag) => (tag.description ?? '') !== '');
  const columns = tagColumns(t).filter((column) => hasDescriptions || column.id !== 'description');

  return (
    <>
      <UltramodernRouteHead />
      <PageHeader
        actions={
          <Button icon="icon-[mdi--plus]" onClick={() => setEditor({ tag: null })} severity="primary" size="sm">
            {t(newTagKey)}
          </Button>
        }
        description={t('tagging.pages.records.description')}
        title={t('tagging.pages.records.title')}
      />
      <DataTable
        columns={columns}
        data={tags}
        enableGlobalFilter
        enablePagination
        enableSorting
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.original.name}
        globalFilter={globalFilter}
        loading={status === 'loading'}
        loadingRowCount={6}
        maxHeight="calc(100dvh - 15rem)"
        onGlobalFilterChange={(next) => setGlobalFilter(next)}
        onRowClick={(row) => setInspecting(row.original)}
        pageSizeOptions={[50, 100, 200]}
        paginationProps={{ translations: paginationTranslations }}
        renderEmpty={() => {
          if (status === 'forbidden') {
            return <EmptyState title={t('tagging.pages.records.forbidden')} />;
          }
          if (status === 'error') {
            return (
              <EmptyState
                action={
                  <Button appearance="outline" onClick={() => reload()} severity="secondary" size="sm">
                    {t('tagging.tags.retry')}
                  </Button>
                }
                title={t('tagging.pages.records.unavailable')}
              />
            );
          }
          if (globalFilter !== '') {
            return (
              <EmptyState
                action={
                  <Button appearance="outline" onClick={() => setGlobalFilter('')} severity="secondary" size="sm">
                    {t('tagging.tags.table.clearSearch')}
                  </Button>
                }
                title={t('tagging.tags.table.noResults')}
              />
            );
          }
          return (
            <EmptyState
              action={
                <Button
                  appearance="outline"
                  icon="icon-[mdi--plus]"
                  onClick={() => setEditor({ tag: null })}
                  severity="secondary"
                  size="sm"
                >
                  {t(newTagKey)}
                </Button>
              }
              description={t('tagging.tags.table.emptyDescription')}
              title={t('tagging.tags.table.empty')}
            />
          );
        }}
        rowActions={[
          {
            icon: 'icon-[mdi--pencil-outline]',
            id: 'edit',
            label: t('tagging.tags.edit'),
            onAction: (row) => setEditor({ tag: row.original }),
          },
          {
            icon: 'icon-[mdi--trash-can-outline]',
            id: 'delete',
            label: t('tagging.tags.delete.submit'),
            onAction: (row) => setRemoving(row.original),
            severity: 'danger',
          },
        ]}
        size="sm"
        stickyHeader
        tableLayout="fixed"
        translations={{
          actionsLabel: t('tagging.tags.table.actions'),
          clearSearchLabel: t('tagging.tags.table.clearSearch'),
          loadingLabel: t('tagging.tags.table.loadingLabel'),
          pageSizeLabel: t('tagging.tags.table.pageSize'),
          rangeLabel: ({ end, start, total }) => t('tagging.tags.table.range', { end, start, total }),
          searchButtonLabel: t(searchKey),
          searchLabel: t('tagging.tags.table.searchLabel'),
          searchPlaceholder: t(searchKey),
        }}
      />
      {editor !== null && editor.tag === null && <TagCreatePanel onClose={() => setEditor(null)} />}
      {editor !== null && editor.tag !== null && (
        <TagEditPanel
          onClose={() => setEditor(null)}
          tag={tags.find(({ id }) => id === editor.tag?.id) ?? editor.tag}
        />
      )}
      {removing !== null && (
        <DeleteTagDialog
          onClose={() => setRemoving(null)}
          onDeleted={() => reload()}
          onRefresh={() => reload()}
          tag={removing}
        />
      )}
      {inspecting !== null && <TagAssignmentsDialog onClose={() => setInspecting(null)} tag={inspecting} />}
      <Toaster />
    </>
  );
};

export const RecordsPage = () => {
  const location = useRouterState({ select: (state) => state.location.href });
  return (
    <TagI18n>
      <TagsPageContent key={location} />
    </TagI18n>
  );
};

/** The Shell awaits this before it reveals the page, so the table renders the tags in its first commit. */
export const preloadPage = modulePagePreload(() => preloadTagCatalog);
export default RecordsPage;
