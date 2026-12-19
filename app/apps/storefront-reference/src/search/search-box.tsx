import { Button } from '@techsio/ui-kit/atoms/button';
import { Input } from '@techsio/ui-kit/atoms/input';
import { Combobox } from '@techsio/ui-kit/molecules/combobox';
import { SearchForm } from '@techsio/ui-kit/molecules/search-form';
import { useState } from 'react';
import { labelsOf } from '../storefront/labels.ts';
import type { Labels } from '../storefront/labels.ts';
import { useHydrated } from '../storefront/use-hydrated.ts';
import { SEARCH_PATH } from './search-wire.ts';
import type { SearchAudience, SearchIdentity } from './search-wire.ts';
import { suggestionGroupsOf, suggestionsMessageOf } from './suggestion-groups.ts';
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
    text.trim() === '' ? undefined : { audience, question: { kind: 'suggestions', language, query: text } };
  const panel = useSearchAnswer(identity, '150 millis');
  const answer = panel.phase === 'SHOWN' ? panel.answer : undefined;
  const suggestions = answer?.outcome === 'ANSWER' && answer.kind === 'suggestions' ? answer.answer : undefined;
  const groups = suggestions === undefined ? [] : suggestionGroupsOf(suggestions, labels);
  const noResultsMessage = suggestionsMessageOf(suggestions, labels);
  const { box, exact, link } = labels.search;
  const refusal = answer?.outcome === 'REFUSED' ? box.unavailable : undefined;
  return (
    <search aria-label={box.label}>
      <form action={SEARCH_PATH} aria-label={box.label} method="get">
        <Input name="lang" type="hidden" value={language} />
        <Input name="q" type="hidden" value={text} />
        <Combobox<SuggestionData>
          allowCustomValue
          aria-label={box.label}
          error={panel.phase === 'CONTEXT_CHANGED' ? labels.search.contextChanged : refusal}
          filterBehavior="external"
          groups={groups}
          inputBehavior="none"
          inputProps={{ maxLength: 200 }}
          inputValue={text}
          loading={panel.phase === 'PENDING'}
          loadingMessage={box.pending}
          mode="navigation"
          navigate={({ href }) => globalThis.location.assign(href)}
          {...(noResultsMessage === undefined ? {} : { noResultsMessage })}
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
