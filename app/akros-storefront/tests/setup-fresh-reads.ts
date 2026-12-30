import { afterEach } from "@rstest/core";

// live-changes installs this process-wide feed on evaluation. Every fresh reader imports it,
// including readers reached through catalog-server, routes and server pages. Never create it here.
const feed = Symbol.for("ontos.akros-storefront.live-changes");

afterEach(async () => {
  if (!Object.hasOwn(globalThis, feed)) {
    return;
  }
  const { clearFreshReads } = await import("@/ontos/fresh-read");
  clearFreshReads();
  const { clearSharedReads } = await import("@/ontos/shared-read");
  clearSharedReads();
  const { resetLiveChanges } = await import("@/ontos/live-changes");
  resetLiveChanges();
});
