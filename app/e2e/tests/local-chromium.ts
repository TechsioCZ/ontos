import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { BrowserProvider } from '@e2e-dev/web';

/*
 * `web()` starts Chromium without a way to pass it switches. A suite that maps a shop's host name to loopback, trusts
 * one test certificate, or turns page scripts off starts the same pinned build here, and `web({ browser })` attaches to it.
 */
const engine = createRequire(createRequire(import.meta.url).resolve('@e2e-dev/web'));
const { chromium }: { chromium: { executablePath: () => string } } = engine('playwright-core');

/** Page scripts do not run; the test's own `evaluate` still does. */
export const SCRIPTS_OFF = '--blink-settings=scriptEnabled=false';

const LISTENING = /^DevTools listening on (?<endpoint>ws:\/\/\S+)$/u;

const endpointOf = async (browser: ChildProcess): Promise<string> => {
  const said: string[] = [];
  if (browser.stderr !== null) {
    for await (const line of createInterface({ input: browser.stderr })) {
      const endpoint = LISTENING.exec(line)?.groups?.['endpoint'];
      if (endpoint !== undefined) {
        // Keep the pipe flowing: a full one would stall the browser.
        browser.stderr.resume();
        return endpoint;
      }
      said.push(line);
    }
  }
  throw new Error(`Chromium ended before it opened its DevTools endpoint:\n${said.join('\n')}`);
};

export const localChromium = (switches: readonly string[]): BrowserProvider => {
  const running = new Map<string, { readonly browser: ChildProcess; readonly profile: string }>();
  return {
    acquire: async () => {
      const profile = await mkdtemp(path.join(tmpdir(), 'e2e-chromium-'));
      const browser = spawn(
        chromium.executablePath(),
        [
          '--headless',
          // As the engine starts it: CI hosts refuse the user namespaces the sandbox needs.
          '--no-sandbox',
          '--remote-debugging-port=0',
          `--user-data-dir=${profile}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-networking',
          ...switches,
          'about:blank',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      running.set(profile, { browser, profile });
      return { cdpEndpoint: await endpointOf(browser), id: profile };
    },
    name: 'local Chromium',
    release: async ({ id }) => {
      const lease = running.get(id);
      if (lease === undefined) {
        return;
      }
      running.delete(id);
      if (lease.browser.exitCode === null && lease.browser.signalCode === null) {
        const ended = once(lease.browser, 'exit');
        lease.browser.kill();
        await ended;
      }
      await rm(lease.profile, { force: true, maxRetries: 5, recursive: true });
    },
  };
};
