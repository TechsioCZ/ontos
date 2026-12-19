import { Effect, Match, Option, Schema } from 'effect';
import { Url, UrlParams } from 'effect/http';

import type { OntosSearchResponse, OntosSearchResult } from '../../../../shared/browser-api.ts';
import { searchResources } from '../../../api/auth-client.ts';
import { browserRuntime } from '../../../runtime/browser-effect-runtime.ts';
import { shellAuthenticationClientOptionsFromRequest } from '../../shell-authentication-client-options.ts';
import { loadHomePageModel } from '../home-page-model.ts';
import type { HomePageModel } from '../home-page-model.ts';

interface SearchLoaderArguments {
  readonly request: Request;
}

export type SearchPageModel =
  | {
      readonly query: string;
      readonly shell: HomePageModel;
      readonly state: 'reload_required' | 'selection_required' | 'unavailable';
    }
  | {
      readonly nextPageHref?: string;
      readonly query: string;
      readonly response: OntosSearchResponse;
      readonly shell: HomePageModel;
      readonly state: 'ready';
    };

/** The hits of one module on the search page, under the module's navigation label. */
export interface SearchResultGroup {
  readonly label: string;
  readonly moduleId: string;
  readonly results: readonly OntosSearchResult[];
}

/**
 * The page's hits grouped by module, the groups in the order their first hit ranks and each
 * group's hits in rank order. A module the navigation does not name is labelled by its id.
 */
export const groupSearchResults = (
  results: readonly OntosSearchResult[],
  navigation: readonly { readonly label: string; readonly moduleId: string }[],
): readonly SearchResultGroup[] => {
  const labels = new Map(navigation.map(({ label, moduleId }) => [moduleId, label]));
  const moduleIds = [...new Set(results.map(({ ref }) => ref.moduleId))];
  return moduleIds.map((moduleId) => ({
    label: labels.get(moduleId) ?? moduleId,
    moduleId,
    results: results.filter(({ ref }) => ref.moduleId === moduleId),
  }));
};

export const searchPageHref = (pathname: string, query: string, cursor: string): string =>
  `${pathname}?${new URLSearchParams({ cursor, q: query }).toString()}`;

const SearchRouteSearch = Schema.Struct({
  cursor: Schema.optionalKey(Schema.String),
  q: Schema.optionalKey(Schema.String),
});

export const loader = ({ request }: SearchLoaderArguments): Promise<SearchPageModel> => {
  const url = new URL(request.url);
  const search = Url.urlParams(url).pipe(
    UrlParams.toRecord,
    Schema.decodeOption(SearchRouteSearch),
    Option.getOrElse((): typeof SearchRouteSearch.Type => ({})),
  );
  const query = (search.q ?? '').trim();
  const { cursor } = search;
  return browserRuntime.runPromise(
    loadHomePageModel(request).pipe(
      Effect.timeout('30 seconds'),
      Effect.flatMap((shell) => {
        if (shell.state !== 'authenticated') {
          return Effect.succeed<SearchPageModel>({
            query,
            shell,
            state: shell.state === 'anonymous' ? 'selection_required' : shell.state,
          });
        }
        if (shell.contextState !== 'authenticated' || shell.compositionRevision === undefined) {
          return Effect.succeed<SearchPageModel>({
            query,
            shell,
            state: 'selection_required',
          });
        }
        const { compositionRevision } = shell;
        if (query.length === 0) {
          return Effect.succeed<SearchPageModel>({
            query,
            response: { partial: false, reports: [], results: [], total: 0 },
            shell,
            state: 'ready',
          });
        }
        return shellAuthenticationClientOptionsFromRequest(request).pipe(
          Effect.flatMap((options) =>
            searchResources(
              cursor === undefined ? { compositionRevision, query } : { compositionRevision, cursor, query },
              options,
            ),
          ),
          Effect.map((response): SearchPageModel => {
            const model = { query, response, shell, state: 'ready' } as const;
            return response.next === undefined
              ? model
              : { ...model, nextPageHref: searchPageHref(url.pathname, query, response.next) };
          }),
          Effect.matchEffect({
            onFailure: (error) =>
              Effect.succeed<SearchPageModel>({
                query,
                shell,
                state: Match.value(error).pipe(
                  Match.tag('ShellReloadRequiredProblem', () => 'reload_required' as const),
                  Match.tag(
                    'ShellAuthenticationRequiredProblem',
                    'ShellSelectionRequiredProblem',
                    () => 'selection_required' as const,
                  ),
                  Match.tag(
                    'ConfigError',
                    'HttpClientError',
                    'SchemaError',
                    'ShellCapabilityUnavailableProblem',
                    'ShellInternalProblem',
                    'ShellInvalidRequestProblem',
                    'ShellPolicyConflictProblem',
                    'ShellPolicyUnprocessableProblem',
                    'ShellPreconditionRequiredProblem',
                    'ShellRateLimitedProblem',
                    'ShellSearchRestartRequiredProblem',
                    'ShellTargetForbiddenProblem',
                    'ShellTargetNotFoundProblem',
                    () => 'unavailable' as const,
                  ),
                  Match.exhaustive,
                ),
              }),
            onSuccess: Effect.succeed,
          }),
        );
      }),
    ),
    { signal: request.signal },
  );
};
