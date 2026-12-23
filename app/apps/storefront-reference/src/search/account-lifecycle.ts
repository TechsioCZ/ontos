import { discardSearchCursor } from './use-search-url.ts';
import { Effect, Schema } from 'effect';
import { constVoid } from 'effect/Function';
import { createContext, useMemo, useSyncExternalStore } from 'react';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { refreshAccount } from './account-request.ts';
import type { Account } from './account-wire.ts';
import { SearchAudienceSchema } from './search-wire.ts';
import type { SearchAnswer, SearchAudience } from './search-wire.ts';

export const AccountReady = createContext<boolean | undefined>(undefined);
export const AccountLoss = createContext<(answer: SearchAnswer) => void>(constVoid);
const sameAudience = Schema.toEquivalence(SearchAudienceSchema);
interface State {
  readonly account: Account | null;
  readonly denied: boolean;
  readonly failed: boolean;
}
type Fields = Record<string, string>;
const name = 'storefront-search-account';
export const accountLifecycle = (
  clear: () => void,
  show: (state: State, transitioned: boolean, generation: number) => void,
  request: (receive: (state: State) => void, lost: () => void, fields?: Fields) => void,
  initialAudience: SearchAudience,
  broadcast: (message?: 'recheck' | 'refused') => void,
) => {
  let verified = initialAudience;
  let generation = 0;
  let hidden = false;
  let transitioned = false;
  let restoring = false;
  let refused = false;
  const invalidate = () => {
    generation += 1;
    clear();
  };
  const read = (fields?: Fields, peer = false) => {
    generation += 1;
    const ticket = generation;
    const announce = !transitioned;
    const lost = () => {
      if (generation === ticket) {
        transitioned = true;
        clear();
      }
      if (announce) {
        broadcast();
      }
    };
    request(
      (next) => {
        if (!hidden && generation === ticket) {
          const current = next.account?.audience;
          const independent = restoring || !peer;
          restoring = false;
          if (!transitioned && current !== undefined && !sameAudience(current, verified)) {
            lost();
          } else if (!transitioned && independent && current?.signedIn === true) {
            // Equal company and market do not prove continuity of the HttpOnly session.
            broadcast('recheck');
          }
          // A valid session does not override a search denial. Do not remount the denied query.
          refused &&= current?.signedIn === true && sameAudience(current, verified);
          if (current !== undefined) {
            verified = current;
          }
          show(refused ? { ...next, denied: true } : next, transitioned || current === undefined, ticket);
          transitioned = false;
        }
      },
      lost,
      fields,
    );
  };
  const transition = (fields?: Fields, searchRefused = false) => {
    refused = searchRefused;
    transitioned = true;
    invalidate();
    if (!hidden || fields !== undefined) {
      read(fields);
    }
  };
  return {
    dispose: () => {
      hidden = true;
      generation += 1;
    },
    hide: () => {
      hidden = true;
      invalidate();
    },
    observe: (ticket: number, answer: SearchAnswer) => {
      if (ticket !== generation || hidden || !verified.signedIn) {
        return;
      }
      if (
        !sameAudience(answer.identity.audience, verified) ||
        (answer.outcome === 'REFUSED' && (answer.reason === 'SIGN_IN_REQUIRED' || answer.reason === 'ACCESS_DENIED'))
      ) {
        broadcast('refused');
        transition(undefined, true);
      }
    },
    read,
    recheck: () => {
      invalidate();
      if (!hidden) {
        read(undefined, true);
      }
    },
    restore: () => {
      hidden = false;
      restoring = true;
      refused = false;
      invalidate();
      read();
    },
    transition,
  };
};
interface View {
  readonly generation: number;
  readonly observe: (answer: SearchAnswer) => void;
  readonly ready: boolean;
  readonly state: State;
}
const lockedAccount = (broadcast: () => void, lost: () => void, fields?: Fields) =>
  Effect.tryPromise((signal): PromiseLike<State> =>
    navigator.locks.request(name, { mode: 'exclusive', signal }, (): PromiseLike<State> => {
      // Even state reads may expire cookies. Queue peers until the retry has settled.
      if (fields !== undefined) {
        broadcast();
      }
      return browserRuntime.runPromise(refreshAccount(globalThis.location.origin, lost, fields));
    }),
  ).pipe(
    Effect.timeout('60 seconds'),
    Effect.orElseSucceed(() => ({ account: null, denied: false, failed: true })),
  );
const accountStore = (audience: SearchAudience, listing: boolean) => {
  const initial = {
    generation: 0,
    observe: constVoid,
    ready: false,
    state: { account: { audience, companies: [] }, denied: false, failed: false },
  };
  let view: View | null = initial;
  let change: (fields: Fields) => void = constVoid;
  const subscribe = (notify: () => void) => {
    if (globalThis.location.protocol !== 'https:') {
      return constVoid;
    }
    const channel = new BroadcastChannel(name);
    const publish = channel.postMessage.bind(channel);
    const broadcast = (message?: 'recheck' | 'refused') => publish(message ?? 'invalidate');
    const lifecycle = accountLifecycle(
      () => {
        view = null;
        notify();
      },
      (state, transitioned, generation) => {
        if (listing && transitioned) {
          discardSearchCursor();
        }
        view = { generation, observe: (answer) => lifecycle.observe(generation, answer), ready: true, state };
        notify();
      },
      (receive, lost, fields) => {
        browserRuntime.runFork(lockedAccount(broadcast, lost, fields).pipe(Effect.map(receive)));
      },
      audience,
      broadcast,
    );
    change = lifecycle.transition;
    channel.addEventListener('message', (event) => {
      if (event.data === 'recheck') {
        lifecycle.recheck();
      } else {
        lifecycle.transition(undefined, event.data === 'refused');
      }
    });
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) {
        lifecycle.restore();
      }
    };
    const visibility = () => {
      if (document.hidden) {
        lifecycle.hide();
      } else {
        lifecycle.restore();
      }
    };
    document.addEventListener('visibilitychange', visibility);
    globalThis.addEventListener('pagehide', lifecycle.hide);
    globalThis.addEventListener('pageshow', restore);
    if (document.hidden) {
      lifecycle.hide();
    } else {
      lifecycle.read();
    }
    return () => {
      lifecycle.dispose();
      document.removeEventListener('visibilitychange', visibility);
      globalThis.removeEventListener('pagehide', lifecycle.hide);
      globalThis.removeEventListener('pageshow', restore);
      channel.close();
    };
  };
  return { change: (fields: Fields) => change(fields), snapshot: () => view, subscribe };
};
export const useAccountLifecycle = (audience: SearchAudience, listing: boolean) => {
  const store = useMemo(() => accountStore(audience, listing), [audience, listing]);
  const view = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return { change: store.change, view };
};
