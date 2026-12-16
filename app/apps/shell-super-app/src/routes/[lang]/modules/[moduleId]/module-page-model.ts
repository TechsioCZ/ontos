import { Effect, Match, Result, Schema } from 'effect';
import type { Cause } from 'effect';

import { ResolveModuleTargetPayloadSchema } from '../../../../../shared/browser-api.ts';
import type { ResolvedModuleTarget } from '../../../../../shared/browser-api.ts';
import { resolveModuleTarget } from '../../../../api/auth-client.ts';
import type { ShellTargetClientError } from '../../../../api/auth-client.ts';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { loadHomePageWith } from '../../home-page-model.ts';
import type { HomePageModel } from '../../home-page-model.ts';

interface ModuleTargetLoaderArguments {
  readonly canonicalPath?: string;
  readonly params?: {
    readonly entrypointKey?: string;
    readonly moduleId: string;
  };
  readonly request: Request;
}

export type ModulePageRouteParams = Readonly<Record<string, string>>;

export type ModuleTargetPageModel =
  | {
      readonly shell: HomePageModel;
      readonly state: 'forbidden' | 'not_found' | 'reload_required' | 'selection_required' | 'unavailable';
    }
  | {
      readonly routeParams: ModulePageRouteParams;
      readonly shell: HomePageModel;
      readonly state: 'resolved';
      readonly target: ResolvedModuleTarget;
    };

const safeState = (error: ShellTargetClientError, shell: HomePageModel): ModuleTargetPageModel =>
  Match.value(error).pipe(
    Match.tag('ShellReloadRequiredProblem', () => ({ shell, state: 'reload_required' as const })),
    Match.tag('ShellAuthenticationRequiredProblem', 'ShellSelectionRequiredProblem', () => ({
      shell,
      state: 'selection_required' as const,
    })),
    Match.tag('ShellTargetForbiddenProblem', () => ({
      shell,
      state: 'forbidden' as const,
    })),
    Match.tag('ShellTargetNotFoundProblem', () => ({
      shell,
      state: 'not_found' as const,
    })),
    Match.tag(
      'HttpClientError',
      'SchemaError',
      'ShellCapabilityUnavailableProblem',
      'ShellInternalProblem',
      'ShellInvalidRequestProblem',
      'ShellPolicyConflictProblem',
      'ShellPolicyUnprocessableProblem',
      'ShellPreconditionRequiredProblem',
      'ShellRateLimitedProblem',
      () => ({ shell, state: 'unavailable' as const }),
    ),
    Match.exhaustive,
  );

export const loadModulePageModel = ({
  canonicalPath,
  params,
  request,
}: ModuleTargetLoaderArguments): Effect.Effect<ModuleTargetPageModel, Cause.TimeoutError> =>
  loadHomePageWith(request, (compositionRevision, options) =>
    Schema.decodeUnknownEffect(ResolveModuleTargetPayloadSchema)({
      ...(import.meta.env.MODERN_TARGET === 'browser'
        ? { compositionRevision }
        : { compositionRevision, documentLanguage: new URL(request.url).pathname.split('/')[1] }),
      ...(canonicalPath === undefined ? params : { canonicalPath }),
    }).pipe(
      Effect.flatMap((payload) => resolveModuleTarget(payload, options)),
      Effect.result,
    ),
  ).pipe(
    Effect.timeout('30 seconds'),
    Effect.map((model): ModuleTargetPageModel => {
      const { shell } = model;
      if (shell.state !== 'authenticated') {
        return { shell, state: shell.state === 'anonymous' ? 'selection_required' : shell.state };
      }
      if (!('page' in model)) {
        return { shell, state: 'selection_required' };
      }
      const { page } = model;
      if (Result.isFailure(page)) {
        return safeState(page.failure, shell);
      }
      const target = page.success;
      return target.compositionRevision === shell.compositionRevision
        ? { routeParams: target.routeParameters, shell, state: 'resolved', target }
        : { shell, state: 'reload_required' };
    }),
  );

export const loader = (input: ModuleTargetLoaderArguments): Promise<ModuleTargetPageModel> =>
  browserRuntime.runPromise(loadModulePageModel(input), {
    signal: input.request.signal,
  });
