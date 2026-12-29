import type { Browser } from '@e2e-dev/web';
import { test } from '@e2e-dev/web';
import { expect, secrets } from 'e2e';
import { CATALOG } from '../lib/data.ts';
import { n1Url, shopUrl, staffUrl } from '../lib/env.ts';

const READY_TIMEOUT_MS = 70_000;
const warmBudget = Number(process.env.ONTOS_E2E_WARM_BUDGET_MS ?? '1000');
if (!Number.isSafeInteger(warmBudget) || warmBudget <= 0) throw new Error('Invalid warm performance budget');

const staffRoutes = [
  ['/cs/katalog/produkty', 'Produkty', 'Žádné záznamy'],
  ['/cs/prodej/objednavky', 'Objednávky', 'Žádné objednávky'],
  ['/cs/prodej/zakaznici', 'Zákazníci', 'Zatím tu nejsou žádní zákazníci.'],
  ['/cs/obsah/clanky', 'Články', 'Zatím žádné články'],
  ['/cs/obsah/stranky', 'Stránky', 'Zatím žádné stránky'],
  ['/cs/prodej/feedy', 'Feedy', 'Pro tento e-shop nejsou dostupné žádné feedy.'],
] as const;

async function navigationStart(browser: Browser) {
  return browser.evaluate(() => ({ timeOrigin: performance.timeOrigin, now: performance.now() }));
}

async function measurement(browser: Browser, before: Awaited<ReturnType<typeof navigationStart>>) {
  return browser.evaluate(({ timeOrigin, now }) => {
    const currentNavigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const fullDocument = performance.timeOrigin !== timeOrigin;
    const entries = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).filter(
      (entry) => fullDocument || entry.startTime >= now,
    );
    // Only numeric metrics and a known outcome. Do not retain urls, payload, headers or client identity.
    return {
      fullDocument,
      ttfbMs: fullDocument && currentNavigation ? Math.round(currentNavigation.responseStart) : null,
      domContentLoadedMs:
        fullDocument && currentNavigation ? Math.round(currentNavigation.domContentLoadedEventEnd) : null,
      resourceCount: entries.length,
      serverTimingEntries: fullDocument
        ? (currentNavigation?.serverTiming.length ?? 0)
        : entries.reduce((sum, entry) => sum + entry.serverTiming.length, 0),
    };
  }, before);
}

async function publicJourney(browser: Browser, label: string, url: string, heading: string, content: string) {
  const started = performance.now();
  const before = await navigationStart(browser);
  try {
    await browser.goto(url, { waitUntil: 'domcontentloaded', timeout: READY_TIMEOUT_MS });
    await expect(browser.locator(heading).first()).toBeVisible({ timeout: READY_TIMEOUT_MS });
    await expect(browser.locator(content).first()).toBeVisible({ timeout: READY_TIMEOUT_MS });
    if (label.startsWith('akros-'))
      await expect(browser.locator('form[data-sf-hydrated]').first()).toBeVisible({ timeout: READY_TIMEOUT_MS });
    console.log(
      JSON.stringify({
        kind: 'ontos-navigation',
        route: label,
        mode: 'document',
        usableMs: Math.round(performance.now() - started),
        outcome: 'ready',
        ...(await measurement(browser, before)),
      }),
    );
  } catch {
    console.log(
      JSON.stringify({
        kind: 'ontos-navigation',
        route: label,
        mode: 'document',
        usableMs: Math.round(performance.now() - started),
        outcome: 'not-ready',
      }),
    );
    throw new Error(`Public route ${label} did not reach its usable-content marker.`);
  }
}

test('AKROS home showcases named products', { tags: ['performance-public'] }, async ({ browser }) => {
  await publicJourney(
    browser,
    'akros-home',
    new URL('/cs', shopUrl()).href,
    'main h1#home-carousel-title',
    '[aria-labelledby="featured-title"] article h3 a',
  );
});

test('AKROS category renders product cards', { tags: ['performance-public'] }, async ({ browser }) => {
  await publicJourney(
    browser,
    'akros-category',
    new URL(`/cs/kategorie/${CATALOG.category.slug}`, shopUrl()).href,
    'h1#category-title',
    '[data-testid="category-product-list"] article h3 a',
  );
});

test('AKROS product renders its variant table', { tags: ['performance-public'] }, async ({ browser }) => {
  await publicJourney(
    browser,
    'akros-product-detail',
    new URL(`/cs/produkt/${CATALOG.product.slug}`, shopUrl()).href,
    'h1#product-title',
    `table[aria-rowcount] tr[aria-rowindex]:has(> td[aria-label="${CATALOG.product.variantCode}"])`,
  );
});

test('N1 home showcases products', { tags: ['performance-public'] }, async ({ browser }) => {
  await publicJourney(browser, 'n1-home', n1Url(), 'main h1', 'main h3 a');
});

