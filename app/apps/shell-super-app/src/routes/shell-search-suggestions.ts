import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Effect, Predicate } from 'effect';
import { useEffect, useRef, useState } from 'react';

import type { OntosSearchResult } from '../../shared/browser-api.ts';
import { suggestResources } from '../api/auth-client.ts';
import type { ShellSearchSuggestionsClientError } from '../api/auth-client.ts';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';

/** The typeahead hits of one module, in the order OntOS Search ranked them. */
export interface ShellSearchSuggestionGroup {
  readonly moduleId: string;
  readonly suggestions: readonly OntosSearchResult[];
}

export type ShellSearchSuggestionsState =
  | { readonly status: 'idle' }
  | { readonly query: string; readonly status: 'loading' }
  | { readonly failure: ShellSearchSuggestionsClientError; readonly query: string; readonly status: 'unavailable' }
  /** The person's Roles do not include search here: said plainly, and not asked again in this scope. */
  | { readonly query: string; readonly status: 'forbidden' }
  | { readonly groups: readonly ShellSearchSuggestionGroup[]; readonly query: string; readonly status: 'ready' };

/** Core matches a word prefix from two characters on; Enter still searches shorter text on the results page. */
export const SUGGESTION_MINIMUM_QUERY_LENGTH = 2;

/** Groups the typeahead hits by module, the groups in the order their first hit ranks. */
export const groupShellSearchSuggestions = (
  suggestions: readonly OntosSearchResult[],
): readonly ShellSearchSuggestionGroup[] =>
  [...new Set(suggestions.map(({ ref }) => ref.moduleId))].map((moduleId) => ({
    moduleId,
    suggestions: suggestions.filter(({ ref }) => ref.moduleId === moduleId),
  }));

const idleSuggestionsState: ShellSearchSuggestionsState = { status: 'idle' };

interface PendingSuggestionRequest {
  readonly controller: AbortController;
  readonly scope: string;
}

interface ScopedSuggestionState {
  readonly scope: string;
  readonly state: ShellSearchSuggestionsState;
}

/** The trusted Shell scope key and the reader's language jointly name the answer an in-flight search belongs to. */
const suggestionScopeKey = (
  scopeKey: string,
  compositionRevision: string | undefined,
  language: string | undefined,
): string => `${scopeKey}\u0000${compositionRevision ?? ''}\u0000${language ?? ''}`;

/**
 * Typeahead for the top-bar search. Every eligible change asks OntOS Search at once: it aborts the previous request,
 * and only the latest request's answer may be applied. A new trusted scope (tenant, company, principal, composition
 * or language) drops the old answer before paint and aborts the old request.
 */
export const useShellSearchSuggestions = (compositionRevision: string | undefined, scopeKey: string | undefined) => {
  const { language } = useModernI18n();
  const scope = suggestionScopeKey(scopeKey ?? 'missing-principal', compositionRevision, language);
  const [scoped, setScoped] = useState<ScopedSuggestionState>(() => ({ scope, state: idleSuggestionsState }));
  const pending = useRef<PendingSuggestionRequest | null>(null);
  // Adjust state while rendering, before an answer from the previous scope can ever paint.
  if (scoped.scope !== scope) {
    setScoped({ scope, state: idleSuggestionsState });
  }
  const state = scoped.scope === scope ? scoped.state : idleSuggestionsState;

  const cancel = () => {
    pending.current?.controller.abort();
    pending.current = null;
  };

  const apply = (next: ShellSearchSuggestionsState) => {
    setScoped({ scope, state: next });
  };

  const handleQueryChange = (value: string) => {
    const query = value.trim();
    cancel();
    if (compositionRevision === undefined || scopeKey === undefined || query.length < SUGGESTION_MINIMUM_QUERY_LENGTH) {
      apply(idleSuggestionsState);
      return;
    }
    // Search is a right of its own; once this scope refused it, typing asks nothing more.
    if (state.status === 'forbidden') {
      apply({ query, status: 'forbidden' });
      return;
    }
    const controller = new AbortController();
    const requestScope = scope;
    pending.current = { controller, scope: requestScope };
    apply({ query, status: 'loading' });
    void browserRuntime.runPromiseExit(
      suggestResources({ compositionRevision, purpose: 'suggestions', query }, { locale: language ?? '' }).pipe(
        Effect.match({
          onFailure: (failure): ShellSearchSuggestionsState =>
            Predicate.isTagged(failure, 'ShellTargetForbiddenProblem')
              ? { query, status: 'forbidden' }
              : { failure, query, status: 'unavailable' },
          onSuccess: ({ suggestions }): ShellSearchSuggestionsState => ({
            groups: groupShellSearchSuggestions(suggestions),
            query,
            status: 'ready',
          }),
        }),
        Effect.flatMap((next) =>
          Effect.sync(() => {
            if (pending.current?.controller === controller) {
              setScoped({ scope: requestScope, state: next });
            }
          }),
        ),
      ),
      { signal: controller.signal },
    );
  };

  const handleDismiss = () => {
    cancel();
    apply(idleSuggestionsState);
  };

  // The derived state already hides the previous answer; this releases the request that produced it.
  useEffect(() => {
    const request = pending.current;
    if (request !== null && request.scope !== scope) {
      request.controller.abort();
      pending.current = null;
    }
  }, [scope]);

  // Leaving the header (sign-out, navigation) must not leave a request running or apply its answer afterwards.
  useEffect(
    () => () => {
      pending.current?.controller.abort();
      pending.current = null;
    },
    [],
  );

  return { handleDismiss, handleQueryChange, state };
};
