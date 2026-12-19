import { CatchBoundary, ErrorComponent, isNotFound, useRouter, useRouterState } from '@tanstack/react-router';
import type { ErrorComponentProps } from '@tanstack/react-router';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Clock, Option, Ref, Schema, flow } from 'effect';
import { browserRuntime } from '../runtime/browser-effect-runtime';

// A deploy replaces every hashed chunk, so a document opened before it asks for files that no longer exist.
// The fix is a fresh document of the same URL; one automatic reload per 30 s keeps a real outage from looping.
const reloadGuardKey = 'ontos:stale-build-reload-at';
const reloadGuardMs = 30_000;

const chunkFailurePattern =
  /ChunkLoadError|Loading (?:CSS )?chunk [^ ]+ failed|Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|Federation Runtime|RUNTIME-00\d/iu;

const ChunkFailureSchema = Schema.Union([
  Schema.String,
  Schema.Struct({ message: Schema.optionalKey(Schema.String), name: Schema.optionalKey(Schema.String) }),
]);

/** Parse the error value at the router/browser boundary before inspecting its text. */
export const isChunkLoadFailure = flow(
  Schema.decodeUnknownOption(ChunkFailureSchema),
  Option.match({
    onNone: () => false,
    onSome: (description) =>
      chunkFailurePattern.test(
        Schema.is(Schema.String)(description) ? description : `${description.name ?? ''} ${description.message ?? ''}`,
      ),
  }),
);

const recoveryState = browserRuntime.runSync(Ref.make({ installed: false, staleBuild: false }));

const editingNow = (): boolean => {
  const active = globalThis.document?.activeElement;
  return (
    Schema.is(Schema.instanceOf(HTMLElement))(active) &&
    (active.isContentEditable || active.matches('input, textarea, select'))
  );
};

/** Loads `href` (default: the current URL) as a fresh document unless this tab already did so within the guard window. True when it started. */
export const reloadOnceForStaleBuild = (href?: string): boolean => {
  const now = browserRuntime.runSync(Clock.currentTimeMillis);
  try {
    const last = Number(globalThis.sessionStorage.getItem(reloadGuardKey) ?? '0');
    if (Number.isFinite(last) && now - last < reloadGuardMs) {
      return false;
    }
    globalThis.sessionStorage.setItem(reloadGuardKey, String(now));
  } catch {
    // Storage unavailable: still recover once; a loop is bounded by the browser's own reload cost.
  }
  if (href === undefined) {
    globalThis.location.reload();
  } else {
    globalThis.location.assign(href);
  }
  return true;
};

/** Reloads now, or on the next navigation while the person is typing, so a background preload never drops a form. */
export const recoverFromStaleBuild = (): void => {
  if (editingNow()) {
    browserRuntime.runSync(Ref.update(recoveryState, (state) => ({ ...state, staleBuild: true })));
    return;
  }
  reloadOnceForStaleBuild();
};

const reloadNow = () => {
  globalThis.location.reload();
};

/** The route error screen: a stale chunk reloads the page once, anything else keeps the router's error screen. */
export const StaleBuildAwareErrorComponent = (props: ErrorComponentProps) => {
  const chunkFailure = isChunkLoadFailure(props.error);
  useEffect(() => {
    if (chunkFailure) {
      reloadOnceForStaleBuild();
    }
  }, [chunkFailure]);
  return (
    <div className="grid justify-items-start gap-3 p-4">
      <ErrorComponent {...props} />
      <Button appearance="outline" onClick={reloadNow} severity="secondary" size="sm">
        Načíst znovu
      </Button>
    </div>
  );
};

/** A chunk failed earlier while the person was typing: the next navigation loads its target as a fresh document. */
export const useStaleBuildErrorRecovery = (): void => {
  const router = useRouter();
  useEffect(
    () =>
      router.subscribe('onBeforeNavigate', (event) => {
        if (browserRuntime.runSync(Ref.get(recoveryState)).staleBuild) {
          reloadOnceForStaleBuild(event.toLocation.href);
        }
      }),
    [router],
  );
};

/**
 * Every route below the Shell layout shows the stale-build aware error screen. The boundary is part of the tree from
 * the server render on, so hydration keeps the server's route tree. Setting the router's default error component after
 * hydration wrapped every route match in a new boundary on its next render and remounted the whole page.
 */
export const StaleBuildErrorBoundary = ({ children }: { readonly children: ReactNode }) => {
  const href = useRouterState({ select: (state) => state.location.href });
  return (
    <CatchBoundary
      errorComponent={StaleBuildAwareErrorComponent}
      getResetKey={() => href}
      onCatch={(error) => {
        // Not-found is the router's own outcome, handled above the layout as before.
        if (isNotFound(error)) {
          // SAFETY: isNotFound confirmed a router signal; rethrow the original unknown value unchanged.
          throw error as unknown;
        }
      }}
    >
      {children}
    </CatchBoundary>
  );
};

/** Chunk or remote loads that fail outside a route boundary (lazy imports, preloads) also recover once. */
export const installStaleBuildRecovery = (): void => {
  const previous = browserRuntime.runSync(Ref.getAndUpdate(recoveryState, (state) => ({ ...state, installed: true })));
  if (previous.installed) {
    return;
  }
  globalThis.addEventListener('unhandledrejection', (event) => {
    if (isChunkLoadFailure(event.reason)) {
      recoverFromStaleBuild();
    }
  });
  globalThis.addEventListener('error', (event) => {
    if (isChunkLoadFailure(event.error)) {
      recoverFromStaleBuild();
    }
  });
};
