import { Effect, Match, Option, Schema } from 'effect';
import { Url, UrlParams } from 'effect/http';

import type { OntosSearchResponse, OntosSearchResult } from '../../../../shared/browser-api.ts';
import { searchResources } from '../../../api/auth-client.ts';
import { browserRuntime } from '../../../runtime/browser-effect-runtime.ts';
import { shellAuthenticationClientOptionsFromRequest } from '../../shell-authentication-client-options.ts';
import { searchResourceTypeLabel } from '../../search-resource-type-labels.ts';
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

/** The hits of one kind of record on the search page, under that kind's name. */
export interface SearchResultGroup {
  /** The kind's name in the reader's language; absent for a kind the Shell has no name for. */
  readonly label: string | undefined;
  readonly moduleId: string;
  readonly resourceType: string;
  readonly results: readonly OntosSearchResult[];
}

const kindKey = ({ ref }: OntosSearchResult): string => `${ref.moduleId}\u0000${ref.resourceType}`;

/**
 * The page's hits grouped by kind of record (the module and resource type that own them), the groups in the order
 * their first hit ranks and each group's hits in rank order.
 */
export const groupSearchResults = (
  results: readonly OntosSearchResult[],
  language: string | undefined,
): readonly SearchResultGroup[] => {
  const keys = [...new Set(results.map(kindKey))];
  return keys.flatMap((groupKey) => {
    const members = results.filter((result) => kindKey(result) === groupKey);
    const [first] = members;
    return first === undefined
      ? []
      : [
          {
            label: searchResourceTypeLabel(first.ref.resourceType, language),
            moduleId: first.ref.moduleId,
            resourceType: first.ref.resourceType,
            results: members,
          },
        ];
  });
};

/** What an incomplete answer tells the reader. */
export interface IncompleteSearchNotice {
  readonly names: readonly string[];
  readonly preparing: boolean;
}

/**
 * What an incomplete answer tells the reader: the agendas it did not cover, named in the reader's language, and
 * whether any is only still being prepared. A report names a kind of record, or a whole module when it names none.
 */
export const incompleteSearchNotice = (
  reports: OntosSearchResponse['reports'],
  language: string | undefined,
  moduleLabel: (moduleId: string) => string | undefined,
): IncompleteSearchNotice => {
  const covered = reports.filter(({ state }) => state !== 'nothing-to-search');
  const names = covered.map(
    ({ moduleId, resourceType }) =>
      (resourceType === undefined ? undefined : searchResourceTypeLabel(resourceType, language)) ??
      moduleLabel(moduleId) ??
      moduleId,
  );
  return {
    names: [...new Set(names)],
    preparing: covered.length > 0 && covered.every(({ state }) => state === 'not-ready'),
  };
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
