import { Effect, Fiber, Option } from 'effect';
import type { Duration } from 'effect';
import { AccountLoss, AccountReady } from './account-lifecycle.ts';
import { useContext, useEffect, useEffectEvent, useRef, useState } from 'react';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { askSearch } from './ask-search.ts';
import { ask, idle, receive } from './search-panel.ts';
import type { SearchPanel } from './search-panel.ts';
import { identityKey, SEARCH_PATH } from './search-wire.ts';
import type { SearchAnswer, SearchIdentity } from './search-wire.ts';

const searchAfter = Effect.fn('StorefrontSearch.searchAfter')(function* search(
  delay: Duration.Input,
  identity: SearchIdentity,
  request: number,
  observe: (answer: SearchAnswer) => void,
  setPanel: (update: (current: SearchPanel) => SearchPanel) => void,
) {
  yield* Effect.sync(() => setPanel((current) => ask(current, identity, request)));
  yield* Effect.sleep(delay);
  const result = yield* askSearch(new URL(SEARCH_PATH, globalThis.location.origin).href, identity.question);
  const answer = Option.getOrElse(result, (): SearchAnswer => ({
    identity,
    outcome: 'REFUSED',
    reason: 'SEARCH_UNAVAILABLE',
  }));
  yield* Effect.sync(() => observe(answer));
  yield* Effect.sync(() => setPanel((current) => receive(current, request, answer)));
});
export const useSearchAnswer = (identity: SearchIdentity | undefined, delay: Duration.Input): SearchPanel => {
  const observe = useContext(AccountLoss);
  const ready = useContext(AccountReady);
  const [panel, setPanel] = useState<SearchPanel>(idle);
  const counter = useRef(0);
  const key = identity === undefined ? '' : identityKey(identity);
  const currentIdentity = useEffectEvent(() => identity);
  useEffect(() => {
    const asked = currentIdentity();
    if (ready === false || key === '' || asked === undefined) {
      const reset = browserRuntime.runFork(Effect.sync(() => setPanel(idle)));
      return () => {
        browserRuntime.runFork(Fiber.interrupt(reset));
      };
    }
    counter.current += 1;
    const request = counter.current;
    const fiber = browserRuntime.runFork(searchAfter(delay, asked, request, observe, setPanel));
    return () => {
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [key, delay, ready, observe]);
  if (identity === undefined) {
    return idle;
  }
  // Keep same-query controls mounted between the URL render and the effect starting its request.
  return panel.phase === 'IDLE' || identityKey(panel.identity) !== key ? ask(panel, identity, 0) : panel;
};
