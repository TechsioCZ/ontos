import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { CatchBoundary, useLoaderData, useNavigate } from '@modern-js/plugin-tanstack/runtime';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Schema } from 'effect';
import { Suspense, use, useEffect, useMemo } from 'react';
import type { Usable } from 'react';

import { renderElement } from '../../../module-document.ts';
import { loadRemotePage } from '../../../load-remote-page.ts';
import type { RemoteState } from '../../../load-remote-page.ts';
import { useHydrated } from '../../../use-hydrated.ts';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { reportModuleEntrypointFailure } from '../../../../module-diagnostics.ts';
import { moduleEntrypointLoadIdentity } from '../../../module-entrypoint-loader.ts';
import { ModuleRenderFailure } from '../../../module-render-failure.tsx';
import { ShellContentLayout } from '../../../shell-content-layout.tsx';
import { useShellControls } from '../../../use-shell-controls.ts';
import type { ModuleTargetPageModel } from './module-page-model.ts';

type ResolvedModel = Extract<ModuleTargetPageModel, { state: 'resolved' }>;

// React keeps the server DOM in this Suspense boundary until the admitted browser
// remote is ready to hydrate it. The Shell server never imports an owner component.
const RemotePage = ({ model, pending }: { readonly model: ResolvedModel; readonly pending: Usable<RemoteState> }) => {
  const { t } = useModernI18n();
  const remote = use(pending);
  const hydrated = useHydrated();
  return remote.state === 'ready' ? (
    <div data-module-ready={hydrated}>
      <remote.Component routeParams={model.routeParams} target={model.target} />
    </div>
  ) : (
    <StatusText aria-live="polite" showIcon status="error">
      {t(`shell.moduleTarget.${remote.reason}`)}
    </StatusText>
  );
};

const ResolvedTarget = ({ model }: { readonly model: ResolvedModel }) => {
  const { t } = useModernI18n();
  const pending = useMemo(() => ({ target: model.target, ...Promise.withResolvers<RemoteState>() }), [model.target]);
  useEffect(() => {
    const controller = new AbortController();
    if (import.meta.env.MODERN_TARGET === 'browser') {
      const load = loadRemotePage(pending.target).pipe(
        Effect.tap((result) => Effect.sync(() => pending.resolve(result))),
      );
      void browserRuntime.runPromiseExit(load, { signal: controller.signal });
    }
    return () => controller.abort();
  }, [pending]);

  const loading = (
    <StatusText aria-live="polite" showIcon status="default">
      {t('shell.moduleTarget.loading')}
    </StatusText>
  );
  const initial = model.target.initialPage;
  const serverPage = () =>
    initial === undefined ? loading : <div data-module-ready={false}>{renderElement(initial)}</div>;
  return (
    <Suspense fallback={loading}>
      {import.meta.env.MODERN_TARGET === 'browser' ? (
        <RemotePage model={model} pending={pending.promise} />
      ) : (
        serverPage()
      )}
    </Suspense>
  );
};

interface ModuleTargetViewProps {
  readonly initialModel: ModuleTargetPageModel;
}

// Framework integration adapter: the boundary reports the error through onCatch.
const ModuleRenderError = () => {
  const navigate = useNavigate();
  const handleReload = () => {
    void browserRuntime.runPromiseExit(
      Effect.tryPromise(() => navigate({ reloadDocument: true, to: '.' })).pipe(Effect.timeout('10 seconds')),
    );
  };
  return <ModuleRenderFailure onReload={handleReload} />;
};

export const ModuleTargetView = ({ initialModel }: ModuleTargetViewProps) => {
  const { t } = useModernI18n();
  const model = initialModel;
  const controls = useShellControls(model.shell.state === 'authenticated' ? model.shell : undefined);
  if (model.shell.state !== 'authenticated') {
    let message = 'shell.moduleTarget.selection_required';
    if (model.shell.state === 'reload_required') {
      message = 'shell.moduleTarget.reload_required';
    } else if (model.shell.state === 'unavailable') {
      message = 'shell.dashboard.unavailable';
    }
    return (
      <main className="mx-auto grid w-full max-w-5xl gap-300 px-200 py-400">
        <StatusText aria-live="polite" showIcon status="error">
          {t(message)}
        </StatusText>
      </main>
    );
  }
  const status = controls.reloadRequired ? 'reload_required' : model.state;
  const content =
    model.state === 'resolved' && !controls.reloadRequired ? (
      <CatchBoundary
        errorComponent={ModuleRenderError}
        getResetKey={() => moduleEntrypointLoadIdentity(model.target).result}
        onCatch={(error) => {
          void browserRuntime.runPromiseExit(
            reportModuleEntrypointFailure(
              moduleEntrypointLoadIdentity(model.target).owner,
              'render',
              Schema.is(Schema.ErrorInstance())(error) ? error : { message: 'Remote render threw a non-Error value' },
            ),
          );
        }}
      >
        <ResolvedTarget model={model} />
      </CatchBoundary>
    ) : (
      <StatusText aria-live="polite" showIcon status="error">
        {t(`shell.moduleTarget.${status}`)}
      </StatusText>
    );
  return (
    <ShellContentLayout
      controls={controls}
      shell={model.shell}
      {...(model.state === 'resolved' ? { currentModuleId: model.target.moduleId } : {})}
    >
      {content}
    </ShellContentLayout>
  );
};

const ModuleTargetPage = () => {
  const initialModel: ModuleTargetPageModel = useLoaderData({
    from: '/$lang/modules/$moduleId',
    structuralSharing: false,
  });
  return <ModuleTargetView initialModel={initialModel} />;
};

export default ModuleTargetPage;
