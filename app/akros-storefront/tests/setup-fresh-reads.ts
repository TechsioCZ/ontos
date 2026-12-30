import { afterEach } from "@rstest/core";

// live-changes installs this process-wide feed on evaluation. Every fresh reader imports it,
// including readers reached through catalog-server, routes and server pages. Never create it here.
const feed = Symbol.for("ontos.akros-storefront.live-changes");
// shared-read installs this process-wide index. Modules reset by a test still share its answers.
const index = Symbol.for("ontos.akros-storefront.shared-index");
// suggestion-index keeps the header's suggestions and the timers that read them again.
const suggestions = Symbol.for("ontos.akros-storefront.suggestion-index");
// search-results keeps the texts of the cards it has shown.
const cards = Symbol.for("ontos.akros-storefront.search-cards");

afterEach(async () => {
  if (Object.hasOwn(globalThis, cards)) {
    const { clearSearchCards } = await import("@/ontos/search-results");
    clearSearchCards();
  }
  if (Object.hasOwn(globalThis, suggestions)) {
    const { clearSuggestionIndexes } = await import("@/ontos/suggestion-index");
    clearSuggestionIndexes();
  }
  if (Object.hasOwn(globalThis, index)) {
    const { clearSharedReads } = await import("@/ontos/shared-read");
    clearSharedReads();
  }
  if (!Object.hasOwn(globalThis, feed)) {
    return;
  }
  const { clearFreshReads } = await import("@/ontos/fresh-read");
  clearFreshReads();
  const { resetLiveChanges } = await import("@/ontos/live-changes");
  resetLiveChanges();
});
