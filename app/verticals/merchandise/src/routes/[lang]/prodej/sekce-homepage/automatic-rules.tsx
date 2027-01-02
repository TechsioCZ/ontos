// The rules of the automatic selection: how it is ordered and which variants it takes.
import { SectionCard } from '@app/admin-ui';
import type { CategoryTrail } from '../../../../../shared/apis/records.ts';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { useMemo, useState } from 'react';
import { CategorySearchCombobox } from '../../provoz/produkty/category-search-combobox.tsx';
import { fieldVerdict } from '../../provoz/produkty/product-form-validation.ts';
import type { SectionDraft, SectionErrors } from './section-draft.ts';
import { sectionFields } from './section-form.ts';
import { useSectionText } from './section-text.ts';
import { readCategoryTrails, readMarkets, useRead } from './sections-api.ts';

const sorts = ['bestselling', 'newest', 'price-asc', 'price-desc', 'discount-desc', 'random'] as const;
const periods = ['last-days', 'whole-history'] as const;
const flags = ['action', 'new', 'recommended', 'sale'] as const;

interface RulesProps {
  /** The stored categories, whose names are read once; a picked one brings its own. */
  readonly categoryIds: readonly string[];
  readonly draft: SectionDraft;
  readonly errors: SectionErrors;
  readonly setDraft: (update: (draft: SectionDraft) => SectionDraft) => void;
}

const Categories = ({ categoryIds, draft, setDraft }: Omit<RulesProps, 'errors'>) => {
  const k = useSectionText();
  const stored = categoryIds.join('\n');
  const [picked, setPicked] = useState<readonly CategoryTrail[]>([]);
  const { answer } = useRead(useMemo(() => readCategoryTrails(stored === '' ? [] : stored.split('\n')), [stored]));
  const trails: readonly CategoryTrail[] = [...picked, ...(answer?.status === 'ready' ? answer.value : [])];
  const update = (change: (current: readonly string[]) => readonly string[]) =>
    setDraft((current) => ({ ...current, categoryIds: change(current.categoryIds) }));
  const remove = (id: string) => update((current) => current.filter((other) => other !== id));
  return (
    <div className="flex flex-col gap-100">
      <ul className="flex flex-col gap-50 text-sm">
        {draft.categoryIds.map((id) => {
          const name = trails.find((category) => category.id === id)?.trail ?? id;
          return (
            <li className="flex items-center gap-100" key={id}>
              <span className="min-w-0 flex-1 break-words">{name}</span>
              <Button
                appearance="ghost"
                aria-label={k('rules.removeCategory', { name })}
                icon="icon-[mdi--delete-outline]"
                onClick={() => remove(id)}
                severity="secondary"
                size="sm"
                type="button"
              />
            </li>
          );
        })}
      </ul>
      <CategorySearchCombobox
        errorMessage={k('rules.categoriesFailed')}
        helpText={k('rules.categoriesHint')}
        id="homepage-section-category"
        label={k('rules.categories')}
        loadingMessage={k('rules.categoriesLoading')}
        moreMessage={(shown, total) => k('rules.categoriesMore', { shown, total })}
        noResultsMessage={k('rules.categoriesNone')}
        onSelect={(category) => {
          if (category !== null) {
            setPicked((current) => [...current, category]);
            update((current) => [...new Set([...current, category.id])]);
          }
        }}
        placeholder={k('rules.categoriesPlaceholder')}
        retryLabel={k('retry')}
        selected={null}
      />
    </div>
  );
};

