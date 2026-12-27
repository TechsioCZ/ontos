import { withBrowserTelemetry } from '@app/shared-contracts/browser-telemetry';
import { Effect, Fiber } from 'effect';
import { useEffect, useRef, useState } from 'react';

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
  readonly compositionRevision: string | null;
  readonly locale: string;
  readonly query: string;
  readonly requestId: number;
  readonly suggestions: readonly OntosSearchResult[];
}

const nothingSuggested: Suggested = {
  compositionRevision: null,
  locale: '',
  query: '',
  requestId: 0,
  suggestions: [],
};

/** Without a session composition or enough text the Shell asks nothing. */
const unasked = () => {
  // Nothing in flight to interrupt.
};

/**
 * Asks the typeahead read once the text rests, and cancels the request in flight when the text,
 * the composition or the component changes. A request sequence guard drops any answer of an older
 * request even if its interruption lands late: an answer belongs to the exact query, language and
 * composition it was asked for and never replaces a newer one. A failed or refused request shows
 * no suggestions; the search form still submits.
 */
const askSuggestions = (
  request: {
    readonly compositionRevision: string;
    readonly locale: string;
    readonly query: string;
    readonly requestId: number;
  },
  onAnswer: (suggested: Suggested) => void,
) => {
  const asking = browserRuntime.runFork(
    Effect.sleep(SUGGESTION_DELAY).pipe(
      Effect.andThen(
        suggestResources(
          {
            compositionRevision: request.compositionRevision,
            purpose: 'suggestions',
            query: request.query,
          },
          { locale: request.locale },
        ).pipe(Effect.timeout(SUGGESTION_TIMEOUT), withBrowserTelemetry),
      ),
      Effect.matchEffect({
        // The search form still submits; the bar shows no suggestions for this text.
        onFailure: (error) =>
          Effect.logDebug('The search suggestions could not be read', error).pipe(
            Effect.as<readonly OntosSearchResult[]>([]),
          ),
        onSuccess: ({ suggestions }) => Effect.succeed<readonly OntosSearchResult[]>(suggestions),
      }),
      Effect.flatMap((suggestions) =>
        Effect.sync(() =>
          onAnswer({
            compositionRevision: request.compositionRevision,
            locale: request.locale,
            query: request.query,
            requestId: request.requestId,
            suggestions,
          }),
        ),
      ),
    ),
  );
  return () => {
    void browserRuntime.runPromise(Fiber.interrupt(asking));
  };
};

/** The suggestions of the text typed in the Shell search bar, only ever the ones of the current request context. */
export const useSearchSuggestions = (
  compositionRevision: string | undefined,
  value: string,
  locale: string,
): readonly OntosSearchResult[] => {
  const query = value.trim();
  const latestRequest = useRef(0);
  const [latestRequestId, setLatestRequestId] = useState(0);
  const [suggested, setSuggested] = useState<Suggested>(nothingSuggested);

  useEffect(() => {
    const requestId = latestRequest.current + 1;
    latestRequest.current = requestId;
    setLatestRequestId(requestId);
    if (compositionRevision === undefined || query.length < MIN_QUERY_LENGTH) {
      return unasked;
    }
    return askSuggestions({ compositionRevision, locale, query, requestId }, (answer) => {
      if (answer.requestId === latestRequest.current) {
        setSuggested(answer);
      }
    });
  }, [compositionRevision, locale, query]);

  return suggested.requestId === latestRequestId &&
    suggested.compositionRevision === compositionRevision &&
    suggested.locale === locale &&
    suggested.query === query
    ? suggested.suggestions
    : [];
};
