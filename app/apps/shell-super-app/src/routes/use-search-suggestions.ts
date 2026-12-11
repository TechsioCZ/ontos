import { Effect, Fiber } from 'effect';
import { useEffect, useState } from 'react';

import type { OntosSearchResult } from '../../shared/browser-api.ts';
import { suggestResources } from '../api/auth-client.ts';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';

/** How long the typed text must stay unchanged before the Shell asks for suggestions. */
const SUGGESTION_DELAY = '150 millis';
/** The longest a typeahead answer may take; a later one is never shown. */
const SUGGESTION_TIMEOUT = '5 seconds';
/** Core matches a word prefix from two characters on. */
const MIN_QUERY_LENGTH = 2;

interface Suggested {
  readonly query: string;
  readonly suggestions: readonly OntosSearchResult[];
}

const nothingSuggested: Suggested = { query: '', suggestions: [] };

/** Without a session composition or enough text the Shell asks nothing. */
const unasked = () => {
  // Nothing in flight to interrupt.
};

/**
 * Asks the typeahead read once the text rests, and cancels the request in flight when the text,
 * the composition or the component changes: an older answer that lands late never replaces a newer
 * one. A failed or refused request shows no suggestions; the search form still submits.
 */
const askSuggestions = (
  compositionRevision: string,
  query: string,
  locale: string,
  onAnswer: (suggested: Suggested) => void,
) => {
  const asking = browserRuntime.runFork(
    Effect.sleep(SUGGESTION_DELAY).pipe(
      Effect.andThen(
        suggestResources({ compositionRevision, purpose: 'suggestions', query }, { locale }).pipe(
          Effect.timeout(SUGGESTION_TIMEOUT),
        ),
      ),
      Effect.matchEffect({
        // The search form still submits; the bar shows no suggestions for this text.
        onFailure: (error) =>
          Effect.logDebug('The search suggestions could not be read', error).pipe(
            Effect.as<Suggested>({ query, suggestions: [] }),
          ),
        onSuccess: ({ suggestions }) => Effect.succeed<Suggested>({ query, suggestions }),
      }),
      Effect.flatMap((suggested) => Effect.sync(() => onAnswer(suggested))),
    ),
  );
  return () => {
    void browserRuntime.runPromise(Fiber.interrupt(asking));
  };
};

/** The suggestions of the text typed in the Shell search bar, only ever the ones of the current text. */
export const useSearchSuggestions = (
  compositionRevision: string | undefined,
  value: string,
  locale: string,
): readonly OntosSearchResult[] => {
  const query = value.trim();
  const [suggested, setSuggested] = useState<Suggested>(nothingSuggested);

  useEffect(
    () =>
      compositionRevision === undefined || query.length < MIN_QUERY_LENGTH
        ? unasked
        : askSuggestions(compositionRevision, query, locale, setSuggested),
    [compositionRevision, locale, query],
  );

  return suggested.query === query ? suggested.suggestions : [];
};
