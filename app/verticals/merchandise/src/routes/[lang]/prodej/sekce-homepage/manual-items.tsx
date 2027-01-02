// The manually picked variants of a section: search by name or code, their order (manual) or pinned position (combined).
import { comboboxTranslations, SectionCard } from '@app/admin-ui';
import { Combobox } from '@app/admin-ui/form-controls';
import type { HomepageSectionVariantSummary } from '@app/merchandise-storefront-contracts/homepage-sections/management';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect } from 'effect';
import { useEffect, useState } from 'react';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { SEARCH_DEBOUNCE } from '../../provoz/produkty/product-reads.ts';
import { addItem, moveItem, orderedItems, removeItem } from './section-draft.ts';
import type { ItemRow, SectionDraft } from './section-draft.ts';
import { sectionFields } from './section-form.ts';
import { useSectionText, variantDetail, variantTitle } from './section-text.ts';
import { searchVariants } from './sections-api.ts';

type SearchAnswer =
  | {
      readonly cause: Effect.Error<ReturnType<typeof searchVariants>>;
      readonly request: string;
      readonly status: 'error';
    }
  | {
      readonly request: string;
      readonly status: 'ready';
      readonly variants: readonly HomepageSectionVariantSummary[];
    };

const VariantSearch = ({ onPick }: { readonly onPick: (variant: HomepageSectionVariantSummary) => void }) => {
  const k = useSectionText();
  const [typed, setTyped] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<SearchAnswer>();
  const query = typed.trim();
  const request = `${attempt}:${query}`;
  useEffect(() => {
    const fiber =
      query === ''
        ? undefined
        : browserRuntime.runFork(
            Effect.sleep(SEARCH_DEBOUNCE).pipe(
              Effect.andThen(searchVariants(query)),
              Effect.match({
                onFailure: (cause): SearchAnswer => ({ cause, request, status: 'error' }),
                onSuccess: (variants): SearchAnswer => ({ request, status: 'ready', variants }),
              }),
              Effect.map(setAnswer),
            ),
          );
    return () => {
      fiber?.interruptUnsafe();
    };
  }, [query, request]);
  const current = answer?.request === request ? answer : undefined;
  const found = query !== '' && answer?.status === 'ready' ? answer.variants : [];
  return (
    <Combobox
      clearable={false}
      error={current?.status === 'error' ? k('items.searchFailed') : undefined}
      filterBehavior="external"
      id="homepage-section-variant"
      items={found.map((variant) => ({
        id: variant.variant.variantId,
        label: `${variantTitle(variant)} · ${variantDetail(variant)}`,
        value: variant.variant.variantId,
      }))}
      label={k('items.search')}
      loading={query !== '' && current === undefined && found.length === 0}
      loadingMessage={k('items.searching')}
      noResultsMessage={k(query === '' ? 'items.searchHint' : 'items.noResults')}
      onChange={([picked]) => {
        const variant = found.find((entry) => entry.variant.variantId === picked);
        if (variant !== undefined) {
          onPick(variant);
          setTyped('');
        }
      }}
      onInputValueChange={setTyped}
      onRetry={() => setAttempt((count) => count + 1)}
      placeholder={k('items.searchPlaceholder')}
      retryLabel={k('retry')}
      translations={comboboxTranslations}
      value={[]}
    />
  );
};

export interface ManualItemsProps {
  readonly draft: SectionDraft;
  readonly error: string | undefined;
  readonly setItems: (update: (items: readonly ItemRow[]) => readonly ItemRow[]) => void;
  /** The names of the stored items; one missing here is no longer in the catalogue. */
  readonly stored: readonly HomepageSectionVariantSummary[];
}

export const ManualItems = ({ draft, error, setItems, stored }: ManualItemsProps) => {
  const k = useSectionText();
  const [picked, setPicked] = useState<readonly HomepageSectionVariantSummary[]>([]);
  const combined = draft.mode === 'combined';
  // Pinned rows stay where they are while a position is typed; the manual order is the order of the positions.
  const rows = combined ? draft.items : orderedItems(draft.items);
  return (
    <SectionCard title={k('items.title', { total: rows.length })}>
      <p className="text-fg-secondary text-sm">{k(combined ? 'items.combinedHint' : 'items.manualHint')}</p>
      <ol className="flex flex-col gap-100 text-sm" data-testid="homepage-section-items">
        {rows.map((row, index) => {
          const summary = [...picked, ...stored].find(({ variant }) => variant.variantId === row.variantId);
          const title = summary === undefined ? k('items.unknown') : variantTitle(summary);
          const name = summary === undefined ? row.variantId : `${title} (${summary.variantCode})`;
          return (
            <li className="flex items-center gap-100" key={row.variantId}>
              {combined ? (
                <sectionFields.items.Item index={index}>
                  <div className="w-20 shrink-0">
                    <sectionFields.items.position
                      aria-label={k('items.positionOf', { name })}
                      id={`homepage-section-position-${index}`}
                      inputMode="numeric"
                      label={k('items.position')}
                      size="sm"
                    />
                  </div>
                </sectionFields.items.Item>
              ) : (
                <span className="w-6 shrink-0 text-fg-secondary tabular-nums">{index + 1}.</span>
              )}
              <span className="min-w-0 flex-1 break-words">
                <span className="block font-medium">{title}</span>
                <span className="block text-fg-secondary">
                  {summary === undefined ? row.variantId : variantDetail(summary)}
                </span>
              </span>
              {!combined && (
                <>
                  <Button
                    appearance="ghost"
                    aria-label={k('items.moveUp', { name })}
                    disabled={index === 0}
                    icon="icon-[mdi--arrow-up]"
                    onClick={() => setItems((items) => moveItem(items, index, index - 1))}
                    severity="secondary"
                    size="sm"
                    type="button"
                  />
                  <Button
                    appearance="ghost"
                    aria-label={k('items.moveDown', { name })}
                    disabled={index === rows.length - 1}
                    icon="icon-[mdi--arrow-down]"
                    onClick={() => setItems((items) => moveItem(items, index, index + 1))}
                    severity="secondary"
                    size="sm"
                    type="button"
                  />
                </>
              )}
              <Button
                appearance="ghost"
                aria-label={k('items.remove', { name })}
                icon="icon-[mdi--delete-outline]"
                onClick={() => setItems((items) => removeItem(items, row.variantId))}
                severity="secondary"
                size="sm"
                type="button"
              />
            </li>
          );
        })}
      </ol>
      {error !== undefined && (
        <StatusText showIcon size="sm" status="error">
          {error}
        </StatusText>
      )}
      <VariantSearch
        onPick={(summary) => {
          setPicked((current) => [...current, summary]);
          setItems((items) => addItem(items, summary.variant));
        }}
      />
    </SectionCard>
  );
};
