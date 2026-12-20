// @rstest-environment happy-dom
// The guide under the Shell's real copy, copying through the test DOM's own clipboard.
import { settle, waitUntil } from '@app/admin-ui/testing/module-ui';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Effect } from 'effect';
import { afterEach, expect, it } from 'effect-rstest';
import type { ComponentProps } from 'react';

import { connectGuide } from '../../../../src/routes/[lang]/profile/connected-apps-guide-model.ts';
import { ConnectedAppsGuide } from '../../../../src/routes/[lang]/profile/connected-apps-guide.tsx';
import { ShellI18n, shellLocaleCopy } from '../../../support/shell-i18n.tsx';

const translations = shellLocaleCopy('cs');
const translate = (key: string, values?: Record<string, string>) => translations.t(key, values ?? {});
const url = 'https://tenant.example.test/mcp';

/** The clipboard's own permission; TypeScript's DOM names omit `clipboard-write`, so it is read as the DOM spells it. */
const clipboardWrite: PermissionDescriptor = JSON.parse('{"name":"clipboard-write"}');

/** Sets the page's clipboard permission, as the person granted or refused it. */
const setClipboardPermission = async (state: PermissionState) => {
  Reflect.set(await navigator.permissions.query(clipboardWrite), 'state', state);
};
const clipboardPermission = (state: PermissionState) => Effect.promise(async () => await setClipboardPermission(state));

afterEach(async () => {
  cleanup();
  await setClipboardPermission('granted');
});

const renderGuide = (clipboardEnvironment?: ComponentProps<typeof ConnectedAppsGuide>['clipboardEnvironment']) =>
  render(
    <ShellI18n translations={translations}>
      <ConnectedAppsGuide clipboardEnvironment={clipboardEnvironment} mcpUrl={url} />
    </ShellI18n>,
  );

const clipboardText = Effect.promise(async () => await navigator.clipboard.readText());

/** Settles until the clipboard holds `expected`; returns what it holds. */
const clipboardHolds = (expected: string, attempts = 400): Effect.Effect<string> =>
  clipboardText.pipe(
    Effect.flatMap((held) =>
      held === expected || attempts === 0
        ? Effect.succeed(held)
        : settle.pipe(Effect.andThen(clipboardHolds(expected, attempts - 1))),
    ),
  );

const clientSection = (id: string) => {
  const section = document.querySelector<HTMLElement>(`section[aria-labelledby="mcp-guide-${id}"]`);
  if (!section) {
    throw new Error(`Missing guide: ${id}`);
  }
  return section;
};
const control = (root: ParentNode, selector: string) => {
  const element = root.querySelector<HTMLElement>(selector);
  if (!element) {
    throw new Error(`Missing guide control: ${selector}`);
  }
  return element;
};
const addressButton = () => control(document, 'div:has(> code) + div button');
const promptButton = (section: HTMLElement) =>
  control(section, section.querySelector('pre') === null ? 'ol + div button' : 'pre + div + div button');
const click = (element: HTMLElement) =>
  Effect.sync(() => {
    fireEvent.click(element);
  }).pipe(Effect.andThen(settle));

it.live.each(['cs', 'en'] as const)('links every client to its documentation and lists its steps in %s', (language) =>
  Effect.sync(() => {
    const expectedCopy = shellLocaleCopy(language);
    const clients = connectGuide(url, (key, values) => expectedCopy.t(key, values ?? {}));
    const copy = expectedCopy.cloneInstance({ forkResourceStore: true, initAsync: false });
    copy.addResourceBundle(
      language,
      'translation',
      structuredClone(expectedCopy.getResourceBundle(language, 'translation')),
    );
    const view = render(
      <ShellI18n translations={copy}>
        <ConnectedAppsGuide mcpUrl={url} />
      </ShellI18n>,
    );
    // This component renders its instructions synchronously; no clipboard operation has started.
    expect(
      Array.from(view.container.querySelectorAll('section[aria-labelledby]'), (section) =>
        section.getAttribute('aria-labelledby')?.replace('mcp-guide-', ''),
      ),
    ).toEqual(['chatgpt', 'claude', 'claude-code', 'vscode', 'cursor']);
    for (const client of clients) {
      const section = clientSection(client.id);
      expect(within(section).getAllByRole('listitem')).toHaveLength(client.steps.length);
      expect(within(section).getByRole('link').getAttribute('href')).toBe(client.docs);
    }
  }),
);

it.live.each(['chatgpt', 'claude', 'claude-code', 'vscode', 'cursor'])(
  'copies the selected client prompt for %s',
  (id) =>
    Effect.gen(function* copyGuidedPrompt() {
      renderGuide();
      const client = connectGuide(url, translate).find((entry) => entry.id === id);
      const section = clientSection(id);
      yield* click(promptButton(section));
      const prompt = yield* clipboardHolds(client?.prompt ?? '');
      expect(prompt).toBe(client?.prompt);

      expect(prompt).toContain(url);
    }),
);

it.live('copies the environment URL and client configurations exactly once each without credentials', () =>
  Effect.gen(function* copyConfigurations() {
    const writes: string[] = [];
    renderGuide({
      clipboard: {
        writeText: (value) => {
          writes.push(value);
          return Promise.resolve();
        },
      },
    });
    yield* click(addressButton());

    const claudeCode = clientSection('claude-code');
    yield* click(control(claudeCode, 'pre + div button'));

    const cursor = clientSection('cursor');
    yield* click(control(cursor, 'pre + div button'));

    yield* waitUntil(() => writes.length === 3);
    expect(writes).toEqual([
      url,
      `claude mcp add --transport http ontos ${url}`,
      JSON.stringify({ mcpServers: { ontos: { url } } }),
    ]);
  }),
);

it.live('offers manual address copying when the browser has no clipboard API', () =>
  Effect.gen(function* missingClipboard() {
    renderGuide({});
    yield* click(addressButton());
    yield* waitUntil(() => screen.queryByRole('alert') !== null);
    expect(addressButton().hasAttribute('disabled')).toBe(false);
  }),
);

it.live('exposes the prompt for manual copying when clipboard access fails', () =>
  Effect.gen(function* refusedClipboard() {
    yield* clipboardPermission('denied');
    renderGuide();
    const section = clientSection('chatgpt');
    yield* click(promptButton(section));
    yield* Effect.promise(() => within(section).findByRole('alert'));
    const toggle = within(section).getByRole('button', { expanded: false });
    yield* Effect.promise(() => userEvent.click(toggle));
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const prompt = control(section, `[id="${toggle.getAttribute('aria-controls')}"]`);
    expect(prompt.hasAttribute('hidden')).toBe(false);
    expect(prompt.textContent).toContain(url);
    // The address falls back to manual selection the same way.
    yield* click(addressButton());
    yield* Effect.promise(() => within(addressButton().parentElement ?? document.body).findByRole('alert'));
  }),
);
