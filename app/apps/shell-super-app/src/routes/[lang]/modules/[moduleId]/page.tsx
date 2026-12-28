import type { ModulePageProps } from '@app/shared-contracts/page-data';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { CatchBoundary, useLoaderData, useNavigate } from '@modern-js/plugin-tanstack/runtime';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, MutableHashMap, Option, Schema } from 'effect';
import { Suspense, use, useEffect, useState, useSyncExternalStore } from 'react';

import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { reportModuleEntrypointFailure } from '../../../../module-diagnostics.ts';
import { renderElement } from '../../../module-document.ts';
import { moduleEntrypointLoadIdentity } from '../../../module-entrypoint-loader.ts';
import { ModulePageSkeleton } from '../../../module-page-skeleton.tsx';
import { ModuleRenderFailure } from '../../../module-render-failure.tsx';
import { isChunkLoadFailure } from '../../../stale-build-recovery.tsx';
import { modulePageProps, peekRemotePage, prepareModulePage, remotePageIdentity } from '../../../remote-page-loader.ts';
import type { RemoteState } from '../../../remote-page-loader.ts';
import { isServerRender } from '../../../shell-authentication-client-options.ts';
import { ShellStatusPanel, shellStatusTitleKey } from '../../../shell-status-panel.tsx';
import { ShellContentLayout } from '../../../shell-content-layout.tsx';
import { SignInRedirect } from '../../../sign-in-redirect.tsx';
import { useHydrated } from '../../../use-hydrated.ts';
import { useShellControls } from '../../../use-shell-controls.ts';
import type { ModuleTargetPageModel, ResolvedModulePageModel } from './module-page-model.ts';

/** A cold page (first document load, or a navigation whose budget ran out) waits this long for code and data. */
const COLD_PREPARE_BUDGET = '10 seconds';

const subscribeNever = () => () => {
  // Read once per render: the page reveals when its preparation settles, not when its code alone arrives.
};
const notLoaded: RemoteState = { state: 'loading' };

/** The settled answer of one page preparation: the loaded page, or why it is not shown. */
const settledRemotePage = (target: ResolvedModulePageModel['target'], result: Option.Option<RemoteState>) =>
  result.pipe(
    Option.orElse(() => peekRemotePage(target)),
    Option.getOrElse((): RemoteState => ({ reason: 'timeout', state: 'unavailable' })),
  );

/**
 * The cold preparation of each owner-rendered page, by remote page. A hydration that waits for it retries with the
 * same promise, so the page is prepared once and React resumes hydrating the owner's markup when it settles.
 */
const ownerRenderedPreparations = MutableHashMap.empty<string, Promise<RemoteState>>();
const prepareOwnerRenderedPage = (target: ResolvedModulePageModel['target'], props: ModulePageProps) => {
  const identity = remotePageIdentity(target);
  return ownerRenderedPreparations.pipe(
    MutableHashMap.get(identity),
    Option.getOrElse(() => {
      const preparation = browserRuntime.runPromise(
        prepareModulePage(target, props, globalThis.location.pathname, COLD_PREPARE_BUDGET).pipe(
          Effect.map((result) => settledRemotePage(target, result)),
        ),
      );
      MutableHashMap.set(ownerRenderedPreparations, identity, preparation);
      return preparation;
    }),
  );
};

interface RemotePageContentProps {
  readonly model: ResolvedModulePageModel;
  readonly props: ModulePageProps;
  readonly remote: RemoteState;
}

/**
 * The page inside the frame's Suspense boundary. The server renders the owner's server-rendered page when the document
 * carried one; the browser's hydration of it suspends until the page is prepared, so React keeps the server DOM and
 * hydrates the owner's component over it instead of replacing it.
 */
const RemotePageContent = ({ model, props, remote }: RemotePageContentProps) => {
  const { t } = useModernI18n();
  // False on the server and while hydrating, so a hydrated owner page matches the server markup until it commits.
  const hydrated = useHydrated();
  const initial = model.target.initialPage;
  const shown =
    remote.state === 'loading' && initial !== undefined && !isServerRender()
      ? use(prepareOwnerRenderedPage(model.target, props))
      : remote;
  if (shown.state === 'ready') {
    return (
      <div className="contents" data-module-ready={hydrated}>
        <shown.Component {...props} target={model.target} />
      </div>
    );
  }
  if (shown.state === 'loading') {
    return initial === undefined ? (
      <ModulePageSkeleton />
    ) : (
      <div className="contents" data-module-ready={false}>
        {renderElement(initial)}
      </div>
    );
  }
  return (
    <StatusText aria-live="polite" showIcon status="error">
      {t(`shell.moduleTarget.${shown.reason}`)}
    </StatusText>
  );
};

/**
 * Renders a resolved module page. A navigation prepares the page (code and primary data) before the router reveals
 * it, so the module is found loaded here and renders real content in the first commit. A cold page (the first
 * document load: the Shell server never imports an owner component) shows the owner's own server-rendered page when
 * the document carried one, and the browser hydrates the owner's component over that markup once the page is
 * prepared. Without one it shows one neutral skeleton, the same markup on the server and at hydration, until the same
 * preparation settles, then the page replaces it once.
 */
export const ResolvedTarget = ({ model }: { readonly model: ResolvedModulePageModel }) => {
  // A loader re-run returns an equal target as a new object. Compare by remote page, so the mounted page is kept
  // instead of remounting (which repeated all of its reads).
  const identity = remotePageIdentity(model.target);
  // Hydration uses the server answer (not loaded), so the markup matches the server's skeleton or owner page.
  const loaded = useSyncExternalStore(
    subscribeNever,
    () => Option.getOrElse(peekRemotePage(model.target), () => notLoaded),
    () => notLoaded,
  );
  const [prepared, setPrepared] = useState<{ readonly identity: string; readonly result: RemoteState }>();
  const props = modulePageProps(model.shell, model.routeParams, model.search);
  const remote = prepared?.identity === identity ? prepared.result : loaded;
  // An owner-rendered page is prepared by its own hydration, never a second time here.
  const needsPreparation = remote.state === 'loading' && model.target.initialPage === undefined;

  useEffect(() => {
    if (!needsPreparation) {
      return;
    }
    const controller = new AbortController();
    void browserRuntime.runPromiseExit(
      prepareModulePage(model.target, props, globalThis.location.pathname, COLD_PREPARE_BUDGET).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            setPrepared({
              identity: remotePageIdentity(model.target),
              result: settledRemotePage(model.target, result),
            });
          }),
        ),
      ),
      { signal: controller.signal },
    );
    return () => controller.abort();
  }, [needsPreparation, model.target, props]);

  return (
    <Suspense fallback={<ModulePageSkeleton />}>
      <RemotePageContent model={model} props={props} remote={remote} />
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
  // A protected module opened without a live session goes to sign-in, and sign-in returns here.
  if (model.shell.state === 'anonymous') {
    return <SignInRedirect reason={model.shell.reason} />;
  }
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
              Schema.is(Schema.ErrorInstance())(error)
                ? error
                : { message: isChunkLoadFailure(error) ? 'ChunkLoadError' : 'Remote render threw a non-Error value' },
            ),
          );
        }}
      >
        <ResolvedTarget model={model} />
      </CatchBoundary>
    ) : (
      <ShellStatusPanel status={status} />
    );
  return (
    <ShellContentLayout
      controls={controls}
      shell={model.shell}
      {...(model.state === 'resolved'
        ? { currentEntrypointKey: model.target.entrypointKey, currentModuleId: model.target.moduleId }
        : {
            title: t(shellStatusTitleKey(status)),
          })}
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
