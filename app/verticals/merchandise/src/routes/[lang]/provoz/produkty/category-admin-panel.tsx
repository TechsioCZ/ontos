import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useBlocker } from '@modern-js/plugin-tanstack/runtime';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import {
  SaveBar,
  SidePanel,
  UnsavedChangesDialog,
  formatDateTime,
  requiredLabelFor,
  saveLabelsFor,
  useRecordDraft,
  useUnsavedChangesGuard,
} from '@app/admin-ui';
import type { RevisionedSaveResult } from '@app/admin-ui';
import {
  FormBuilder,
  FormReact,
  FormRoot,
  SuggestedTextAreaField,
  SuggestedTextField,
  SwitchField,
  TextAreaField,
  TextField,
  unrenderedField,
  useAtomSet,
  useAtomSubscribe,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import { DateTime, Effect, Match, Option, Predicate, Schema } from 'effect';
import { AsyncResult, Atom } from 'effect/reactivity';
import type { Dispatch, SetStateAction } from 'react';
import { useRef, useState } from 'react';
import type { CategoryNode, ProductId } from '@app/merchandise-storefront-contracts/merchandise-model';
import { CatalogCategoryIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { automaticCategorySeo } from '@app/merchandise-storefront-contracts/storefront-seo';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { useRecordForm } from '../../../../ui/record-form.ts';
import { newUuid } from './browser-crypto.ts';
import { runCommand } from './products-api.ts';
import {
  categoryDraftErrors,
  categorySlugOf,
  categorySlugValid,
  createCategoryCommandOf,
  draftOf,
  newCategoryInvalid,
  sameCategoryDraft,
  saveCategoryEdit,
  savedCategory,
} from './category-save.ts';
import type { CategoryDraft, NewCategoryDraft } from './category-save.ts';
import { CategorySearchCombobox } from './category-search-combobox.tsx';
import { fieldVerdict } from './product-form-validation.ts';
import { LiveShopConfirm } from './live-shop-confirm.tsx';
import { useCommandFailure } from './product-form-labels.ts';
import { loadProductRecord } from './product-reads.ts';
import type { ProductRecordState } from './product-reads.ts';
import { useImageSource } from './product-image-source.ts';
import { ProductSearchCombobox } from './product-search.tsx';
import { SeoText } from './seo-text.tsx';
import type { ProductRecord, RecordsResponse } from '../../../../../shared/apis/records.ts';

/** An uploaded photo's admin preview: the governed media read, since the shell has no /obrazky route. */
/** What a storefront address may contain. */
const SLUG_RULE = 'Jen malá písmena bez diakritiky, číslice a pomlčky';
const PickerThumbnail = ({ image, productId }: { readonly image: string; readonly productId: ProductId }) => {
  const source = useImageSource(productId, image, 'thumbnail');
  return source.status === 'ready' ? <img alt="" className="h-full w-full object-cover" src={source.src} /> : null;
};

/** Picks an uploaded product photo (a 'media:' gallery ref) and returns its same-origin /obrazky path. */
const CategoryImagePicker = ({ onPick }: { readonly onPick: (src: string) => void }) => {
  const { t } = useModernI18n();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<ProductRecord | null>(null);
  const [state, setState] = useState<ProductRecordState>({ status: 'idle' });
  if (!open) {
    return (
      <Button onClick={() => setOpen(true)} severity="secondary" size="sm" type="button">
        Vybrat z fotek produktu
      </Button>
    );
  }
  const select = (product: ProductRecord | null) => {
    setPicked(product);
    if (product === null) {
      setState({ status: 'idle' });
      return;
    }
    setState({ status: 'loading' });
    loadProductRecord(product.id, setState);
  };
  const refs = state.status === 'ready' ? (state.product.images ?? []).filter((ref) => ref.startsWith('media:')) : [];
  return (
    <div className="flex flex-col gap-100 rounded border border-border-secondary p-150">
      <ProductSearchCombobox
        errorMessage="Hledání selhalo."
        id="category-image-product"
        label={t('merchandise.ui.productWithPhotos')}
        loadingMessage="Hledám…"
        noResultsMessage="Nic nenalezeno."
        onSelect={select}
        placeholder={t('merchandise.ui.productNameOrCode')}
        retryLabel="Zkusit znovu"
        selected={picked}
      />
      {state.status === 'loading' ? <p className="text-fg-secondary text-sm">Načítám fotky…</p> : null}
      {state.status === 'error' ? <p className="text-fg-secondary text-sm">Načtení produktu selhalo.</p> : null}
      {state.status === 'ready' && refs.length === 0 ? (
        <p className="text-fg-secondary text-sm">Produkt nemá nahrané fotky.</p>
      ) : null}
      {state.status === 'ready' ? (
        <div className="flex flex-wrap gap-100">
          {refs.map((ref) => {
            const src = `/obrazky/${encodeURIComponent(state.product.id)}/${ref.slice('media:'.length)}`;
            return (
              <Button
                aria-label={t('merchandise.ui.usePhoto')}
                className="h-20 w-20 overflow-hidden rounded border border-border-secondary"
                composition
                key={ref}
                onClick={() => {
                  onPick(src);
                  setOpen(false);
                }}
                size="current"
                unstyled
              >
                <PickerThumbnail image={ref} productId={state.product.id} />
              </Button>
            );
          })}
        </div>
      ) : null}
      <Button onClick={() => setOpen(false)} severity="secondary" size="sm" type="button">
        Zavřít
      </Button>
    </div>
  );
};

const CategoryParentSchema = Schema.OptionFromNullOr(
  Schema.Struct({ id: CatalogCategoryIdSchema, trail: Schema.String }),
);

/**
 * The open category's own fields. The record draft owns them (`useRecordDraft`); typing changes only the draft, the
 * panel's Save button sends it, and Enter in a field is the same one save. The parent is picked in a search combobox
 * that writes its field.
 */
const categoryForm = FormReact.make(
  FormBuilder.empty
    .addField('description', Schema.String)
    .addField('heading', Schema.String)
    .addField('imageAlt', Schema.String)
    .addField('imageSrc', Schema.String)
    .addField('longDescription', Schema.String)
    .addField('name', Schema.String)
    .addField('nameEn', Schema.String)
    .addField('nameSk', Schema.String)
    .addField('parent', CategoryParentSchema)
    .addField('positionText', Schema.String)
    .addField('published', Schema.Boolean)
    .addField('seoDescription', Schema.OptionFromNullOr(Schema.String))
    .addField('seoTitle', Schema.OptionFromNullOr(Schema.String))
    .addField('slug', Schema.String)
    .addField('slugEn', Schema.String)
    .addField('slugSk', Schema.String),
  {
    fields: {
      description: TextAreaField,
      heading: TextField,
      imageAlt: TextField,
      imageSrc: TextField,
      longDescription: TextAreaField,
      name: TextField,
      nameEn: TextField,
      nameSk: TextField,
      parent: unrenderedField<CategoryDraft['parent']>(),
      positionText: TextField,
      published: SwitchField,
      seoDescription: SuggestedTextAreaField,
      seoTitle: SuggestedTextField,
      slug: TextField,
      slugEn: TextField,
      slugSk: TextField,
    },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);
const categoryParentField = categoryForm.getFieldAtoms(categoryForm.fields.parent);
const categoryPositionField = categoryForm.getFieldAtoms(categoryForm.fields.positionText);
const categoryImageField = categoryForm.getFieldAtoms(categoryForm.fields.imageSrc);
const categorySeoDescriptionField = categoryForm.getFieldAtoms(categoryForm.fields.seoDescription);
const categorySeoTitleField = categoryForm.getFieldAtoms(categoryForm.fields.seoTitle);
/** The form's values are the category draft itself. */
const sameDraft = (draft: CategoryDraft): CategoryDraft => draft;
const valuesAsDraft = (values: CategoryDraft): CategoryDraft => values;

/**
 * A new category being typed. Its slug follows the name until the slug is typed; Enter or "Vytvořit kategorii"
 * creates it. The parent is picked in a search combobox that writes its field.
 */
const newCategoryForm = FormReact.make(
  FormBuilder.empty
    .addField('heading', Schema.String)
    .addField('name', Schema.String)
    .addField('parent', CategoryParentSchema)
    .addField('positionText', Schema.String)
    .addField('published', Schema.Boolean)
    .addField('slug', Schema.String)
    .addField('slugFollowsName', Schema.Boolean),
  {
    fields: {
      heading: TextField,
      name: TextField,
      parent: unrenderedField<NewCategoryDraft['parent']>(),
      positionText: TextField,
      published: SwitchField,
      slug: TextField,
      slugFollowsName: unrenderedField<boolean>(),
    },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);
type NewCategoryValues = typeof newCategoryForm.schema.Encoded;
const newCategoryFields = {
  name: newCategoryForm.getFieldAtoms(newCategoryForm.fields.name),
  parent: newCategoryForm.getFieldAtoms(newCategoryForm.fields.parent),
  slug: newCategoryForm.getFieldAtoms(newCategoryForm.fields.slug),
  slugFollowsName: newCategoryForm.getFieldAtoms(newCategoryForm.fields.slugFollowsName),
};
const newCategoryDraftOf = (values: NewCategoryValues): NewCategoryDraft => ({
  heading: values.heading,
  name: values.name,
  parent: values.parent,
  positionText: values.positionText,
  published: values.published,
  slug: values.slugFollowsName ? null : values.slug,
});
/** The typed slug as plain text, which changes only when the text does. */
const newCategorySlugText = newCategoryFields.slug.value.pipe(Atom.map(Option.getOrElse(() => '')));

const CategoryHistory = ({ selected }: { readonly selected: CategoryNode }) => (
  <>
    <h3 className="font-semibold text-sm">Historie změn</h3>
    {(selected.history ?? []).length === 0 ? (
      <p className="text-fg-secondary text-sm">Zatím žádné změny kategorie.</p>
    ) : (
      <ul className="flex flex-col gap-100 text-sm">
        {[...(selected.history ?? [])]
          .toSorted((a, b) => DateTime.toEpochMillis(b.at) - DateTime.toEpochMillis(a.at))
          .map((entry) => (
            <li key={`${DateTime.formatIso(entry.at)}-${entry.fields.join(',')}`}>
              {`${entry.at.pipe(DateTime.formatIso, formatDateTime)} — ${entry.fields.join(', ')}: ${entry.before} → ${entry.after}`}
            </li>
          ))}
      </ul>
    )}
  </>
);

interface CategoryEditorProps {
  readonly childNames: readonly string[];
  /** The record's draft (`useRecordDraft`), which owns the form's values. */
  readonly draft: CategoryDraft;
  /** The form was submitted (Enter in a field): the same one save as the Save button. */
  readonly onSave: () => void;
  readonly parentNames: readonly string[];
  readonly selected: CategoryNode;
  readonly setDraft: Dispatch<SetStateAction<CategoryDraft>>;
  readonly showTranslations: boolean;
  readonly siblings: readonly CategoryNode[];
  readonly storefrontKind: RecordsResponse['storefrontKind'];
}

/** The category's own fields. Editing them changes the draft only; the panel's Save button sends it. */
const CategoryEditor = ({
  childNames,
  draft: recordDraft,
  onSave,
  parentNames,
  selected,
  setDraft,
  showTranslations,
  siblings,
  storefrontKind,
}: CategoryEditorProps) => {
  const { language, t } = useModernI18n();
  useRecordForm({ draft: recordDraft, draftOf: valuesAsDraft, form: categoryForm, setDraft, valuesOf: sameDraft });
  // Enter in a field is the Save button.
  useAtomSubscribe(
    categoryForm.submit,
    (result) => {
      if (AsyncResult.isSuccess(result) && !result.waiting) {
        onSave();
      }
    },
    { immediate: false },
  );
  const draft = Option.getOrElse(useAtomValue(categoryForm.values), () => recordDraft);
  const setParent = useAtomSet(categoryParentField.setValue);
  const setPosition = useAtomSet(categoryPositionField.setValue);
  const setImageSrc = useAtomSet(categoryImageField.setValue);
  const setSeoTitle = useAtomSet(categorySeoTitleField.setValue);
  const setSeoDescription = useAtomSet(categorySeoDescriptionField.setValue);
  const automaticSeo = automaticCategorySeo(
    {
      children: childNames,
      description: draft.description,
      heading: draft.heading,
      name: draft.name.trim(),
      parents: parentNames,
    },
    storefrontKind === 'akros',
    '',
  );
  const errors = categoryDraftErrors(draft);
  const { name: nameError, position: positionError, slug: slugError } = errors;
  const siblingNames = siblings
    .slice(0, 6)
    .map((c) => `${c.name} (${c.position})`)
    .join(', ');
  const parentName = parentNames.at(-1);
  const parentDescription = parentName === undefined ? '' : ` · nadřazená kategorie: ${parentName}`;
  const nameMessage = nameError === 'required' ? 'Zadejte název kategorie' : 'Název může mít nejvýše 200 znaků';
  const positionMessage = Match.value(positionError).pipe(
    Match.when('required', () => 'Zadejte pořadí'),
    Match.when('negative', () => 'Pořadí musí být 0 nebo větší'),
    Match.when('notWhole', () => 'Pořadí musí být celé číslo'),
    Match.orElse(() => ''),
  );
  return (
    <>
      <p className="text-fg-secondary text-sm">{`Adresa v e-shopu: /${selected.slug}${parentDescription}`}</p>
      <categoryForm.published name="categoryPublished">Zobrazit v navigaci e-shopu</categoryForm.published>
      <categoryForm.name
        id="category-name"
        label={t('merchandise.ui.name')}
        maxLength={200}
        name="name"
        required
        requiredLabel={requiredLabelFor(language)}
        {...fieldVerdict(nameError !== undefined, nameMessage)}
      />
      <categoryForm.slug
        helpText="Adresa stránky kategorie v e-shopu (/kategorie/…). Po změně přestane platit stará adresa."
        id="category-slug"
        label={t('merchandise.ui.categorySlug')}
        maxLength={200}
        name="slug"
        {...fieldVerdict(slugError !== undefined, SLUG_RULE)}
      />
      {showTranslations && (
        <>
          <p className="text-fg-secondary text-sm">{t('merchandise.ui.catalogTranslationHint')}</p>
          <categoryForm.nameEn
            id="category-name-en"
            label={t('merchandise.ui.nameEnglish')}
            maxLength={200}
            name="nameEn"
          />
          <categoryForm.slugEn
            id="category-slug-en"
            label={t('merchandise.ui.slugEnglish')}
            maxLength={120}
            name="slugEn"
            {...fieldVerdict(errors.slugEn !== undefined, SLUG_RULE)}
          />
          <categoryForm.nameSk
            id="category-name-sk"
            label={t('merchandise.ui.nameSlovak')}
            maxLength={200}
            name="nameSk"
          />
          <categoryForm.slugSk
            id="category-slug-sk"
            label={t('merchandise.ui.slugSlovak')}
            maxLength={120}
            name="slugSk"
            {...fieldVerdict(errors.slugSk !== undefined, SLUG_RULE)}
          />
        </>
      )}
      <CategorySearchCombobox
        allLabel="Kořen (hlavní kategorie)"
        errorMessage="Kategorie se nepodařilo načíst."
        helpText={draft.parent === null ? 'Kořen (hlavní kategorie).' : `Pod: ${draft.parent.trail}`}
        id="category-parent"
        label={t('merchandise.ui.parentCategory')}
        loadingMessage="Načítám kategorie…"
        moreMessage={(shown, total) => `Zobrazeno ${shown} z ${total} kategorií. Upřesněte hledání.`}
        noResultsMessage="Žádná kategorie neodpovídá hledání."
        onSelect={setParent}
        placeholder={t('merchandise.ui.searchParentCategory')}
        retryLabel="Zkusit znovu"
        selected={
          draft.parent === null
            ? null
            : { id: CatalogCategoryIdSchema.make(draft.parent.id), trail: draft.parent.trail }
        }
      />
      <categoryForm.heading
        id="category-heading"
        label={t('merchandise.ui.categoryPageHeading')}
        maxLength={300}
        name="heading"
      />
      <categoryForm.description
        id="category-description"
        label={t('merchandise.ui.shortDescription')}
        maxLength={5000}
        name="description"
      />
      <categoryForm.longDescription
        id="category-long-description"
        label={t('merchandise.ui.categoryDescription')}
        maxLength={50_000}
        name="longDescription"
      />
      <SeoText
        automatic={automaticSeo.title}
        field={categoryForm.seoTitle}
        id="category-seo-title"
        label={t('merchandise.ui.seoTitle')}
        limit={200}
        name="seoTitle"
        onAutomatic={() => setSeoTitle(null)}
        value={draft.seoTitle}
      />
      <SeoText
        automatic={automaticSeo.description}
        field={categoryForm.seoDescription}
        id="category-seo-description"
        label={t('merchandise.ui.seoDescription')}
        limit={500}
        name="seoDescription"
        onAutomatic={() => setSeoDescription(null)}
        value={draft.seoDescription}
      />
      <categoryForm.imageSrc
        helpText="Akros zobrazí jen cestu začínající /…, https adresu na www.akros.cz/data/ nebo hostitele z STOREFRONT_IMAGE_HOSTS; jinou adresu vynechá. Tlačítko Vybrat z fotek produktu vloží cestu /obrazky/… k nahrané fotce; funguje, dokud je ten produkt zveřejněný."
        id="category-image-src"
        label={t('merchandise.ui.categoryImageUrl')}
        maxLength={500}
        name="imageSrc"
      />
      <CategoryImagePicker onPick={setImageSrc} />
      <categoryForm.imageAlt
        id="category-image-alt"
        label={t('merchandise.ui.imageDescription')}
        maxLength={300}
        name="imageAlt"
      />
      <categoryForm.positionText
        id="category-position"
        inputMode="numeric"
        label={t('merchandise.ui.siblingPosition')}
        name="position"
        {...fieldVerdict(positionError !== undefined, positionMessage)}
      />
      {siblings.length > 0 && (
        <div className="flex flex-col gap-100">
          <p className="text-fg-secondary text-sm">
            {`Stejné pořadí řadí podle názvu. Mezi dvě kategorie ji dáte číslem mezi jejich pořadím. Sourozenci: ${siblingNames}${siblings.length > 6 ? ', …' : ''}`}
          </p>
          <div className="flex flex-wrap gap-100">
            <Button
              appearance="outline"
              onClick={() => setPosition(String(Math.max(0, (siblings[0]?.position ?? 0) - 10)))}
              severity="secondary"
              size="sm"
              type="button"
            >
              Na začátek
            </Button>
            <Button
              appearance="outline"
              onClick={() => setPosition(String((siblings.at(-1)?.position ?? 0) + 10))}
              severity="secondary"
              size="sm"
              type="button"
            >
              Na konec
            </Button>
          </div>
        </div>
      )}
      <CategoryHistory selected={selected} />
    </>
  );
};

const EMPTY_NEW_CATEGORY: NewCategoryValues = {
  heading: '',
  name: '',
  parent: null,
  positionText: '0',
  published: true,
  slug: '',
  slugFollowsName: true,
};

interface CategoryCreateFormProps {
  readonly onCancel: () => void;
  readonly onCreated: (id: string) => void;
  readonly revision: number;
}

/** The new category's name and slug, as one value: which of them changed tells whether the slug was typed. */
const nameAndSlug = newCategoryForm.values.pipe(
  Atom.map(Option.map((values) => ({ follows: values.slugFollowsName, name: values.name, slug: values.slug }))),
);

/**
 * The slug follows the name until it is typed: a changed name writes its slug while it follows, a slug typed to
 * anything else stops it following.
 */
const useSlugFollowingName = () => {
  const setSlug = useAtomSet(newCategoryFields.slug.setValue);
  const setFollows = useAtomSet(newCategoryFields.slugFollowsName.setValue);
  const previous = useRef<{ readonly name: string; readonly slug: string } | null>(null);
  useAtomSubscribe(
    nameAndSlug,
    (next) => {
      if (Option.isNone(next)) {
        return;
      }
      const { follows, name, slug } = next.value;
      const before = previous.current;
      previous.current = { name, slug };
      if (!follows || before === null) {
        return;
      }
      if (slug !== before.slug) {
        if (slug !== categorySlugOf(name)) {
          setFollows(false);
        }
      } else if (name !== before.name) {
        setSlug(categorySlugOf(name));
      }
    },
    { immediate: true },
  );
};

const CategoryCreateFields = ({ onCancel, onCreated, revision }: CategoryCreateFormProps) => {
  const { language, t } = useModernI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useSlugFollowingName();
  const draft = useAtomValue(newCategoryForm.values).pipe(
    Option.getOrElse(() => EMPTY_NEW_CATEGORY),
    newCategoryDraftOf,
  );
  const setParent = useAtomSet(newCategoryFields.parent.setValue);
  const slug = useAtomValue(newCategorySlugText);
  const invalid = newCategoryInvalid(draft);
  const submit = () => {
    if (invalid || busy) {
      return;
    }
    const id = `ontos-category-${browserRuntime.runSync(newUuid)}`;
    setBusy(true);
    setError(null);
    runCommand(createCategoryCommandOf(draft, id), revision, (outcome) => {
      setBusy(false);
      if (!outcome.ok) {
        setError(
          outcome.reason === 'conflict'
            ? 'Kategorii se nepodařilo vytvořit: adresa už existuje nebo se katalog mezitím změnil. Zkuste jinou adresu.'
            : 'Kategorii se nepodařilo vytvořit.',
        );
        return;
      }
      onCreated(id);
    });
  };
  // Enter in a field and the button create the category.
  useAtomSubscribe(
    newCategoryForm.submit,
    (result) => {
      if (AsyncResult.isSuccess(result) && !result.waiting) {
        submit();
      }
    },
    { immediate: false },
  );
  return (
    <>
      <h3 className="font-semibold text-sm">Nová kategorie</h3>
      <newCategoryForm.name
        id="new-category-name"
        label={t('merchandise.ui.name')}
        maxLength={200}
        name="newCategoryName"
        required
        requiredLabel={requiredLabelFor(language)}
      />
      <newCategoryForm.slug
        helpText="Adresa v e-shopu; po vytvoření ji nelze změnit."
        id="new-category-slug"
        label={t('merchandise.ui.categorySlug')}
        maxLength={200}
        name="newCategorySlug"
        {...fieldVerdict(!categorySlugValid(slug), SLUG_RULE)}
      />
      <CategorySearchCombobox
        errorMessage="Kategorie se nepodařilo načíst."
        helpText="Prázdné = hlavní kategorie. Po vytvoření nelze změnit."
        id="new-category-parent"
        label={t('merchandise.ui.parentCategory')}
        loadingMessage="Načítám kategorie…"
        moreMessage={(shown, total) => `Zobrazeno ${shown} z ${total} kategorií. Upřesněte hledání.`}
        noResultsMessage="Žádná kategorie neodpovídá hledání."
        onSelect={setParent}
        placeholder={t('merchandise.ui.searchParentCategory')}
        retryLabel="Zkusit znovu"
        selected={
          draft.parent === null
            ? null
            : { id: CatalogCategoryIdSchema.make(draft.parent.id), trail: draft.parent.trail }
        }
      />
      <newCategoryForm.heading
        id="new-category-heading"
        label={t('merchandise.ui.categoryHeadingOrName')}
        maxLength={300}
        name="newCategoryHeading"
      />
      <newCategoryForm.positionText
        id="new-category-position"
        inputMode="numeric"
        label={t('merchandise.ui.siblingOrder')}
        name="newCategoryPosition"
      />
      <newCategoryForm.published name="newCategoryPublished">Zobrazit v navigaci e-shopu</newCategoryForm.published>
      {error === null ? null : (
        <StatusText showIcon status="error">
          {error}
        </StatusText>
      )}
      <div className="flex flex-wrap gap-100">
        <Button disabled={invalid} isLoading={busy} severity="primary" type="submit">
          Vytvořit kategorii
        </Button>
        <Button appearance="outline" onClick={onCancel} severity="secondary" type="button">
          Zrušit
        </Button>
      </div>
    </>
  );
};

/** A new storefront category. Slug and parent are set here once; the rest is edited afterwards like any category. */
export const CategoryCreateForm = (props: CategoryCreateFormProps) => {
  const { t } = useModernI18n();
  return (
    <FormRoot
      className="flex flex-col gap-200 rounded border border-border-secondary p-200"
      defaultValues={EMPTY_NEW_CATEGORY}
      form={newCategoryForm}
      translateMessage={t}
    >
      <CategoryCreateFields {...props} />
    </FormRoot>
  );
};

/**
 * Deletes the category after a confirmation that names it. The server refuses a category that still has a subcategory
 * or a product that is not archived; a category with subcategories cannot even be asked for.
 */
const CategoryDeleteSection = ({
  category,
  disabled,
  onDeleted,
  onReload,
  revision,
}: {
  readonly category: CategoryNode;
  readonly disabled: boolean;
  readonly onDeleted: () => void;
  readonly onReload: () => void;
  readonly revision: number;
}) => {
  const failure = useCommandFailure();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const handleConfirm = () => {
    setAsking(false);
    setBusy(true);
    setError(null);
    runCommand({ _tag: 'DeleteCategory', id: category.id }, revision, (outcome) => {
      setBusy(false);
      if (outcome.ok) {
        onDeleted();
        return;
      }
      setError(
        outcome.reason === 'rejected' && outcome.proposal === undefined
          ? 'Kategorii nelze smazat: má podkategorie nebo v ní jsou produkty. Přesuňte je do jiné kategorie, nebo produkty archivujte.'
          : failure(outcome.reason, onReload, outcome.proposal),
      );
    });
  };
  return (
    <div className="flex flex-col gap-100 border-border-secondary border-t pt-200">
      <p className="text-fg-secondary text-sm">
        {category.hasChildren
          ? 'Kategorii s podkategoriemi nelze smazat. Nejdřív smažte nebo přesuňte její podkategorie.'
          : 'Smazat lze jen prázdnou kategorii: bez podkategorií a bez produktů (archivované produkty se nepočítají).'}
      </p>
      <Button
        appearance="outline"
        data-testid="category-delete"
        disabled={disabled || busy || category.hasChildren}
        isLoading={busy}
        onClick={() => setAsking(true)}
        severity="danger"
        type="button"
      >
        Smazat kategorii
      </Button>
      {error !== null && (
        <StatusText showIcon status="error">
          {error}
        </StatusText>
      )}
      <LiveShopConfirm
        confirmLabel="Smazat"
        description={`Kategorie „${category.name}“ zmizí ze stromu kategorií i z e-shopu. Smazání nelze vrátit.`}
        destructive
        onCancel={() => setAsking(false)}
        onConfirm={handleConfirm}
        open={asking}
        title={`Smazat kategorii ${category.name}?`}
      />
    </div>
  );
};

interface CategoryEditPanelProps {
  readonly category: CategoryNode;
  /** Its published subcategories, in the shop's order. */
  readonly childNames: readonly string[];
  readonly onBack: () => void;
  readonly onDeleted: () => void;
  readonly onSaved: (next: CategoryNode, revision: number) => void;
  /** The categories above it, the main one first. */
  readonly parentNames: readonly string[];
  readonly revision: number;
  readonly showTranslations: boolean;
  readonly siblings: readonly CategoryNode[];
  /** The company's storefront, whose automatic SEO the panel shows. */
  readonly storefrontKind?: RecordsResponse['storefrontKind'];
}

/**
 * Edit an existing category. Editing changes the draft only; the Save button in the panel footer sends it against the
 * revision the draft builds on. When someone else changed the category, the panel offers the version they saved
 * instead. Leaving with unsaved changes asks first.
 */
export const CategoryEditPanel = ({
  category,
  childNames,
  onBack,
  onDeleted,
  onSaved,
  parentNames,
  revision,
  showTranslations,
  siblings,
  storefrontKind,
}: CategoryEditPanelProps) => {
  const { language, t } = useModernI18n();
  const labels = saveLabelsFor(language);
  const record = useRecordDraft<CategoryDraft, never>({
    equals: sameCategoryDraft,
    isValid: (value) => Object.keys(categoryDraftErrors(value)).length === 0,
    revision,
    runtime: browserRuntime,
    save: (value, expectedRevision): Effect.Effect<RevisionedSaveResult> =>
      saveCategoryEdit(value, category, expectedRevision).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (Predicate.isNumber(result)) {
              onSaved(savedCategory(category, value), result);
            }
          }),
        ),
      ),
    server: draftOf(category, parentNames.at(-1)),
  });
  const blocker = useBlocker({ enableBeforeUnload: false, shouldBlockFn: () => record.dirty, withResolver: true });
  const guard = useUnsavedChangesGuard({ draft: record, navigation: blocker, onDiscard: record.discard });
  const close = () => {
    guard.request(onBack);
  };
  const handleSave = record.save;
  const handleReloadLatest = record.reloadLatest;
  return (
    <>
      <SidePanel
        actions={
          <>
            <Button appearance="outline" onClick={close} severity="secondary">
              Zpět na seznam
            </Button>
            <SaveBar labels={labels} onReloadLatest={handleReloadLatest} onSave={handleSave} status={record.status} />
          </>
        }
        guard={guard}
        onOpenChange={(open) => {
          if (!open) {
            onBack();
          }
        }}
        open
        resizeLabel={t('merchandise.sidePanel.resize')}
        size="md"
        title={category.name}
      >
        <FormRoot
          className="flex flex-col gap-200 py-200"
          defaultValues={record.draft}
          form={categoryForm}
          translateMessage={t}
        >
          <p className="text-fg-secondary text-sm">Uložené změny uvidí zákazník v e-shopu.</p>
          <CategoryEditor
            childNames={childNames}
            draft={record.draft}
            onSave={handleSave}
            parentNames={parentNames}
            selected={category}
            setDraft={record.setDraft}
            showTranslations={showTranslations}
            siblings={siblings}
            storefrontKind={storefrontKind}
          />
        </FormRoot>
        <CategoryDeleteSection
          category={category}
          disabled={record.dirty}
          onDeleted={onDeleted}
          onReload={handleReloadLatest}
          revision={revision}
        />
      </SidePanel>
      <UnsavedChangesDialog labels={labels} prompt={guard.prompt} />
    </>
  );
};
