import { FormInput, FormTextarea } from '@app/admin-ui/form-controls';
import { SelectTemplate } from '@app/admin-ui/select-template';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Option, Schema } from 'effect';

import { editorKey } from './article-copy.ts';
import {
  ARTICLE_SLUG_MAX_LENGTH,
  ArticleHeadingLevelSchema,
  articleDraftIssues,
  articleHeadingLevels,
} from './article-model.ts';
import type { ArticleBodyBlock, ArticleDraft, ArticleDraftIssue } from './article-model.ts';

const NewBlockKindSchema = Schema.Literals(['heading', 'paragraph', 'bulletList']);
type NewBlockKind = typeof NewBlockKindSchema.Type;

const NEW_BLOCKS = {
  bulletList: {
    copy: 'body.addBulletList',
    make: (id: string): ArticleBodyBlock => ({ id, items: [''], kind: 'bulletList', original: null }),
  },
  heading: {
    copy: 'body.addHeading',
    make: (id: string): ArticleBodyBlock => ({ id, kind: 'heading', level: 2, original: null, text: '' }),
  },
  paragraph: {
    copy: 'body.addParagraph',
    make: (id: string): ArticleBodyBlock => ({ id, kind: 'paragraph', original: null, text: '' }),
  },
} as const;

const NEW_BLOCK_ORDER = NewBlockKindSchema.literals;

/** An id no block of the body has, for a block the staff add. */
const freshBlockId = (body: readonly ArticleBodyBlock[], kind: NewBlockKind): string => {
  const used = new Set(body.map((block) => block.id));
  const next = (index: number): string => (used.has(`${kind}-${index}`) ? next(index + 1) : `${kind}-${index}`);
  return next(body.length + 1);
};

/** The error state of a field: its messages, or nothing for a field without an issue. */
const invalidProps = (messages: string) =>
  messages === '' ? {} : { helpText: messages, validateStatus: 'error' as const };

interface IssueText {
  readonly issuesFor: (field: string) => string;
}

const AddBlockButtons = ({
  body,
  onChange,
}: {
  readonly body: readonly ArticleBodyBlock[];
  readonly onChange: (next: readonly ArticleBodyBlock[]) => void;
}) => {
  const { t } = useModernI18n();
  return (
    <div className="flex flex-wrap gap-100">
      {NEW_BLOCK_ORDER.map((kind) => (
        <Button
          appearance="ghost"
          key={kind}
          onClick={() => onChange([...body, NEW_BLOCKS[kind].make(freshBlockId(body, kind))])}
          severity="secondary"
          size="sm"
          type="button"
        >
          {t(editorKey(NEW_BLOCKS[kind].copy))}
        </Button>
      ))}
    </div>
  );
};

const HeadingBlockField = ({
  block,
  issues,
  onChange,
}: {
  readonly block: Extract<ArticleBodyBlock, { readonly kind: 'heading' }>;
  readonly issues: string;
  readonly onChange: (next: ArticleBodyBlock) => void;
}) => {
  const { t } = useModernI18n();
  const label = t(editorKey('body.headingLevelOption'), { level: String(block.level) });
  return (
    <>
      <SelectTemplate
        items={articleHeadingLevels.map((level) => ({
          label: t(editorKey('body.headingLevelOption'), { level: String(level) }),
          value: String(level),
        }))}
        label={t(editorKey('body.headingLevel'))}
        name={`heading-level-${block.id}`}
        onValueChange={(details) => {
          const level = Schema.decodeUnknownOption(ArticleHeadingLevelSchema)(Number(details.value[0]));
          if (Option.isSome(level)) {
            onChange({ ...block, level: level.value });
          }
        }}
        value={[String(block.level)]}
      />
      <FormInput
        id={`article-block-${block.id}`}
        label={label}
        onChange={(event) => onChange({ ...block, text: event.target.value })}
        placeholder={t(editorKey('body.headingPlaceholder'))}
        value={block.text}
        {...invalidProps(issues)}
      />
    </>
  );
};

