/**
 * The state of one asked search panel. An answer belongs to exactly the ask it was made for: the request number keeps
 * answers apart and the echoed identity keeps an answer of another audience or question out. Both checks exist because
 * cancelling the request is an optimisation, not authorization (#1647 D4-F05).
 */
import type { SearchAnswer, SearchIdentity } from './search-wire.ts';
import { Schema } from 'effect';
import { identityKey, SearchAudienceSchema } from './search-wire.ts';

export type SearchPanel =
  | { readonly phase: 'IDLE' }
  | { readonly identity: SearchIdentity; readonly phase: 'CONTEXT_CHANGED'; readonly request: number }
  | {
      readonly identity: SearchIdentity;
      readonly phase: 'PENDING';
      readonly request: number;
      readonly stale?: SearchAnswer;
    }
  | {
      readonly answer: SearchAnswer;
      readonly identity: SearchIdentity;
      readonly phase: 'SHOWN';
      readonly request: number;
    };

export const idle: SearchPanel = { phase: 'IDLE' };

const sameAudience = Schema.toEquivalence(SearchAudienceSchema);

/**
 * Only a listing of the same audience, language and query with a new filter, sort or cursor keeps what was shown: the
 * Products still answer the same text, so the old page stays visible while the new one is on its way.
 */
const keepsShown = (shown: SearchIdentity, next: SearchIdentity): boolean =>
  sameAudience(shown.audience, next.audience) &&
  shown.question.kind === 'list' &&
  next.question.kind === 'list' &&
  shown.question.language === next.question.language &&
  shown.question.query === next.question.query &&
  (shown.question.query !== '' ||
    shown.question.filters.categoryIds?.join(',') === next.question.filters.categoryIds?.join(','));

/** The visitor asked; anything shown for another identity is let go at once. */
export const ask = (panel: SearchPanel, identity: SearchIdentity, request: number): SearchPanel => {
  const pending = panel.phase === 'PENDING' ? panel.stale : undefined;
  const previous = panel.phase === 'SHOWN' ? panel.answer : pending;
  const stale = previous !== undefined && keepsShown(previous.identity, identity) ? previous : undefined;
  return stale === undefined ? { identity, phase: 'PENDING', request } : { identity, phase: 'PENDING', request, stale };
};

/** An answer is shown only for the current request and the identity it was asked for; any other is dropped. */
export const receive = (panel: SearchPanel, request: number, answer: SearchAnswer): SearchPanel => {
  if (panel.phase !== 'PENDING' || request !== panel.request) {
    return panel;
  }
  if (identityKey(answer.identity) !== identityKey(panel.identity)) {
    return { identity: panel.identity, phase: 'CONTEXT_CHANGED', request };
  }
  return { answer, identity: panel.identity, phase: 'SHOWN', request };
};
