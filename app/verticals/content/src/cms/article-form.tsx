import { FormInput, FormTextarea } from '@app/admin-ui/form-controls';
import { SelectTemplate } from '@app/admin-ui/select-template';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { ArticleBodyEditor } from './article-body-editor.tsx';
import { editorKey } from './article-copy.ts';
import { ARTICLE_SLUG_MAX_LENGTH, articleDraftIssues } from './article-model.ts';
import type { ArticleDraft, ArticleDraftIssue } from './article-model.ts';

/** The error state of a field: its messages, or nothing for a field without an issue. */
const invalidProps = (messages: string) =>
  messages === '' ? {} : { helpText: messages, validateStatus: 'error' as const };

interface IssueText {
  readonly issuesFor: (field: string) => string;
}

const HeadFields = ({
  draft,
  issuesFor,
  language,
  languages,
  onDraftChange,
  onLanguageChange,
  onSlugBlur,
  pages,
  slugIssue,
}: IssueText & {
  readonly draft: ArticleDraft;
  readonly language: string;
  readonly languages: readonly string[];
  readonly onDraftChange: (next: ArticleDraft) => void;
  readonly onLanguageChange: (next: string) => void;
  readonly onSlugBlur: () => void;
  readonly pages: boolean;
  readonly slugIssue: string;
}) => {
  const { t } = useModernI18n();
  const slugIssues = issuesFor('slug') || slugIssue;
  return (
    <section className="flex flex-col gap-200">
      <div className="grid grid-cols-1 gap-200 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <FormInput
          id="article-title"
          label={t(editorKey('fields.title'))}
          onChange={(event) => onDraftChange({ ...draft, title: event.target.value })}
          placeholder={t(editorKey('placeholders.title'))}
          required
          value={draft.title}
          {...invalidProps(issuesFor('title'))}
        />
        <SelectTemplate
          items={languages.map((value) => ({ label: t(`content.languages.${value}`, { defaultValue: value }), value }))}
          label={t(pages ? 'content.pages.articleEditor.metadata.language' : editorKey('language'))}
          name="article-language"
          onValueChange={(details) => {
            const [next = language] = details.value;
            onLanguageChange(next);
          }}
          value={[language]}
        />
      </div>
      <FormInput
        helpText={
          slugIssues === ''
            ? t(pages ? 'content.pages.system.slugHelp' : editorKey('help.slug'), {
                language,
                slug: draft.slug.trim() || '...',
              })
            : slugIssues
        }
        id="article-slug"
        label={t(pages ? 'content.pages.system.slug' : editorKey('fields.slug'))}
        maxLength={ARTICLE_SLUG_MAX_LENGTH}
        onBlur={onSlugBlur}
        onChange={(event) => onDraftChange({ ...draft, slug: event.target.value })}
        placeholder={t(editorKey('placeholders.slug'))}
        required
        value={draft.slug}
        {...(slugIssues === '' ? {} : { validateStatus: 'error' as const })}
      />
      {!pages && (
        <>
          <ArticleBodyEditor
            blocks={[draft.perex]}
            compact
            key={language}
            label={t(editorKey('fields.perex'))}
            onChange={([first]) =>
              onDraftChange({ ...draft, perex: first?.type === 'paragraph' ? first : { ...draft.perex, spans: [] } })
            }
          />
          {issuesFor('perex') && <p role="alert">{issuesFor('perex')}</p>}
        </>
      )}
    </section>
  );
};

const SeoFields = ({
  draft,
  issuesFor,
  onDraftChange,
}: IssueText & {
  readonly draft: ArticleDraft;
  readonly onDraftChange: (next: ArticleDraft) => void;
}) => {
  const { t } = useModernI18n();
  return (
    <section className="flex flex-col gap-200">
      <h2 className="font-semibold text-md">{t(editorKey('seoHeading'))}</h2>
      <div className="flex flex-col gap-200">
        <FormInput
          id="article-seo-title"
          label={t(editorKey('fields.seoTitle'))}
          onChange={(event) => onDraftChange({ ...draft, seoTitle: event.target.value })}
          placeholder={t(editorKey('placeholders.seoTitle'))}
          value={draft.seoTitle}
          {...invalidProps(issuesFor('seoTitle'))}
        />
        <FormTextarea
          id="article-seo-description"
          label={t(editorKey('fields.seoDescription'))}
          onChange={(event) => onDraftChange({ ...draft, seoDescription: event.target.value })}
          placeholder={t(editorKey('placeholders.seoDescription'))}
          rows={2}
          value={draft.seoDescription}
          {...invalidProps(issuesFor('seoDescription'))}
        />
      </div>
    </section>
  );
};

export interface ArticleFormProps {
  readonly draft: ArticleDraft;
  /** Whether the staff already tried to save: before that, a field is not shown as wrong. */
  readonly issuesShown: boolean;
  readonly language: string;
  readonly languages: readonly string[];
  readonly onDraftChange: (next: ArticleDraft) => void;
  readonly onLanguageChange: (next: string) => void;
  readonly onSlugBlur: () => void;
  readonly pages: boolean;
  readonly slugIssue: string;
}

/** The article's title, address, perex, body and search texts in one language. */
export const ArticleForm = ({ draft, issuesShown, onDraftChange: handleDraftChange, ...rest }: ArticleFormProps) => {
  const { t } = useModernI18n();
  const issues: readonly ArticleDraftIssue[] = issuesShown ? articleDraftIssues(draft, rest.pages) : [];
  const issuesFor = (field: string): string =>
    issues.flatMap((issue) => (issue.field === field ? [t(editorKey(`validation.${issue.code}`))] : [])).join(' ');
  return (
    <div className="flex min-w-0 flex-col gap-400 lg:col-span-2">
      <HeadFields draft={draft} issuesFor={issuesFor} onDraftChange={handleDraftChange} {...rest} />
      <section className="flex flex-col gap-200">
        <h2 className="font-semibold text-md">
          {t(rest.pages ? 'content.pages.system.body' : editorKey('body.title'))}
        </h2>
        <ArticleBodyEditor
          blocks={draft.body}
          key={rest.language}
          label={t(rest.pages ? 'content.pages.system.body' : editorKey('body.title'))}
          onChange={(body) => handleDraftChange({ ...draft, body })}
        />
        {draft.body.map(
          (block) =>
            issuesFor(block.blockId) && (
              <p key={block.blockId} role="alert">
                {issuesFor(block.blockId)}
              </p>
            ),
        )}
      </section>
      <SeoFields draft={draft} issuesFor={issuesFor} onDraftChange={handleDraftChange} />
    </div>
  );
};