const BodyBlockField = ({
  block,
  issues,
  onChange,
}: {
  readonly block: ArticleBodyBlock;
  readonly issues: string;
  readonly onChange: (next: ArticleBodyBlock) => void;
}) => {
  const { t } = useModernI18n();
  if (block.kind === 'preserved') {
    return <p className="text-fg-secondary text-sm">{t(editorKey('body.preserved'), { type: block.block.type })}</p>;
  }
  if (block.kind === 'heading') {
    return <HeadingBlockField block={block} issues={issues} onChange={onChange} />;
  }
  if (block.kind === 'paragraph') {
    return (
      <FormTextarea
        id={`article-block-${block.id}`}
        label={t(editorKey('body.paragraph'))}
        onChange={(event) => onChange({ ...block, text: event.target.value })}
        placeholder={t(editorKey('body.paragraphPlaceholder'))}
        rows={4}
        value={block.text}
        {...invalidProps(issues)}
      />
    );
  }
  return (
    <FormTextarea
      helpText={issues === '' ? t(editorKey('body.itemsHelp')) : issues}
      id={`article-block-${block.id}`}
      label={t(editorKey('body.bulletList'))}
      onChange={(event) => onChange({ ...block, items: event.target.value.split('\n') })}
      placeholder={t(editorKey('body.listPlaceholder'))}
      rows={3}
      value={block.items.join('\n')}
      {...(issues === '' ? {} : { validateStatus: 'error' as const })}
    />
  );
};

const BodyEditor = ({
  draft,
  issuesFor,
  onDraftChange,
}: IssueText & {
  readonly draft: ArticleDraft;
  readonly onDraftChange: (next: ArticleDraft) => void;
}) => {
  const { t } = useModernI18n();
  const setBody = (body: readonly ArticleBodyBlock[]) => onDraftChange({ ...draft, body });
  return (
    <section className="flex flex-col gap-200">
      <div className="flex flex-wrap items-center justify-between gap-100">
        <h2 className="font-semibold text-md">{t(editorKey('body.title'))}</h2>
        <AddBlockButtons body={draft.body} onChange={setBody} />
      </div>
      {draft.body.length === 0 ? (
        <p className="text-fg-secondary text-sm">{t(editorKey('body.empty'))}</p>
      ) : (
        <div className="flex flex-col gap-200">
          {draft.body.map((block) => (
            <div className="flex flex-col gap-100" key={block.id}>
              <BodyBlockField
                block={block}
                issues={issuesFor(block.id)}
                onChange={(next) => setBody(draft.body.map((item) => (item.id === block.id ? next : item)))}
              />
              <div>
                <Button
                  appearance="ghost"
                  onClick={() => setBody(draft.body.filter((item) => item.id !== block.id))}
                  severity="secondary"
                  size="sm"
                  type="button"
                >
                  {t(editorKey('body.remove'))}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};

const HeadFields = ({
  draft,
  issuesFor,
  language,
  languages,
  onDraftChange,
  onLanguageChange,
}: IssueText & {
  readonly draft: ArticleDraft;
  readonly language: string;
  readonly languages: readonly string[];
  readonly onDraftChange: (next: ArticleDraft) => void;
  readonly onLanguageChange: (next: string) => void;
}) => {
  const { t } = useModernI18n();
  const slugIssues = issuesFor('slug');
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
          label={t(editorKey('language'))}
          name="article-language"
          onValueChange={(details) => {
            const [next = language] = details.value;
            onLanguageChange(next);
          }}
          value={[language]}
        />
      </div>
      <FormInput
        helpText={slugIssues === '' ? t(editorKey('help.slug'), { slug: draft.slug.trim() || '...' }) : slugIssues}
        id="article-slug"
        label={t(editorKey('fields.slug'))}
        maxLength={ARTICLE_SLUG_MAX_LENGTH}
        onChange={(event) => onDraftChange({ ...draft, slug: event.target.value })}
        placeholder={t(editorKey('placeholders.slug'))}
        required
        value={draft.slug}
        {...(slugIssues === '' ? {} : { validateStatus: 'error' as const })}
      />
      <FormTextarea
        id="article-perex"
        label={t(editorKey('fields.perex'))}
        onChange={(event) => onDraftChange({ ...draft, perex: event.target.value })}
        placeholder={t(editorKey('placeholders.perex'))}
        required
        rows={3}
        value={draft.perex}
        {...invalidProps(issuesFor('perex'))}
      />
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
}

/** The article's title, address, perex, body and search texts in one language. */
export const ArticleForm = ({ draft, issuesShown, onDraftChange: handleDraftChange, ...rest }: ArticleFormProps) => {
  const { t } = useModernI18n();
  const issues: readonly ArticleDraftIssue[] = issuesShown ? articleDraftIssues(draft) : [];
  const issuesFor = (field: string): string =>
    issues.flatMap((issue) => (issue.field === field ? [t(editorKey(`validation.${issue.code}`))] : [])).join(' ');
  return (
    <div className="flex min-w-0 flex-col gap-400 lg:col-span-2">
      <HeadFields draft={draft} issuesFor={issuesFor} onDraftChange={handleDraftChange} {...rest} />
      <BodyEditor draft={draft} issuesFor={issuesFor} onDraftChange={handleDraftChange} />
      <SeoFields draft={draft} issuesFor={issuesFor} onDraftChange={handleDraftChange} />
    </div>
  );
};
