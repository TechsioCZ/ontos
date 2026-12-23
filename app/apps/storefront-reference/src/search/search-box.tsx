import { Button } from '@techsio/ui-kit/atoms/button';
import { Input } from '@techsio/ui-kit/atoms/input';
import { Combobox } from '@techsio/ui-kit/molecules/combobox';
import { SearchForm } from '@techsio/ui-kit/molecules/search-form';
import { AccountLoss, AccountReady, useAccountLifecycle } from './account-lifecycle.ts';
import { useContext, useState } from 'react';
import { labelsOf } from '../storefront/labels.ts';
import type { Labels } from '../storefront/labels.ts';
import { useHydrated } from '../storefront/use-hydrated.ts';
import { SEARCH_PATH } from './search-wire.ts';
import type { SearchAudience, SearchIdentity } from './search-wire.ts';
import { suggestionErrorOf, suggestionGroupsOf, suggestionsMessageOf } from './suggestion-groups.ts';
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
interface EnterKey {
  readonly currentTarget: {
    readonly form: { readonly requestSubmit: () => void } | null;
    readonly getAttribute: (name: string) => string | null;
  };
  readonly key: string;
  readonly nativeEvent: { readonly isComposing: boolean };
  readonly preventDefault: () => void;
}
/**
 * Enter with no suggestion highlighted searches the typed text in the native GET form. The kit's navigation Combobox turns
 * custom values off, so it cancels the form's own Enter while its list is open; `inputProps.onKeyDown` runs before it and a
 * prevented default keeps it from handling the key. A highlighted suggestion is still opened by the Combobox itself.
 */
export const searchOnEnter = (event: EnterKey): void => {
  if (
    event.key !== 'Enter' ||
    event.nativeEvent.isComposing ||
    event.currentTarget.getAttribute('aria-activedescendant') !== null
  ) {
    return;
  }
  event.preventDefault();
  event.currentTarget.form?.requestSubmit();
};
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
  const refusal = suggestionErrorOf(answer, labels);
  return (
    <search aria-label={box.label}>
      <form action={SEARCH_PATH} aria-label={box.label} method="get">
        <Input name="lang" type="hidden" value={language} />
        <Input name="q" type="hidden" value={text} />
        <Combobox<SuggestionData>
          allowCustomValue
          aria-label={box.label}
          clearable={false}
          error={panel.phase === 'CONTEXT_CHANGED' ? labels.search.contextChanged : refusal}
          filterBehavior="external"
          groups={groups}
          inputBehavior="none"
          inputProps={{ maxLength: 200, onKeyDown: searchOnEnter }}
          inputValue={text}
          loading={panel.phase === 'PENDING'}
          loadingMessage={box.pending}
          mode="navigation"
          navigate={({ href }) => globalThis.location.assign(href)}
          noResultsMessage={noResultsMessage}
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
const StandaloneSuggestions = ({ audience, labels, language }: BoxProps & Words) => {
  const { view } = useAccountLifecycle(audience, false);
  const current = view?.state.account?.audience;
  return view?.ready === true && !view.state.denied && current !== undefined ? (
    <AccountLoss key={view.generation} value={view.observe}>
      <SuggestionCombobox audience={current} labels={labels} language={language} />
    </AccountLoss>
  ) : (
    <SearchBoxFallback labels={labels} language={language} />
  );
};
export const SearchBox = ({ audience, language }: BoxProps) => {
  const labels = labelsOf(language);
  const ready = useContext(AccountReady);
  const hydrated = useHydrated();
  if (hydrated && ready === undefined && globalThis.location.protocol === 'https:') {
    return <StandaloneSuggestions audience={audience} labels={labels} language={language} />;
  }
  return hydrated && ready !== false ? (
    <SuggestionCombobox audience={audience} labels={labels} language={language} />
  ) : (
    <SearchBoxFallback labels={labels} language={language} />
  );
};
