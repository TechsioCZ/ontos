import { Cause, Exit, Runtime } from 'effect';

/** Expected process shutdown succeeds only after every scoped finalizer has completed successfully. */
export const hostProofTeardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
    onExit(0);
    return;
  }
  Runtime.defaultTeardown(exit, onExit);
};
