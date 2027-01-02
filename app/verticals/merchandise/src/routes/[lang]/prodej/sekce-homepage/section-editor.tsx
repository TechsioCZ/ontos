// The editor of one homepage section, new or stored. Typing changes only the draft; Uložit sends it.
import {
  SaveBar,
  SectionCard,
  SidePanel,
  UnsavedChangesDialog,
  requiredLabelFor,
  saveLabelsFor,
  useRecordDraft,
  useUnsavedChangesGuard,
} from '@app/admin-ui';
import type { RecordDraft } from '@app/admin-ui';
import type { HomepageSection } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type { HomepageSectionVariantSummary } from '@app/merchandise-storefront-contracts/homepage-sections/management';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useBlocker } from '@modern-js/plugin-tanstack/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Predicate } from 'effect';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { fieldVerdict } from '../../provoz/produkty/product-form-validation.ts';
import { AutomaticRules } from './automatic-rules.tsx';
import { ManualItems } from './manual-items.tsx';
import { NEW_SECTION, SECTION_TIME_ZONE, draftOf, draftValid, sectionErrors } from './section-draft.ts';
import type { SectionDraft, SectionErrors } from './section-draft.ts';
import { SectionForm, sectionFields, useSectionForm } from './section-form.ts';
import { SectionPreview } from './section-preview.tsx';
import { domainChoices, useSectionText } from './section-text.ts';
import { saveSection } from './sections-api.ts';
import type { CommandFailure } from './sections-api.ts';

const modes = ['manual', 'automatic', 'combined'] as const;

const SectionFields = ({
  record,
  stored,
}: {
  readonly record: RecordDraft<SectionDraft>;
  readonly stored: readonly HomepageSectionVariantSummary[];
}) => {
  const { language } = useModernI18n();
  const k = useSectionText();
  const { draft, setDraft, status } = record;
  useSectionForm(record);
  // A form nobody has typed into yet names no mistakes.
  const errors: SectionErrors = status === 'idle' ? {} : sectionErrors(draft);
  const errorText = (field: keyof SectionErrors) => {
    const error = errors[field];
    return error === undefined ? undefined : k(`editor.errors.${error}`);
  };
  const verdict = (field: keyof SectionErrors) => fieldVerdict(errors[field] !== undefined, errorText(field));
  return (
    <>
      <SectionCard title={k('editor.display')}>
        <sectionFields.name
          id="homepage-section-name"
          label={k('editor.name')}
          maxLength={120}
          required
          requiredLabel={requiredLabelFor(language)}
          {...verdict('name')}
        />
        <sectionFields.active>{k('editor.active')}</sectionFields.active>
        <sectionFields.domains
          className="flex flex-wrap gap-200"
          items={domainChoices(k, draft.domains)}
          legend={k('editor.domains')}
          legendClassName="font-medium text-sm"
        />
        {errors.domains !== undefined && (
          <StatusText showIcon size="sm" status="error">
            {errorText('domains')}
          </StatusText>
        )}
        <div className="grid grid-cols-1 gap-200 sm:grid-cols-2">
          <sectionFields.maximumCards
            helpText={k('editor.maximumCardsHint')}
            id="homepage-section-maximum-cards"
            inputMode="numeric"
            label={k('editor.maximumCards')}
            {...verdict('maximumCards')}
          />
          <sectionFields.minimumStock
            helpText={k('editor.minimumStockHint')}
            id="homepage-section-minimum-stock"
            inputMode="decimal"
            label={k('editor.minimumStock')}
            {...verdict('minimumStock')}
          />
          <sectionFields.validFromText
            id="homepage-section-valid-from"
            label={k('editor.validFrom')}
            type="datetime-local"
            {...verdict('validFromText')}
          />
          <sectionFields.validUntilText
            id="homepage-section-valid-until"
            label={k('editor.validUntil')}
            type="datetime-local"
            {...verdict('validUntilText')}
          />
        </div>
        <p className="text-fg-secondary text-sm">{k('editor.validityHint', { zone: SECTION_TIME_ZONE })}</p>
        <sectionFields.mode
          id="homepage-section-mode"
          items={modes.map((value) => ({ label: k(`modes.${value}`), value }))}
          label={k('editor.mode')}
        />
      </SectionCard>
      {draft.mode !== 'automatic' && (
        <ManualItems
          draft={draft}
          error={errorText('items')}
          setItems={(update) => setDraft((current) => ({ ...current, items: update(current.items) }))}
          stored={stored}
        />
      )}
      {draft.mode !== 'manual' && (
        <AutomaticRules categoryIds={record.confirmed.categoryIds} draft={draft} errors={errors} setDraft={setDraft} />
      )}
    </>
  );
};

export interface SectionEditorProps {
  /** Why the last command was refused. */
  readonly failure: CommandFailure | undefined;
  readonly onClose: () => void;
  /** A new section was created. */
  readonly onCreated: () => void;
  readonly onFailure: (failure: CommandFailure) => void;
  /** The stored section changed: the page reads the sections again. */
  readonly onReload: () => void;
  /** Absent for a new section. */
  readonly section: HomepageSection | undefined;
  readonly variants: readonly HomepageSectionVariantSummary[];
}

export const SectionEditor = ({
  failure,
  onClose,
  onCreated,
  onFailure,
  onReload,
  section,
  variants,
}: SectionEditorProps) => {
  const { language, t } = useModernI18n();
  const k = useSectionText();
  const labels = saveLabelsFor(language);
  const record = useRecordDraft<SectionDraft, never>({
    isValid: draftValid,
    refresh: Effect.sync(onReload),
    revision: section?.revision ?? 0,
    runtime: browserRuntime,
    save: (draft, expectedRevision, confirmed) =>
      saveSection({ confirmed, draft, expectedRevision, onFailure, sectionId: section?.id }).pipe(
        Effect.tap((end) =>
          Effect.sync(() => {
            if (end === 'saved') {
              onCreated();
            } else if (Predicate.isNumber(end)) {
              onReload();
            }
          }),
        ),
      ),
    server: section === undefined ? NEW_SECTION : draftOf(section),
  });
  const handleReloadLatest = record.reloadLatest;
  const handleSave = record.save;
  const blocker = useBlocker({ enableBeforeUnload: false, shouldBlockFn: () => record.dirty, withResolver: true });
  const guard = useUnsavedChangesGuard({ draft: record, navigation: blocker, onDiscard: record.discard });
  return (
    <>
      <SidePanel
        actions={
          <>
            <Button appearance="outline" onClick={() => guard.request(onClose)} severity="secondary">
              {k('close')}
            </Button>
            <SaveBar
              error={failure === undefined ? undefined : k(`failures.${failure}`)}
              labels={labels}
              onReloadLatest={handleReloadLatest}
              onSave={handleSave}
              status={record.status}
            />
          </>
        }
        closeLabel={k('close')}
        guard={guard}
        onOpenChange={(open) => {
          if (!open) {
            onClose();
          }
        }}
        open
        resizeLabel={t('merchandise.sidePanel.resize')}
        size="lg"
        title={section?.settings.name ?? k('editor.create')}
      >
        <SectionForm draft={record.draft}>
          <SectionFields record={record} stored={variants} />
        </SectionForm>
        {section !== undefined && <SectionPreview section={section} />}
      </SidePanel>
      <UnsavedChangesDialog labels={labels} prompt={guard.prompt} />
    </>
  );
};
