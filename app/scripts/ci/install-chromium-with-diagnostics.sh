#!/usr/bin/env bash
# Downloads the Chromium that a package's browser runner pins and proves that this runner can run it:
#   install-chromium-with-diagnostics.sh <browser module> [pnpm selector...]
# Nothing comes from apt. The hosted image ships Google Chrome, so it already holds every library Chromium links;
# `playwright install-deps` only refreshed 15 MB of indexes, upgraded those libraries by a patch and added X11 bitmap,
# Chinese, Japanese and Thai fonts, which no page under test renders. That took 18 s to more than 10 minutes a job.
# The image versions rotate, so every job proves its own image and fails here, naming what is missing. Playwright's own
# host check cannot: it looks for `chrome-linux`, and the pinned builds unpack to `chrome-linux64`.
set -euo pipefail
module="${1:?usage: install-chromium-with-diagnostics.sh <browser module> [pnpm selector...]}"
shift
in_package=(mise exec -- pnpm "$@" exec)
case "$module" in
  @e2e-dev/web) cli=e2e-web ;;
  playwright-core) cli=playwright-core ;;
  *) cli=playwright ;;
esac

log="${RUNNER_TEMP:?}/chromium-install"
mkdir -p "$log"
phase=''
phase_event() { printf '%s\n' "$*" | tee -a "$log/phases.log"; }
start_phase() {
  phase="$1"
  phase_started=$SECONDS
  phase_event "Chromium phase start: $phase image=${ImageVersion:-unknown}"
}
finish() {
  local status=$?
  phase_event "Chromium phase end: $phase elapsed=$((SECONDS - phase_started))s total=${SECONDS}s status=$status"
}
trap finish EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

start_phase chromium-browser
"${in_package[@]}" "$cli" install chromium
phase_event "Chromium phase end: $phase elapsed=$((SECONDS - phase_started))s"

# The pages under test render Czech, Slovak and English text and emoji.
start_phase required-fonts
for font in ':lang=cs' ':lang=sk' ':charset=1f600'; do
  if [[ -z "$(fc-list "$font")" ]]; then
    echo "::error title=Chromium setup::The runner image has no font for $font."
    exit 1
  fi
done
phase_event "Chromium phase end: $phase elapsed=$((SECONDS - phase_started))s"

# A launch and a painted page load every linked library and the fonts. A launch failure prints the missing library.
start_phase launch
# shellcheck disable=SC2016 # Node expands the template literals.
"${in_package[@]}" node --input-type=module --eval '
  const { createRequire } = await import("node:module");
  const [, module] = process.argv;
  // e2e keeps its browser driver to itself; the probe launches the very one the suite will.
  const { chromium } =
    module === "@e2e-dev/web"
      ? createRequire(import.meta.resolve(module))("playwright-core")
      : await import(module);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent("<p>Příliš žluťoučký kôň 😀</p>");
    // The load event and font readiness can both precede the first rendered frame.
    await page.waitForFunction(() => performance.getEntriesByName("first-contentful-paint", "paint").length > 0);
    const image = await page.screenshot();
    console.log(`Chromium ${browser.version()} painted ${image.length} bytes`);
  } catch (error) {
    // Report the probe failure even if closing a broken browser also fails.
    console.error(error);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
' "$module" 2>&1 | tee "$log/launch.log"
