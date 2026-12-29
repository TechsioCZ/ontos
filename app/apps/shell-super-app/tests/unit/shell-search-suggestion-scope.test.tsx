// @rstest-environment happy-dom
import { acted, settle, waitUntil } from '@app/admin-ui/testing/module-ui';
import { cleanup, renderHook } from '@testing-library/react';
import { Deferred, Effect, Layer, Schema } from 'effect';
import { afterEach, expect, it as test } from 'effect-rstest';
import type { ReactNode } from 'react';

import type { OntosSearchSuggestionsResponse } from '../../shared/browser-api.ts';
import { ModuleIdSchema, ResourceIdSchema } from '../../shared/browser-api.ts';
import { useShellSearchSuggestions } from '../../src/routes/shell-search-suggestions.ts';

import { networkIdle, networkQuietExcept } from '@app/shared-contracts/testing/http-double';

import { makeShellBff } from '../support/shell-bff-double.ts';
import { ShellI18n, shellLocaleCopy } from '../support/shell-i18n.tsx';
import type { ShellLanguage } from '../support/shell-i18n.tsx';

const response: OntosSearchSuggestionsResponse = {
  suggestions: [
    {
      kind: 'resource',
      ref: {
        moduleId: Schema.decodeUnknownSync(ModuleIdSchema)('work.tasks'),
        resourceId: Schema.decodeUnknownSync(ResourceIdSchema)('dvorak-1'),
        resourceType: 'work.tasks.task',
      },
      title: 'Zavolat Dvořákovi',
    },
  ],
};

interface ScopeProps {
  readonly language: ShellLanguage;
  readonly revision: string | undefined;
}

const renderSuggestions = (initialProps: ScopeProps) => {
  let translations = shellLocaleCopy(initialProps.language);
  const view = renderHook(({ revision }: ScopeProps) => useShellSearchSuggestions(revision, 'scope-a'), {
    initialProps,
    wrapper: ({ children }: { readonly children: ReactNode }) => (
      <ShellI18n translations={translations}>{children}</ShellI18n>
    ),
  });
  return {
    rerender: (props: ScopeProps) => {
      translations = shellLocaleCopy(props.language);
      view.rerender(props);
    },
    result: view.result,
  };
};

afterEach(cleanup);

const initial = { language: 'en', revision: 'a'.repeat(64) } as const;
const transitions = [
  { change: 'composition', language: 'en', revision: 'b'.repeat(64) },
  { change: 'language', language: 'cs', revision: initial.revision },
] as const;

test.live.each(transitions)(
  'changing $change rejects late answers for identical text and clears shown results',
  (next) =>
    Effect.gen(function* staleResponseCannotWin() {
      const release = yield* Deferred.make<OntosSearchSuggestionsResponse>();
      const received = yield* Deferred.make<boolean>();
      const answered = yield* Deferred.make<boolean>();
      let requests = 0;
      const bff = makeShellBff({
        suggestions: () => {
          requests += 1;
          return requests === 1
            ? Deferred.succeed(received, true).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.tap(() => Deferred.succeed(answered, true)),
              )
            : Effect.succeed(response);
        },
      });
      yield* Layer.build(bff.browser);
      const { rerender, result } = renderSuggestions(initial);
      yield* acted(() => result.current.handleQueryChange('dvorak'));
      yield* Deferred.await(received);
      yield* networkQuietExcept(1);
      expect(result.current.state.status).toBe('loading');
      rerender(next);
      expect(result.current.state.status).toBe('idle');
      yield* acted(() => result.current.handleQueryChange('dvorak'));
      yield* waitUntil(() => result.current.state.status === 'ready');
      yield* Deferred.succeed(release, {
        suggestions: response.suggestions.map((hit) => ({ ...hit, title: 'Old result' })),
      });
      yield* Deferred.await(answered);
      yield* networkIdle;
      yield* settle;
      expect(result.current.state).toEqual({
        groups: [{ moduleId: 'work.tasks', suggestions: response.suggestions }],
        query: 'dvorak',
        status: 'ready',
      });
      expect(bff.requests.map(({ acceptLanguage, body, endpoint }) => ({ acceptLanguage, body, endpoint }))).toEqual([
        {
          acceptLanguage: 'en',
          body: { compositionRevision: initial.revision, purpose: 'suggestions', query: 'dvorak' },
          endpoint: 'suggestions',
        },
        {
          acceptLanguage: next.language,
          body: { compositionRevision: next.revision, purpose: 'suggestions', query: 'dvorak' },
          endpoint: 'suggestions',
        },
      ]);
      rerender(initial);
      expect(result.current.state.status).toBe('idle');
    }),
);
