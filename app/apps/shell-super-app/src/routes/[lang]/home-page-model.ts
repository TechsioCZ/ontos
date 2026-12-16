import { getDocumentCompositionRevision, pinDocumentCompositionRevision } from '@app/shared-contracts';
import { Effect, Match } from 'effect';

import type {
  AvailableTenant,
  LegalEntityChoice,
  SafeAuthenticatedIdentity,
  SafeTenantIdentity,
  ShellNavigationItem,
  ShellUnavailableDeployment,
} from '../../../shared/browser-api.ts';
import { availableLegalEntities, availableTenants, currentSession, shellComposition } from '../../api/auth-client.ts';
import type { AvailableTenantsClientError, ShellAuthenticationClientOptions } from '../../api/auth-client.ts';
import { reportHomeLoaderFailure } from '../../api/loader-diagnostics.ts';
import { browserRuntime } from '../../runtime/browser-effect-runtime.ts';
import { shellAuthenticationClientOptionsFromRequest } from '../shell-authentication-client-options.ts';
import { readShellTheme } from '../tenant-theme.ts';
import type { ShellTheme } from '../tenant-theme.ts';

interface HomeLoaderArguments {
  readonly request: Request;
}

export interface AnonymousHomePageModel {
  readonly state: 'anonymous';
}

export interface UnavailableHomePageModel {
  readonly state: 'unavailable';
}

export interface ReloadRequiredHomePageModel {
  readonly state: 'reload_required';
}

export interface AuthenticatedHomePageModel {
  readonly compositionRevision?: string;
  readonly contextState: 'access_blocked' | 'authenticated' | 'selection_required';
  readonly identity: SafeTenantIdentity;
  readonly legalEntities:
    | {
        readonly items: readonly LegalEntityChoice[];
        readonly state: 'available';
      }
    | { readonly items: readonly []; readonly state: 'unavailable' };
  readonly navigation:
    | {
        readonly items: readonly ShellNavigationItem[];
        readonly state: 'available';
        readonly unavailableDeployments: readonly ShellUnavailableDeployment[];
      }
    | {
        readonly items: readonly [];
        readonly state: 'unavailable';
        readonly unavailableDeployments: readonly [];
      };
  readonly selectedLegalEntityId?: SafeAuthenticatedIdentity['legalEntityId'];
  readonly state: 'authenticated';
  readonly tenants:
    | {
        readonly items: readonly AvailableTenant[];
        readonly state: 'available';
      }
    | {
        readonly items: readonly [AvailableTenant];
        readonly state: 'unavailable';
      };
  /** The tenant's theme, as Core answers it: Business for a tenant without an attachment. */
  readonly theme: ShellTheme;
}

export type HomePageModel =
  | AnonymousHomePageModel
  | AuthenticatedHomePageModel
  | ReloadRequiredHomePageModel
  | UnavailableHomePageModel;

const anonymousModel: AnonymousHomePageModel = { state: 'anonymous' };
const unavailableModel: UnavailableHomePageModel = { state: 'unavailable' };
const reloadRequiredModel: ReloadRequiredHomePageModel = { state: 'reload_required' };

const unavailableTenants = (tenantId: SafeTenantIdentity['tenantId']) => ({
  items: [{ name: tenantId, tenantId }] as const,
  state: 'unavailable' as const,
});

const tenantRead = (error: AvailableTenantsClientError, tenantId: SafeTenantIdentity['tenantId']) =>
  Match.value(error).pipe(
    Match.tag('TenantAuthenticationRequiredProblem', (problem) => Effect.fail(problem)),
    Match.tag('HttpClientError', 'SchemaError', 'TenantCapabilityUnavailableProblem', 'TenantInternalProblem', () =>
      Effect.succeed(unavailableTenants(tenantId)),
    ),
    Match.exhaustive,
  );

