import { beforeEach, expect, it } from 'effect-rstest';

import { parseRecentApps, rememberApp } from '../../src/routes/shell-recent-apps.ts';

const storageKey = (principalId: string) => `ontos.shell.recent-apps.v1:${principalId}`;
const stored = (principalId: string) => parseRecentApps(localStorage.getItem(storageKey(principalId)));

beforeEach(() => {
  localStorage.clear();
});

it('keeps the newest app first, without repeats and at most eight', () => {
  for (const app of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'c']) {
    rememberApp('person-1', app);
  }
  expect(stored('person-1')).toEqual(['c', 'i', 'h', 'g', 'f', 'e', 'd', 'b']);
});

it('keeps one list per person', () => {
  rememberApp('person-1', 'sales');
  rememberApp('person-2', 'finance');
  expect(stored('person-1')).toEqual(['sales']);
  expect(stored('person-2')).toEqual(['finance']);
});

it('counts a damaged list as none and replaces it with the next app', () => {
  for (const raw of [null, '', 'sales', '{"sales":1}', '[1]']) {
    expect(parseRecentApps(raw)).toEqual([]);
  }
  localStorage.setItem(storageKey('person-1'), '{broken');
  rememberApp('person-1', 'sales');
  expect(stored('person-1')).toEqual(['sales']);
});
