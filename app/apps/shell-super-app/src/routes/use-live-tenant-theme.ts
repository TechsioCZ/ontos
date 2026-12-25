import { changeConcerns, moduleChangeEvent } from '@app/shared-contracts/page-data';
import { Effect, Fiber, FiberHandle } from 'effect';
import { useEffect, useState } from 'react';

import { TENANT_THEME_CHANGED_EVENT } from '../api/tenant-theme-events.ts';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { businessShellTheme, readShellTheme } from './tenant-theme.ts';
import type { ShellTheme } from './tenant-theme.ts';

/**
 * How long a live change waits for others before one theme read answers them all. A theme save arrives as a change of
 * `shell`, but so does every other Core change, and an import storing images in Core Media reports them continuously.
 */
const CHANGE_WINDOW = '15 seconds';

interface FreshTheme {
  /** The revision of the page model this read replaced; a newer page model brings its own theme. */
  readonly loadedRevision: string;
  readonly theme: ShellTheme;
}

const shownTheme = (loaded: ShellTheme | undefined, fresh: FreshTheme | undefined): ShellTheme => {
  if (loaded === undefined) {
    return businessShellTheme;
  }
  return fresh?.loadedRevision === loaded.revision ? fresh.theme : loaded;
};

/**
 * Reads the tenant's theme on every trigger and reports a revision other than the one on screen. One read runs at a
 * time, the latest trigger's: a new trigger interrupts the read in flight, so an older answer that lands late never
 * replaces a newer one, and the cleanup interrupts the read with the watching.
 */
const watchTenantTheme = (shownRevision: string, onChange: (theme: ShellTheme) => void) => {
  const refresh = readShellTheme().pipe(
    Effect.matchEffect({
      // The theme on screen stays until a read succeeds; the next trigger asks again.
      onFailure: (error) => Effect.logDebug('The tenant theme could not be read', error),
      onSuccess: (theme) =>
        Effect.sync(() => {
          if (theme.revision !== shownRevision) {
            onChange(theme);
          }
        }),
    }),
  );
  const refreshWhenVisible = Effect.suspend(() => (document.visibilityState === 'visible' ? refresh : Effect.void));
  const watching = browserRuntime.runFork(
    Effect.scoped(
      Effect.gen(function* watchTriggers() {
        const reading = yield* FiberHandle.make();
        const read = yield* FiberHandle.runtime(reading)();
        const onFocus = () => {
          read(refresh);
        };
        const onVisibilityChange = () => {
          read(refreshWhenVisible);
        };
        const followChanges = yield* FiberHandle.runtime(yield* FiberHandle.make())();
        const onModuleChange = (event: Event) => {
          // A hidden Shell reads the theme when it is shown again.
          if (document.visibilityState === 'visible' && changeConcerns(event, ['shell'])) {
            followChanges(Effect.sleep(CHANGE_WINDOW).pipe(Effect.andThen(Effect.sync(onVisibilityChange))), {
              onlyIfMissing: true,
            });
          }
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            window.addEventListener('focus', onFocus);
            window.addEventListener(TENANT_THEME_CHANGED_EVENT, onFocus);
            window.addEventListener(moduleChangeEvent, onModuleChange);
            document.addEventListener('visibilitychange', onVisibilityChange);
          }),
          () =>
            Effect.sync(() => {
              window.removeEventListener('focus', onFocus);
              window.removeEventListener(TENANT_THEME_CHANGED_EVENT, onFocus);
              window.removeEventListener(moduleChangeEvent, onModuleChange);
              document.removeEventListener('visibilitychange', onVisibilityChange);
            }),
        );
        return yield* Effect.never;
      }),
    ),
  );
  return () => {
    void browserRuntime.runPromise(Fiber.interrupt(watching));
  };
};

/** Nothing to watch without a session: the page shows Business. */
const unwatched = () => {
  // A page without a session reads no tenant theme.
};

/**
 * The theme an open Shell shows, kept fresh without a reload. `loaded` is the theme the current page model carries
 * (none without a session). While signed in, the Shell reads the tenant's theme again when the window regains focus
 * or becomes visible, at once after a save or attach made in this browser, and while visible within 15 seconds of the
 * live channel reporting a change of Core data. Nothing polls. A new revision replaces the shown theme until the next
 * page model brings its own.
 */
export const useLiveTenantTheme = (loaded: ShellTheme | undefined): ShellTheme => {
  const [fresh, setFresh] = useState<FreshTheme>();
  const shown = shownTheme(loaded, fresh);
  const loadedRevision = loaded?.revision;

  useEffect(
    () =>
      loadedRevision === undefined
        ? unwatched
        : watchTenantTheme(shown.revision, (theme) => setFresh({ loadedRevision, theme })),
    [loadedRevision, shown.revision],
  );

  return shown;
};
