import { act } from "react";
import { setImmediate } from "node:timers/promises";
import { BrowserWindow, PropertySymbol } from "happy-dom";
import WindowBrowserContext from "happy-dom/lib/window/WindowBrowserContext.js";
import { Predicate, Schema } from "effect";

const browserWindowSchema = Schema.declare<BrowserWindow>(
  (value): value is BrowserWindow =>
    Predicate.isObject(value) &&
    Object.prototype.isPrototypeOf.call(BrowserWindow.prototype, value),
);

/**
 * After the visible terminal result, observe native fetch/body completion and
 * commit React, including effects which launch more requests. The browser's
 * task count includes fetches before they connect and response body readers.
 * Whole-browser idleness cannot be used: focused controls, toasts and polling
 * deliberately retain timers after the operation has finished.
 */
export const settleBrowser = async () => {
  const nativeWindow =
    PropertySymbol.window in document ? document[PropertySymbol.window] : undefined;
  if (!Schema.is(browserWindowSchema)(nativeWindow)) {
    throw new Error("Client request settlement requires a happy-dom window");
  }
  const context = new WindowBrowserContext(nativeWindow);
  const tasks = context.getAsyncTaskManager();
  if (!tasks) {
    throw new Error("Missing native browser task manager");
  }
  const waitForNativeTasks = async (): Promise<void> => {
    // This is a client-side terminal condition, not a guessed number of IO turns.
    if (tasks.getTaskCount() > 0) {
      await setImmediate();
      await waitForNativeTasks();
    }
  };
  const commitUntilSettled = async (): Promise<void> => {
    await act(waitForNativeTasks);
    // Committing React effects can start another native request.
    if (tasks.getTaskCount() > 0) {
      await commitUntilSettled();
    }
  };
  await commitUntilSettled();
};
