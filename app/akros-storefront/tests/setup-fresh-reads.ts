import { afterEach, beforeAll } from "@rstest/core";

// live-changes installs this process-wide feed on evaluation. Every fresh reader imports it,
// including readers reached through catalog-server, routes and server pages. Never create it here.
const feed = Symbol.for("ontos.akros-storefront.live-changes");
let clearStaticReads: (() => void) | undefined;

// Keep the initial static imports as well as later instances: resetModules evicts modules,
// but existing readers and their polling loops still close over the old epoch.
beforeAll(async () => {
  if (Object.hasOwn(globalThis, feed)) {
    const { clearFreshReads } = await import("@/ontos/fresh-read");
    clearStaticReads = clearFreshReads;
  }
});

afterEach(async () => {
  if (!Object.hasOwn(globalThis, feed)) {
    return;
  }
  const { clearFreshReads } = await import("@/ontos/fresh-read");
  if (clearStaticReads !== clearFreshReads) {
    clearStaticReads?.();
  }
  clearFreshReads();
  const { resetLiveChanges } = await import("@/ontos/live-changes");
  resetLiveChanges();
});
