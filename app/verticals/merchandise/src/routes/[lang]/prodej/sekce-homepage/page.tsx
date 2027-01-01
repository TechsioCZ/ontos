import { EmptyState, PageHeader, SidePanel } from '@app/admin-ui';
import type { HomepageSection } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type {
  HomepageSectionsResponse,
  ManageHomepageSectionsCommand,
} from '@app/merchandise-storefront-contracts/homepage-sections/management';
import type { ModulePageProps } from '@app/shared-contracts/page-data';
import { FederatedI18nBoundary, useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Skeleton } from '@techsio/ui-kit/atoms/skeleton';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect } from 'effect';
import { useState } from 'react';
import csResource from '../../../../../locales/cs/merchandise.json';
import enResource from '../../../../../locales/en/merchandise.json';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';
import { LiveShopConfirm } from '../../provoz/produkty/live-shop-confirm.tsx';
import { moved } from './section-draft.ts';
import { SectionEditor } from './section-editor.tsx';
import { SectionPreview } from './section-preview.tsx';
import { useSectionText } from './section-text.ts';
import { readSections, sendCommand, useRead } from './sections-api.ts';
import type { CommandFailure } from './sections-api.ts';
import { SectionsTable } from './sections-table.tsx';

const merchandiseI18nResources = { cs: { merchandise: csResource }, en: { merchandise: enResource } };
/** Leaves room for what `copyName` adds within the 120 characters of a name. */
const COPIED_NAME_LENGTH = 110;

/** The panel or question open over the list. */
type Open =
  | { readonly kind: 'create' }
  | { readonly kind: 'delete' | 'edit' | 'preview'; readonly sectionId: HomepageSection['id'] };

const target = ({ id, revision }: HomepageSection) => ({ expectedRevision: revision, sectionId: id });

const selectedOf = (open: Open | undefined, sections: readonly HomepageSection[]) =>
  open === undefined || open.kind === 'create' ? undefined : sections.find(({ id }) => id === open.sectionId);

/** A stored section that is gone from the list has nothing to edit. */
const editorOpen = (open: Open | undefined, selected: HomepageSection | undefined): boolean =>
  open?.kind === 'create' || (open?.kind === 'edit' && selected !== undefined);

const PreviewPanel = ({ onClose, section }: { readonly onClose: () => void; readonly section: HomepageSection }) => {
  const { t } = useModernI18n();
  const k = useSectionText();
  return (
    <SidePanel
      closeLabel={k('close')}
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
      open
      resizeLabel={t('merchandise.sidePanel.resize')}
      size="lg"
      title={section.settings.name}
    >
      <SectionPreview section={section} />
    </SidePanel>
  );
};

/** The commands of the list, one at a time, and why the last one of the page was refused. */
const useSectionCommands = (onReload: () => void) => {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<CommandFailure>();
  /** A refused command was prepared from what the page shows, so the page reads the sections again. */
  const refused = (reason: CommandFailure) => {
    setFailure(reason);
    onReload();
  };
  const changed = () => {
    setFailure(undefined);
    onReload();
  };
  const run = (command: ManageHomepageSectionsCommand) => {
    setBusy(true);
    browserRuntime.runFork(
      sendCommand(command).pipe(
        Effect.match({ onFailure: refused, onSuccess: changed }),
        Effect.ensuring(Effect.sync(() => setBusy(false))),
      ),
    );
  };
  return { busy, changed, clear: () => setFailure(undefined), failure, refused, run };
};