export const loadHomePageWith = Effect.fn('HomePageModel.loadHomePageModel')(
  function* loadHomePageModelEffect<A>(
    request: Request,
    loadPage: (revision: string, options: ShellAuthenticationClientOptions) => Effect.Effect<A>,
  ) {
    const options = yield* shellAuthenticationClientOptionsFromRequest(request);
    const session = yield* currentSession(options);
    if (session.state === 'anonymous') {
      return { shell: anonymousModel };
    }
    const composedPage = Effect.gen(function* composePage() {
      if (session.state !== 'authenticated') {
        return null;
      }
      const documentRevision = request.headers.get('x-ontos-composition-revision') ?? undefined;
      const requestedRevision = yield* getDocumentCompositionRevision().pipe(
        Effect.catchTag('DocumentCompositionRevisionError', (error) =>
          error.reason === 'uninitialized' || error.reason === 'document-unavailable'
            ? Effect.succeed(documentRevision)
            : Effect.fail(error),
        ),
      );
      const navigation = Effect.gen(function* readNavigation() {
        const composition = yield* shellComposition(
          requestedRevision === undefined ? {} : { compositionRevision: requestedRevision },
          options,
        );
        if (composition.state !== 'available') {
          return yield* Effect.fail({ _tag: 'CompositionUnavailable' as const });
        }
        if ('document' in globalThis) {
          yield* pinDocumentCompositionRevision(composition.compositionRevision, globalThis.document);
        }
        return composition;
      });
      // A host-pinned document already knows the revision. Both reads authorize independently;
      // never return the page if navigation fails or the release changed.
      if (documentRevision !== undefined && documentRevision === requestedRevision) {
        return yield* Effect.all(
          { composition: navigation, page: loadPage(documentRevision, options) },
          { concurrency: 2 },
        );
      }
      const composition = yield* navigation;
      const page = yield* loadPage(composition.compositionRevision, options);
      return { composition, page };
    });
    const legalEntities =
      session.state === 'authenticated'
        ? availableLegalEntities(options).pipe(
            Effect.map((response) => ({
              items: response.legalEntities,
              state: 'available' as const,
            })),
            Effect.orElseSucceed(() => ({
              items: [] as const,
              state: 'unavailable' as const,
            })),
          )
        : Effect.succeed({
            items: session.state === 'selection_required' ? session.availableLegalEntities : ([] as const),
            state: 'available' as const,
          });
    return yield* Effect.all(
      {
        composed: composedPage,
        legalEntities,
        tenants: availableTenants(options).pipe(
          Effect.map(({ tenants }) => ({
            items: tenants,
            state: 'available' as const,
          })),
          Effect.matchEffect({
            onFailure: (error) => tenantRead(error, session.identity.tenantId),
            onSuccess: Effect.succeed,
          }),
        ),
        theme: readShellTheme(options),
      },
      { concurrency: 4 },
    ).pipe(
      Effect.map(({ composed, legalEntities: choices, tenants, theme }) => {
        const shell: AuthenticatedHomePageModel = {
          contextState: session.state,
          identity: session.identity,
          legalEntities: choices,
          navigation: {
            items: composed?.composition.navigation ?? [],
            state: 'available',
            unavailableDeployments: composed?.composition.unavailableDeployments ?? [],
          },
          state: 'authenticated',
          tenants,
          theme,
        };
        if (session.state !== 'authenticated' || composed === null) {
          return { shell };
        }
        return {
          page: composed.page,
          shell: {
            ...shell,
            compositionRevision: composed.composition.compositionRevision,
            selectedLegalEntityId: session.identity.legalEntityId,
          },
        };
      }),
    );
  },
  (effect, request: Request) =>
    effect.pipe(
      Effect.catchTag('CompositionUnavailable', () => Effect.succeed({ shell: unavailableModel })),
      Effect.matchEffect({
        onFailure: Effect.fn('HomePageModel.reportUnavailableHome')(function* reportUnavailableHome(problem) {
          const model = Match.value(problem).pipe(
            Match.tag('InvalidCredentialsProblem', 'TenantAuthenticationRequiredProblem', () => anonymousModel),
            Match.tag('DocumentCompositionRevisionError', 'ShellReloadRequiredProblem', () => reloadRequiredModel),
            Match.tag(
              'AuthenticationInternalProblem',
              'AuthenticationUnavailableProblem',
              'ConfigError',
              'HttpClientError',
              'OntosIdentityForbiddenProblem',
              'SchemaError',
              'ShellAuthenticationRequiredProblem',
              'ShellCapabilityUnavailableProblem',
              'ShellInternalProblem',
              'ShellInvalidRequestProblem',
              'ShellPolicyConflictProblem',
              'ShellPolicyUnprocessableProblem',
              'ShellPreconditionRequiredProblem',
              'ShellRateLimitedProblem',
              'ShellTargetForbiddenProblem',
              'ShellTargetNotFoundProblem',
              () => unavailableModel,
            ),
            Match.exhaustive,
          );
          if (model.state === 'unavailable') {
            yield* reportHomeLoaderFailure(problem, request);
          }
          return { shell: model };
        }),
        onSuccess: Effect.succeed,
      }),
    ),
);

export const loadHomePageModel = (request: Request): Effect.Effect<HomePageModel> =>
  loadHomePageWith(request, () => Effect.void).pipe(Effect.map(({ shell }) => shell));

export const loader = ({ request }: HomeLoaderArguments): Promise<HomePageModel> =>
  browserRuntime.runPromise(loadHomePageModel(request), {
    signal: request.signal,
  });
