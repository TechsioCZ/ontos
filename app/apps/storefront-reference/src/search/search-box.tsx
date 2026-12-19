import { Button } from '@techsio/ui-kit/atoms/button';
// oxlint-disable-next-line effect-native/no-hand-rolled-form-state -- Hidden GET parameters mirror navigation state; they have no editable fields.
import { Input } from '@techsio/ui-kit/atoms/input';
// oxlint-disable-next-line effect-native/no-hand-rolled-form-state -- Navigation suggestions control a GET URL, not an editable domain field.
import { Combobox } from '@techsio/ui-kit/molecules/combobox';
import { SearchForm } from '@techsio/ui-kit/molecules/search-form';
import { useState } from 'react';
import { labelsOf } from '../storefront/labels.ts';
import type { Labels } from '../storefront/labels.ts';
import { useHydrated } from '../storefront/use-hydrated.ts';
import { SEARCH_PATH } from './search-wire.ts';
import type { SearchAudience, SearchIdentity } from './search-wire.ts';
import { suggestionGroupsOf } from './suggestion-groups.ts';
import type { SuggestionData } from './suggestion-groups.ts';
import { useSearchAnswer } from './use-search-answer.ts';

interface BoxProps {
  readonly audience: SearchAudience;
  readonly language: string;
}
interface Words {
  readonly labels: Labels;
  readonly language: string;
}
export const SearchBoxFallback = ({ labels, language }: Words) => {
  const { box } = labels.search;
  return (
    <search aria-label={box.label}>
      <SearchForm action={SEARCH_PATH} aria-label={box.label} method="get">
        <Input name="lang" type="hidden" value={language} />
        <SearchForm.Control>
          <SearchForm.Input aria-label={box.label} maxLength={200} name="q" placeholder={box.placeholder} />
          <SearchForm.Button type="submit">{box.submit}</SearchForm.Button>
        </SearchForm.Control>
      </SearchForm>
    </search>
  );
};
export const SuggestionCombobox = ({ audience, labels, language }: BoxProps & Words) => {
  const [text, setText] = useState('');
  const identity: SearchIdentity | undefined =
    text === '' ? undefined : { audience, question: { kind: 'suggestions', language, query: text } };
  const panel = useSearchAnswer(identity, '150 millis');
  const answer = panel.phase === 'SHOWN' ? panel.answer : undefined;
  const groups =
    answer?.outcome === 'ANSWER' && answer.kind === 'suggestions' ? suggestionGroupsOf(answer.answer, labels) : [];
  const { box, exact, link } = labels.search;
  return (
    <search aria-label={box.label}>
      {/* oxlint-disable-next-line effect-native/no-hand-rolled-form-state -- Native GET navigation needs the form landmark; SearchForm cancels Enter. */}
      <form action={SEARCH_PATH} aria-label={box.label} method="get">
        <Input name="lang" type="hidden" value={language} />
        <Input name="q" type="hidden" value={text} />
        <Combobox<SuggestionData>
          allowCustomValue
          aria-label={box.label}
          clearable={false}
          error={answer?.outcome === 'REFUSED' ? box.unavailable : undefined}
          filterBehavior="external"
          groups={groups}
          inputBehavior="none"
          inputProps={{ maxLength: 200 }}
          inputValue={text}
          loading={panel.phase === 'PENDING'}
          loadingMessage={box.pending}
          mode="navigation"
          navigate={({ href }) => globalThis.location.assign(href)}
          noResultsMessage={box.noSuggestions}
          onInputValueChange={setText}
          placeholder={box.placeholder}
          portalled={false}
          renderItem={({ data, label }) => (
            <>
              {label}
              {data?.exact && <span>{exact[data.exact]}</span>}
              {data?.unavailable && <span>{link[data.unavailable]}</span>}
            </>
          )}
          translations={{ clearTriggerLabel: box.clear, triggerLabel: box.trigger }}
        />
        <Button type="submit">{box.submit}</Button>
      </form>
    </search>
  );
};
export const SearchBox = ({ audience, language }: BoxProps) => {
  const labels = labelsOf(language);
  return useHydrated() ? (
    <SuggestionCombobox audience={audience} labels={labels} language={language} />
  ) : (
    <SearchBoxFallback labels={labels} language={language} />
  );
};
