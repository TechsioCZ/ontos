import { Option } from 'effect';
import { expect, it } from 'effect-rstest';

import type { SearchAnswer, SearchAudience, SearchIdentity } from '../../src/search/search-wire.ts';
import type { SearchPanel } from '../../src/search/search-panel.ts';
import { ask, idle, receive } from '../../src/search/search-panel.ts';

const guest: SearchAudience = { company: Option.none<string>(), market: Option.none<string>(), signedIn: false };

const suggestionsIdentity = (overrides?: {
  readonly audience?: SearchAudience;
  readonly language?: string;
  readonly query?: string;
}): SearchIdentity => ({
  audience: overrides?.audience ?? guest,
  question: { kind: 'suggestions', language: overrides?.language ?? 'cs-CZ', query: overrides?.query ?? 'šroub' },
});

const brandA = '3f7a2e4c-1b2d-4c3e-8a9f-0b1c2d3e4f5a';
const brandB = '5c8e1d2f-3a4b-4c5d-9e6f-1a2b3c4d5e6f';

const listIdentity = (overrides?: {
  readonly audience?: SearchAudience;
  readonly brandId?: string;
  readonly language?: string;
  readonly query?: string;
}): SearchIdentity => ({
  audience: overrides?.audience ?? guest,
  question: {
    filters: overrides?.brandId === undefined ? {} : { brandIds: [overrides.brandId] },
    kind: 'list',
    language: overrides?.language ?? 'cs-CZ',
    query: overrides?.query ?? 'šroub',
    sort: 'RELEVANCE',
  },
});

const suggestionsAnswer = (identity: SearchIdentity): SearchAnswer => ({
  answer: { groups: [], state: 'suggestions' },
  identity,
  kind: 'suggestions',
  outcome: 'ANSWER',
});

const listAnswer = (identity: SearchIdentity): SearchAnswer => ({
  answer: { items: [], sort: 'RELEVANCE', state: 'results' },
  identity,
  kind: 'list',
  outcome: 'ANSWER',
});

const asked = (panel: SearchPanel) => {
  expect(panel.phase).toBe('PENDING');
  if (panel.phase !== 'PENDING') {
    throw new Error('expected a PENDING panel');
  }
  return panel;
};

it('accepts the answer of the current ask', () => {
  const identity = suggestionsIdentity();
  const answer = suggestionsAnswer(identity);
  const shown = receive(ask(idle, identity, 1), 1, answer);
  expect(shown).toEqual({ answer, identity, phase: 'SHOWN', request: 1 });
});

it('drops a late answer for older text and shows the answer for the newer text', () => {
  const oldIdentity = suggestionsIdentity({ query: 'šroub' });
  const newIdentity = suggestionsIdentity({ query: 'matice' });
  const afterOlder = receive(ask(ask(idle, oldIdentity, 1), newIdentity, 2), 1, suggestionsAnswer(oldIdentity));
  expect(afterOlder).toEqual({ identity: newIdentity, phase: 'PENDING', request: 2 });
  const shown = receive(afterOlder, 2, suggestionsAnswer(newIdentity));
  expect(shown.phase).toBe('SHOWN');
});

it('drops a late answer after a language change', () => {
  const oldIdentity = suggestionsIdentity({ language: 'cs-CZ' });
  const newIdentity = suggestionsIdentity({ language: 'en-GB' });
  const panel = receive(ask(ask(idle, oldIdentity, 1), newIdentity, 2), 1, suggestionsAnswer(oldIdentity));
  expect(panel).toEqual({ identity: newIdentity, phase: 'PENDING', request: 2 });
});

it('drops a late answer after sign-in', () => {
  const oldIdentity = suggestionsIdentity({ audience: guest });
  const newIdentity = suggestionsIdentity({
    audience: { company: Option.none<string>(), market: Option.none<string>(), signedIn: true },
  });
  const panel = receive(ask(ask(idle, oldIdentity, 1), newIdentity, 2), 1, suggestionsAnswer(oldIdentity));
  expect(panel).toEqual({ identity: newIdentity, phase: 'PENDING', request: 2 });
});

it('drops a late answer after a company change', () => {
  const oldIdentity = suggestionsIdentity({
    audience: { company: Option.some('A'), market: Option.none<string>(), signedIn: true },
  });
  const newIdentity = suggestionsIdentity({
    audience: { company: Option.some('B'), market: Option.none<string>(), signedIn: true },
  });
  const panel = receive(ask(ask(idle, oldIdentity, 1), newIdentity, 2), 1, suggestionsAnswer(oldIdentity));
  expect(panel).toEqual({ identity: newIdentity, phase: 'PENDING', request: 2 });
});