const HomepageSections = ({
  onCloseCreate,
  onReload,
  open,
  reading,
  response: { canManage, sections, variants },
  setOpen,
}: {
  readonly onCloseCreate: () => void;
  readonly onReload: () => void;
  readonly open: Open | undefined;
  /** The list is read again: until it lands, a command would be prepared from the old one. */
  readonly reading: boolean;
  readonly response: HomepageSectionsResponse;
  readonly setOpen: (open: Open | undefined) => void;
}) => {
  const k = useSectionText();
  const { busy, changed, clear, failure, refused, run } = useSectionCommands(onReload);
  const close = () => setOpen(undefined);
  const selected = selectedOf(open, sections);
  return (
    <>
      {failure !== undefined && (
        <StatusText aria-live="polite" showIcon status={failure === 'proposed' ? 'default' : 'error'}>
          {k(`failures.${failure}`)}
        </StatusText>
      )}
      {sections.length === 0 ? (
        <EmptyState description={k('emptyHint')} title={k('empty')} />
      ) : (
        <SectionsTable
          busy={busy || reading}
          canManage={canManage}
          onDelete={({ id }) => setOpen({ kind: 'delete', sectionId: id })}
          onDuplicate={(section) =>
            run({
              _tag: 'DuplicateHomepageSection',
              ...target(section),
              name: k('copyName', { name: section.settings.name.slice(0, COPIED_NAME_LENGTH).trim() }),
            })
          }
          onEdit={({ id }) => {
            clear();
            setOpen({ kind: 'edit', sectionId: id });
          }}
          onMove={(from, to) =>
            run({
              _tag: 'ReorderHomepageSections',
              sectionIds: moved(
                sections.map(({ id }) => id),
                from,
                to,
              ),
            })
          }
          onPreview={({ id }) => setOpen({ kind: 'preview', sectionId: id })}
          onToggle={(section) =>
            run({
              _tag: section.active ? 'DeactivateHomepageSection' : 'ActivateHomepageSection',
              ...target(section),
            })
          }
          sections={sections}
        />
      )}
      {canManage && editorOpen(open, selected) && (
        <SectionEditor
          failure={failure}
          key={selected?.id ?? 'create'}
          onClose={close}
          onCreated={() => {
            clear();
            onCloseCreate();
          }}
          onFailure={refused}
          onReload={changed}
          section={selected}
          variants={variants}
        />
      )}
      {open?.kind === 'preview' && selected !== undefined && <PreviewPanel onClose={close} section={selected} />}
      <LiveShopConfirm
        confirmLabel={k('delete.confirm')}
        description={k('delete.description')}
        destructive
        onCancel={close}
        onConfirm={() => {
          close();
          if (selected !== undefined) {
            run({ _tag: 'DeleteHomepageSection', ...target(selected) });
          }
        }}
        open={open?.kind === 'delete' && selected !== undefined}
        title={k('delete.title', { name: selected?.settings.name ?? '' })}
      />
    </>
  );
};

const HomepageSectionsRoute = () => {
  const k = useSectionText();
  const { answer, held, reading, reload } = useRead(readSections);
  const [open, setOpen] = useState<Open>();
  return (
    <main className="flex w-full min-w-0 flex-col gap-250">
      <UltramodernRouteHead />
      <PageHeader
        actions={
          held?.canManage === true && (
            <Button onClick={() => setOpen({ kind: 'create' })} severity="primary" type="button">
              {k('create')}
            </Button>
          )
        }
        description={k('description')}
        title={k('title')}
      />
      {answer === undefined && (
        <div aria-busy="true" aria-live="polite">
          <span className="sr-only">{k('loading')}</span>
          <Skeleton.Text noOfLines={4} />
        </div>
      )}
      {answer?.status === 'error' && (
        <EmptyState
          action={
            <Button appearance="outline" onClick={reload} severity="secondary" type="button">
              {k('retry')}
            </Button>
          }
          title={k('loadFailed')}
        />
      )}
      {held !== undefined && (
        <HomepageSections
          onCloseCreate={() => {
            setOpen(undefined);
            reload();
          }}
          onReload={reload}
          open={open}
          reading={reading}
          response={held}
          setOpen={setOpen}
        />
      )}
    </main>
  );
};

export const HomepageSectionsPage = (_props: Partial<ModulePageProps>) => (
  <FederatedI18nBoundary
    defaultNamespace="merchandise"
    fallbackLanguage="en"
    resources={merchandiseI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <HomepageSectionsRoute />
  </FederatedI18nBoundary>
);

export default HomepageSectionsPage;