const Parameters = ({
  draft,
  error,
  setDraft,
}: Omit<RulesProps, 'categoryIds' | 'errors'> & { readonly error: string | undefined }) => {
  const k = useSectionText();
  const rows = draft.parameters;
  const setRows = (update: (current: SectionDraft['parameters']) => SectionDraft['parameters']) =>
    setDraft((current) => ({ ...current, parameters: update(current.parameters) }));
  const remove = (removed: number) => setRows((current) => current.filter(({ key }) => key !== removed));
  return (
    <fieldset className="flex flex-col gap-100">
      <legend className="font-medium text-sm">{k('rules.parameters')}</legend>
      <p className="text-fg-secondary text-sm">{k('rules.parametersHint')}</p>
      {rows.map((row, index) => (
        <sectionFields.parameters.Item index={index} key={row.key}>
          <div className="flex items-end gap-100">
            <div className="grid min-w-0 flex-1 grid-cols-1 gap-100 sm:grid-cols-3">
              <sectionFields.parameters.label
                id={`homepage-section-parameter-${index}`}
                label={k('rules.parameterLabel')}
                maxLength={200}
              />
              <sectionFields.parameters.unit
                id={`homepage-section-parameter-unit-${index}`}
                label={k('rules.parameterUnit')}
                maxLength={40}
              />
              <sectionFields.parameters.values
                id={`homepage-section-parameter-values-${index}`}
                label={k('rules.parameterValues')}
                placeholder={k('rules.parameterValuesPlaceholder')}
              />
            </div>
            <Button
              appearance="ghost"
              aria-label={k('rules.removeParameter', { position: index + 1 })}
              icon="icon-[mdi--delete-outline]"
              onClick={() => remove(row.key)}
              severity="secondary"
              size="sm"
              type="button"
            />
          </div>
        </sectionFields.parameters.Item>
      ))}
      {error !== undefined && (
        <StatusText showIcon size="sm" status="error">
          {error}
        </StatusText>
      )}
      <div>
        <Button
          appearance="outline"
          disabled={rows.length >= 20}
          onClick={() =>
            setRows((current) => [
              ...current,
              { key: Math.max(-1, ...current.map(({ key }) => key)) + 1, label: '', unit: '', values: '' },
            ])
          }
          severity="secondary"
          size="sm"
          type="button"
        >
          {k('rules.addParameter')}
        </Button>
      </div>
    </fieldset>
  );
};

export const AutomaticRules = ({ categoryIds, draft, errors, setDraft }: RulesProps) => {
  const k = useSectionText();
  const { answer } = useRead(readMarkets);
  const currencies = [
    ...new Set([
      'CZK',
      draft.currency,
      ...(answer?.status === 'ready' ? answer.value.map(({ currency }) => currency) : []),
    ]),
  ];
  const verdict = (field: keyof SectionErrors) => {
    const error = errors[field];
    return fieldVerdict(error !== undefined, error === undefined ? undefined : k(`editor.errors.${error}`));
  };
  return (
    <SectionCard title={k('rules.title')}>
      <div className="grid grid-cols-1 gap-200 sm:grid-cols-3">
        <sectionFields.sort
          items={sorts.map((value) => ({ label: k(`rules.sorts.${value}`), value }))}
          label={k('rules.sort')}
        />
        {draft.sort === 'bestselling' && (
          <>
            <sectionFields.period
              items={periods.map((value) => ({ label: k(`rules.periods.${value}`), value }))}
              label={k('rules.period')}
            />
            {draft.period === 'last-days' && (
              <sectionFields.days
                id="homepage-section-days"
                inputMode="numeric"
                label={k('rules.days')}
                {...verdict('days')}
              />
            )}
          </>
        )}
      </div>
      <h3 className="font-semibold text-sm">{k('rules.filters')}</h3>
      <p className="text-fg-secondary text-sm">{k('rules.filtersHint')}</p>
      <Categories categoryIds={categoryIds} draft={draft} setDraft={setDraft} />
      <sectionFields.brands helpText={k('rules.brandsHint')} id="homepage-section-brands" label={k('rules.brands')} />
      <sectionFields.flags
        className="flex flex-wrap gap-200"
        items={flags.map((value) => ({ label: k(`rules.flagNames.${value}`), value }))}
        legend={k('rules.flags')}
        legendClassName="font-medium text-sm"
      />
      <sectionFields.onSale>{k('rules.onSale')}</sectionFields.onSale>
      <div className="grid grid-cols-1 gap-200 sm:grid-cols-3">
        <sectionFields.minimumPrice
          id="homepage-section-minimum-price"
          inputMode="decimal"
          label={k('rules.minimumPrice')}
          {...verdict('minimumPrice')}
        />
        <sectionFields.maximumPrice
          id="homepage-section-maximum-price"
          inputMode="decimal"
          label={k('rules.maximumPrice')}
          {...verdict('maximumPrice')}
        />
        <sectionFields.currency
          items={currencies.map((value) => ({ label: value, value }))}
          label={k('rules.currency')}
        />
      </div>
      <Parameters
        draft={draft}
        error={errors.parameters === undefined ? undefined : k(`editor.errors.${errors.parameters}`)}
        setDraft={setDraft}
      />
    </SectionCard>
  );
};