it('drops a late answer after a market change', () => {
  const oldIdentity = suggestionsIdentity({
    audience: { company: Option.none<string>(), market: Option.some('cs-CZ'), signedIn: false },
  });
  const newIdentity = suggestionsIdentity({
    audience: { company: Option.none<string>(), market: Option.some('en-GB'), signedIn: false },
  });
  const panel = receive(ask(ask(idle, oldIdentity, 1), newIdentity, 2), 1, suggestionsAnswer(oldIdentity));
  expect(panel).toEqual({ identity: newIdentity, phase: 'PENDING', request: 2 });
});

it('drops an older request even when its identity is the same', () => {
  const identity = suggestionsIdentity();
  const panel = receive(ask(ask(idle, identity, 1), identity, 2), 1, suggestionsAnswer(identity));
  expect(panel).toEqual({ identity, phase: 'PENDING', request: 2 });
});

it('drops an answer whose echoed identity differs from the asked one although the request matches', () => {
  const identity = suggestionsIdentity();
  const panel = receive(ask(idle, identity, 1), 1, suggestionsAnswer(suggestionsIdentity({ query: 'matice' })));
  expect(panel).toEqual({ identity, phase: 'CONTEXT_CHANGED', request: 1 });
});

it('drops a shown answer at once when asked with a new language', () => {
  const shownIdentity = listIdentity({ language: 'cs-CZ' });
  const shown = receive(ask(idle, shownIdentity, 1), 1, listAnswer(shownIdentity));
  expect(shown.phase).toBe('SHOWN');
  const next = ask(shown, listIdentity({ language: 'en-GB' }), 2);
  expect(next).toEqual({ identity: listIdentity({ language: 'en-GB' }), phase: 'PENDING', request: 2 });
  expect(asked(next).stale).toBeUndefined();
});

it('keeps the shown list answer as stale when only the filters change, and the new answer replaces it', () => {
  const shownIdentity = listIdentity({ brandId: brandA });
  const shownAnswer = listAnswer(shownIdentity);
  const shown = receive(ask(idle, shownIdentity, 1), 1, shownAnswer);
  expect(shown.phase).toBe('SHOWN');
  const nextIdentity = listIdentity({ brandId: brandB });
  const pending = ask(shown, nextIdentity, 2);
  expect(pending).toEqual({ identity: nextIdentity, phase: 'PENDING', request: 2, stale: shownAnswer });
  const nextAnswer = listAnswer(nextIdentity);
  expect(receive(pending, 2, nextAnswer)).toEqual({
    answer: nextAnswer,
    identity: nextIdentity,
    phase: 'SHOWN',
    request: 2,
  });
});

it('rejects a different language echo for the current request', () => {
  const identity = suggestionsIdentity();
  const echo = suggestionsIdentity({ language: 'en-GB' });
  const panel = receive(ask(idle, identity, 1), 1, suggestionsAnswer(echo));
  expect(panel).toEqual({ identity, phase: 'CONTEXT_CHANGED', request: 1 });
  expect(panel).not.toHaveProperty('answer');
});

it('rejects a different signedIn echo for the current request', () => {
  const identity = suggestionsIdentity();
  const echo = suggestionsIdentity({ audience: { ...guest, signedIn: true } });
  const panel = receive(ask(idle, identity, 1), 1, suggestionsAnswer(echo));
  expect(panel).toEqual({ identity, phase: 'CONTEXT_CHANGED', request: 1 });
  expect(panel).not.toHaveProperty('answer');
});

it('rejects a different company echo for the current request', () => {
  const identity = suggestionsIdentity();
  const echo = suggestionsIdentity({ audience: { ...guest, company: Option.some(brandA) } });
  const panel = receive(ask(idle, identity, 1), 1, suggestionsAnswer(echo));
  expect(panel).toEqual({ identity, phase: 'CONTEXT_CHANGED', request: 1 });
  expect(panel).not.toHaveProperty('answer');
});

it('rejects a different market echo for the current request', () => {
  const identity = suggestionsIdentity();
  const echo = suggestionsIdentity({ audience: { ...guest, market: Option.some('cs-CZ') } });
  const panel = receive(ask(idle, identity, 1), 1, suggestionsAnswer(echo));
  expect(panel).toEqual({ identity, phase: 'CONTEXT_CHANGED', request: 1 });
  expect(panel).not.toHaveProperty('answer');
});

const browse = (id: string, brandIds: string[]): SearchIdentity => ({
  audience: guest,
  question: { filters: { brandIds, categoryIds: [id] }, kind: 'list', language: 'cs-CZ', query: '' },
});
it('keeps controls during rapid changes but never carries a page across categories', () => {
  const first = browse(brandA, []);
  const answer = listAnswer(first);
  const shown = receive(ask(idle, first, 1), 1, answer);
  const pending = ask(shown, browse(brandA, [brandA]), 2);
  const latest = ask(pending, browse(brandA, [brandB]), 3);
  expect(asked(latest).stale).toEqual(answer);
  expect(asked(ask(latest, browse(brandB, []), 4)).stale).toBeUndefined();
});