for (const [path, name, emptyLabel] of staffRoutes) {
  test(
    `AKROS staff ${name}: document, menu and warm menu`,
    { tags: ['performance-staff'] },
    async ({ browser, screen }) => {
      // Requires explicit selection and a dedicated staff fixture. UI is read-only throughout.
      if (process.env.ONTOS_E2E_STAFF_READ_ONLY !== '1' || !process.env.AKROS_STAFF_EMAIL) {
        throw new Error('Explicit test fixture required: ONTOS_E2E_STAFF_READ_ONLY=1 and AKROS_STAFF_EMAIL.');
      }
      await browser.goto(new URL('/cs/login', staffUrl()).href, {
        waitUntil: 'domcontentloaded',
        timeout: READY_TIMEOUT_MS,
      });
      await screen.getByRole('textbox', { name: /Přihlašovací jméno/ }).fill(process.env.AKROS_STAFF_EMAIL);
      await browser.locator('input[autocomplete="current-password"]').fill(secrets.get('staffPassword'));
      await screen.getByRole('button', { name: 'Přihlásit se' }).click();
      await expect(browser.locator(`a[href="${path}"]`).first()).toBeVisible({ timeout: READY_TIMEOUT_MS });
      const ready = browser.locator('[data-module-ready="true"]').getByRole('heading', { level: 1, name });
      const dataSelector = path.endsWith('/feedy')
        ? 'section h2'
        : ':is(table tbody tr, [role="grid"] [role="row"]:not(:first-child))';
      const module = browser.locator('[data-module-ready="true"]');
      const data = browser.locator(`[data-module-ready="true"] ${dataSelector}`);
      const content = data.or(module.getByText(emptyLabel, { exact: true })).first();
      const failures: string[] = [];
      // The sample begins after login, in a fresh test session. Warm is a second menu open in the same document cache.
      for (const mode of ['menu', 'warm-menu', 'document'] as const) {
        if (mode === 'warm-menu') {
          // Preserve the same client session/cache. Never reload /cs and describe it as warm.
          await browser.back({ timeout: READY_TIMEOUT_MS });
          await expect(browser.locator(`a[href="${path}"]`).first()).toBeVisible({ timeout: READY_TIMEOUT_MS });
        }
        if (mode !== 'document') {
          await browser.evaluate(() => {
            const key = '__ontosPerfVisibleLoading';
            const observed = window as unknown as Record<string, unknown>;
            observed[key] = false;
            const monitoringStart = performance.now();
            const inspect = () => {
              const visible = (node: Element) => {
                const box = node.getBoundingClientRect();
                const style = getComputedStyle(node);
                return (
                  box.width > 1 &&
                  box.height > 1 &&
                  !node.closest('[hidden], [class~="sr-only"]') &&
                  style.visibility === 'visible' &&
                  style.display !== 'none'
                );
              };
              // Exact human-facing labels from the Shell and content locale files.
              // Avoid flagging aria-busy on a container while the previous page stays readable.
              const labels =
                /^(?:Načítání stránky|Načítám stránku|Načítám stránky|Načítám články|Načítání objednávek|Načítání dat|Loading page|Loading pages|Loading articles|Loading orders)[.… ]*$/u;
              const markers = document.querySelectorAll('main [data-module-page-skeleton], main [role="progressbar"]');
              const candidates = document.querySelectorAll('main :is(p, span, [role="status"], [aria-live="polite"])');
              const placeholder = Array.from(candidates).some(
                (node) => labels.test(node.textContent?.trim() ?? '') && visible(node),
              );
              if (Array.from(markers).some(visible) || placeholder) observed[key] = true;
              if (observed[key] !== true && performance.now() - monitoringStart < 75_000)
                requestAnimationFrame(inspect);
            };
            requestAnimationFrame(inspect);
            return true;
          });
        }
        const before = await navigationStart(browser);
        const started = performance.now();
        try {
          if (mode === 'document')
            await browser.goto(new URL(path, staffUrl()).href, {
              waitUntil: 'domcontentloaded',
              timeout: READY_TIMEOUT_MS,
            });
          else await browser.locator(`a[href="${path}"]`).first().click({ timeout: READY_TIMEOUT_MS });
          await expect(ready).toBeVisible({ timeout: READY_TIMEOUT_MS });
          await expect(content).toBeVisible({ timeout: READY_TIMEOUT_MS });
          expect(await browser.evaluate(() => location.pathname)).toBe(path);
          const usableMs = Math.round(performance.now() - started);
          const sample = await measurement(browser, before);
          const visibleLoading =
            mode === 'document' || sample.fullDocument
              ? null
              : await browser.evaluate(
                  () => (window as unknown as Record<string, unknown>)['__ontosPerfVisibleLoading'] === true,
                );
          console.log(
            JSON.stringify({
              kind: 'ontos-navigation',
              route: path,
              mode,
              usableMs,
              visibleLoading,
              outcome: 'ready',
              ...sample,
            }),
          );
          if (mode !== 'document' && sample.fullDocument)
            failures.push(`${mode}: expected client navigation, got a new document`);
          if (visibleLoading) failures.push(`${mode}: visible loading indicator`);
          if (mode === 'warm-menu' && usableMs > warmBudget)
            failures.push(`${mode}: exceeded configured ${warmBudget}ms budget`);
        } catch {
          console.log(
            JSON.stringify({
              kind: 'ontos-navigation',
              route: path,
              mode,
              usableMs: Math.round(performance.now() - started),
              outcome: 'not-ready',
            }),
          );
          failures.push(`${mode}: usable content did not appear`);
        }
      }
      if (failures.length) throw new Error(failures.join('; '));
    },
  );
}
