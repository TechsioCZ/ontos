/**
 * Manual Playwright run of the guest journeys A, B and C against STABLE. See browser.md. Not part of any suite or CI.
 * One JSON object per line goes to standard output; what it may contain is described in browser.md.
 */
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { isNativeError } from 'node:util/types';
import type { Browser, BrowserContext } from 'playwright-core';
import { chromium } from 'playwright-core';
import { LAYOUTS } from '../lib/layouts.ts';
import { importState } from '../page-times/verdict.ts';
import type { Options, PathId } from './browser-guard.ts';
import { BROWSER_ARGS, optionsOf, SHOP } from './browser-guard.ts';
import type { Emit } from './browser-page.ts';
import { Stop, Tab, utc } from './browser-page.ts';
import { emptyCart, ITEMS, Shopper } from './browser-paths.ts';

const JOURNEY_LIMIT_MS = 6 * 60_000;

/** The reference profiles: a plain desktop, and a phone on a slow line (the throttling is set in `browser-page.ts`). */
const PROFILES = {
  desktop: { viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1 },
  mobile: { viewport: LAYOUTS.mobile.viewport, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
} as const;

const run = `${new Date().toISOString().replaceAll(/[-:.]/gu, '')}-${randomBytes(3).toString('hex')}`;
const emit: Emit = (record) => {
  process.stdout.write(`${JSON.stringify({ schema: 'akros-shopper/1', run, ...record })}\n`);
};

let isCancelled = false;
let active: Tab | undefined;
/** Closing the tab ends whatever it was doing. The cart is then emptied in a new tab of the same guest. */
const cancel = () => {
  isCancelled = true;
  void active?.close();
};

interface Visit {
  context: BrowserContext;
  layout: Options['layout'];
  path: PathId;
  pass: 1 | 2;
  position: number;
}

/** True when the cart is known to be empty. The same guard applies here. */
async function cleanUp({ context, layout, path }: Visit, write: Emit): Promise<boolean> {
  const at = utc(Date.now());
  let tab: Tab | undefined;
  try {
    tab = await Tab.open(context, ITEMS[path], layout === 'mobile', write);
    tab.op = 'cleanup';
    const removed = await emptyCart(tab, ITEMS[path]);
    write({ type: 'cleanup', at, end: utc(Date.now()), outcome: 'empty', removed });
    return true;
  } catch (error) {
    const { code, what } = tab?.failure(error) ?? new Stop('driver', 'no tab for the cleanup');
    write({ type: 'cleanup', at, end: utc(Date.now()), outcome: code, what });
    return false;
  } finally {
    await tab?.close();
  }
}

/** One attempt. It is reported whatever its end, and never repeated. */
async function journey(visit: Visit): Promise<{ isGood: boolean; isEmpty: boolean }> {
  const { context, layout, path, pass, position } = visit;
  const write: Emit = (record) => emit({ attempt: `${run}-${path}${pass}`, path, pass, layout, ...record });
  const startedAt = Date.now();
  write({ type: 'journey-start', at: utc(startedAt), browserCache: pass === 1 ? 'empty' : 'kept', position });
  let startedWithEmptyCart = false;
  let isLate = false;
  let isGood = false;
  let result: Record<string, unknown> = {};
  let tab: Tab | undefined;
  const limit = setTimeout(() => {
    isLate = true;
    void tab?.close();
  }, JOURNEY_LIMIT_MS);
  try {
    tab = await Tab.open(context, ITEMS[path], layout === 'mobile', write);
    active = tab;
    // A signal may have come before there was a tab to close.
    if (isCancelled) throw new Stop('closed', 'cancelled');
    const shopper = new Shopper(tab, path, write);
    try {
      await shopper.run();
      isGood = shopper.findings.length === 0;
      result = { outcome: isGood ? 'verified' : 'findings' };
    } finally {
      startedWithEmptyCart = shopper.startedWithEmptyCart;
      result = { ...result, findings: shopper.findings };
    }
  } catch (error) {
    const { code, what } = tab?.failure(error) ?? new Stop('driver', 'no tab for the journey');
    result = { ...result, outcome: code, what };
    if (isLate) result = { ...result, outcome: 'timeout', what: 'the journey took too long' };
    if (isCancelled) result = { ...result, outcome: 'cancelled', what: 'stopped by the operator' };
  } finally {
    clearTimeout(limit);
    active = undefined;
  }
  const network = tab?.settle() ?? {};
  await tab?.close();
  // Never touch a pre-existing cart, even if its contents happen to match a test product.
  const isEmpty = startedWithEmptyCart && (await cleanUp(visit, write));
  const end = Date.now();
  write({ type: 'journey-end', at: utc(startedAt), end: utc(end), ...network, ...result, cartEmpty: isEmpty });
  return { isGood, isEmpty };
}

async function main(browser: Browser, { layout, passes, paths, region }: Options): Promise<boolean> {
  emit({
    type: 'run-start',
    at: utc(Date.now()),
    browser: browser.version(),
    importRunning: importState(process.env.AKROS_IMPORT_RUNNING),
    layout,
    order: paths.join(''),
    passes,
    region,
    target: new URL(SHOP).host,
  });
  let isGood = true;
  for (const [index, path] of paths.entries()) {
    if (isCancelled) return false;
    // A guest of its own: no cookies, storage or cached files of any other journey.
    const context = await browser.newContext({
      ...PROFILES[layout],
      acceptDownloads: false,
      locale: LAYOUTS.desktop.locale,
      serviceWorkers: 'block',
      timezoneId: LAYOUTS.desktop.timezoneId,
    });
    try {
      for (let pass: 1 | 2 = 1; ; pass = 2) {
        const result = await journey({ context, layout, pass, path, position: index + 1 });
        isGood &&= result.isGood && result.isEmpty;
        if (!result.isEmpty) return false;
        if (pass === passes || !result.isGood || isCancelled) break;
      }
    } finally {
      await context.close();
    }
  }
  return isGood && !isCancelled;
}

let options: Options | undefined;
try {
  const text = { type: 'string' } as const;
  const { values } = parseArgs({
    options: { layout: text, passes: text, paths: text, region: text, target: text },
  });
  options = optionsOf(values, Boolean(process.env.CI));
} catch (error) {
  process.stderr.write(`${isNativeError(error) ? error.message : 'Invalid arguments'}\n`);
  process.exitCode = 2;
}
if (options) {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, cancel);
  process.exitCode = 1;
  // The signals are ours: the browser has to outlive them until the cart is empty.
  const browser = await chromium.launch({
    args: BROWSER_ARGS,
    handleSIGHUP: false,
    handleSIGINT: false,
    handleSIGTERM: false,
  });
  try {
    const isGood = await main(browser, options);
    emit({ type: 'run-end', at: utc(Date.now()), outcome: isGood ? 'verified' : 'not verified' });
    process.exitCode = isGood ? 0 : 1;
  } finally {
    await browser.close();
  }
}
