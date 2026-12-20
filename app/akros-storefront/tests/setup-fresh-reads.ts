import { afterEach } from "@rstest/core";

// Fresh reads repeat in the background while visitors come; a test's reads stop with the test (the module instance the
// test used, also after rstest.resetModules).
afterEach(async () => {
  const freshRead = await import("@/ontos/fresh-read");
  freshRead.clearFreshReads();
  const liveChanges = await import("@/ontos/live-changes");
  liveChanges.resetLiveChanges();
});
