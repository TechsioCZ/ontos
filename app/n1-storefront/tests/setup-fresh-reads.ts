import { afterEach } from "@rstest/core";

// Every fresh reader loads the process-wide feed. Do not initialize a server runtime for unrelated tests.
const feed = Symbol.for("ontos.n1-storefront.live-changes");
afterEach(async () => {
  if (!Object.hasOwn(globalThis, feed)) {
    return;
  }
  const { clearFreshReads } = await import("../src/ontos/fresh-read");
  clearFreshReads();
  const { resetLiveChanges } = await import("../src/ontos/live-changes");
  resetLiveChanges();
});
