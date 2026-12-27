import { runBrowserTelemetry } from '@app/shared-contracts/browser-telemetry';
import { Fiber } from 'effect';
import { useEffect } from 'react';

import { browserRuntime } from '../runtime/browser-effect-runtime.ts';

export const useBrowserTelemetry = (signedIn: boolean) => {
  useEffect(() => {
    if (!signedIn) {
      return () => {
        // No authenticated page to release.
      };
    }
    const page = browserRuntime.runFork(runBrowserTelemetry);
    return () => {
      void browserRuntime.runPromise(Fiber.interrupt(page));
    };
  }, [signedIn]);
};
