import { Duration, Effect, Predicate, Schema } from 'effect';
import type { ComponentType } from 'react';
import type { ResolvedModuleTarget } from '../../shared/browser-api.ts';
import { reportModuleEntrypointFailure } from '../module-diagnostics.ts';
import {
  moduleEntrypointLoadIdentity,
  ModuleEntrypointNamespaceSchema,
  pinBrowserModuleTarget,
  settleModuleEntrypointLoads,
} from './module-entrypoint-loader.ts';
import type { ModuleEntrypointNamespace } from './module-entrypoint-loader.ts';

type ApprovedModulePageComponent = ComponentType<{
  readonly routeParams: Readonly<Record<string, string>>;
  readonly target: ResolvedModuleTarget;
}>;

const ApprovedModulePageComponentSchema = Schema.declare<ApprovedModulePageComponent>(
  (value): value is ApprovedModulePageComponent => Predicate.isFunction(value),
);
const RemotePageModuleSchema = Schema.Struct({ default: ApprovedModulePageComponentSchema });

export type RemoteState =
  | {
      readonly reason: 'incompatible' | 'reload_required' | 'timeout' | 'unavailable';
      readonly state: 'unavailable';
    }
  | {
      readonly Component: ApprovedModulePageComponent;
      readonly state: 'ready';
    };

export const loadRemotePage = (target: ResolvedModuleTarget) => {
  if (import.meta.env.MODERN_TARGET === 'browser') {
    const browserFederationRuntime = Effect.tryPromise(() => import('@module-federation/modern-js-v3/runtime')).pipe(
      Effect.timeout('5 seconds'),
    );
    return pinBrowserModuleTarget(target, document).pipe(
      Effect.andThen(browserFederationRuntime),
      Effect.flatMap(({ getInstance }) => {
        const host = getInstance((instance) => instance.name === 'shellSuperApp');
        if (host === undefined || host === null) {
          return reportModuleEntrypointFailure(moduleEntrypointLoadIdentity(target).owner, 'initialization', {
            message: 'Federation host shellSuperApp is unavailable',
          }).pipe(Effect.as<RemoteState>({ reason: 'unavailable', state: 'unavailable' }));
        }
        const { federation } = target;
        if (federation.remoteName === host.name) {
          return Effect.succeed<RemoteState>({ reason: 'incompatible', state: 'unavailable' });
        }
        return settleModuleEntrypointLoads([
          {
            contract: RemotePageModuleSchema,
            identity: target,
            load: () =>
              Effect.tryPromise(() => {
                host.registerRemotes([{ entry: federation.manifest.url, name: federation.remoteName }]);
                return host.loadRemote<ModuleEntrypointNamespace>(
                  `${federation.remoteName}/${federation.expose.slice(2)}`,
                );
              }).pipe(
                // Caller deadlines belong to the scheduler; uncancellable SDK work keeps its physical slot.
                Effect.timeoutOrElse({ duration: Duration.infinity, orElse: () => Effect.never }),
                Effect.flatMap(Schema.decodeUnknownEffect(ModuleEntrypointNamespaceSchema)),
              ),
            loadIdentity: moduleEntrypointLoadIdentity(target),
          },
        ]).pipe(
          Effect.map(([result]): RemoteState => {
            if (result === undefined) {
              return { reason: 'unavailable', state: 'unavailable' };
            }
            if (result.state === 'unavailable') {
              return result;
            }
            return { Component: result.value.default, state: 'ready' };
          }),
        );
      }),
      Effect.tapError((failure) =>
        reportModuleEntrypointFailure(moduleEntrypointLoadIdentity(target).owner, 'initialization', failure),
      ),
      Effect.catchTags({
        BrowserModuleRevisionConflict: () =>
          Effect.succeed<RemoteState>({ reason: 'reload_required', state: 'unavailable' }),
        TimeoutError: () => Effect.succeed<RemoteState>({ reason: 'timeout', state: 'unavailable' }),
        UnknownError: () => Effect.succeed<RemoteState>({ reason: 'unavailable', state: 'unavailable' }),
      }),
    );
  }
  return Effect.interrupt;
};
