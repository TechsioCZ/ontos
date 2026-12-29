import { Deferred, Effect, FileSystem } from 'effect';

import { runBrowserSpec, writeBrowserInput } from './browser-spec.ts';
import type { BrowserWorld } from './browser-world.ts';
import type { JourneyRecord } from './cart-acceptance-model.mts';
import { check } from './journey-failure.ts';

/*
 * Concurrency from two real pages through the BFF (E29 #1906, #2002 B1, H1; S9): one Guest's two pages change the one line
 * at the same instant, each to another quantity. The harness sends nothing to D24; what D24 saw is read from the pass-through
 * between the BFF and D24, and the Cart the owner holds afterwards from a fresh read of the page.
 *
 * Real: Chromium (one context, two pages), the Storefront and its BFF, D24, the owners. Not real: nothing in this journey.
 */
export type ConcurrencyVerdict = Pick<JourneyRecord, 'blockedBy' | 'firstFailingStep' | 'observed' | 'outcome'>;

const isChange = ({ method, path }: { readonly method?: string | undefined; readonly path: string }) =>
  method === 'PATCH' && path.includes('/carts/current/lines/');

const isCartRead = ({ method, path }: { readonly method: string; readonly path: string }) =>
  method === 'GET' && /\/carts\/current(?:\?|$)/u.test(path);

/** Two pages of one Guest change the same line to 2 and to 3 in the same instant. */
export const twoPagesChangeTheSameLine = (bw: BrowserWorld) =>
  Effect.gen(function* twoPages() {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    yield* writeBrowserInput(bw, directory);
    const mark = bw.relay.calls().length;
    // Neither tab should need the other's response to start its read. Hold the first at the relay, not in Playwright:
    // routing the request in Chromium would disable the very HTTP cache whose queue used to serialize these reads.
    const both = yield* Deferred.make<boolean>();
    bw.relay.beforeNext(
      isCartRead,
      Effect.gen(function* waitForOtherTab() {
        bw.relay.beforeNext(isCartRead, Deferred.succeed(both, true).pipe(Effect.asVoid));
        yield* Deferred.await(both);
      }),
    );
    const facts = yield* runBrowserSpec(bw, directory, 'concurrent.pages').pipe(
      Effect.ensuring(Deferred.succeed(both, false)),
    );
    yield* check(yield* Deferred.await(both), 'the two pages did not open the Cart independently');
    const changes = bw.relay
      .calls()
      .slice(mark)
      .filter(({ request }) => isChange(request));
    const statuses = changes.map(({ response }) => response.status);
    const said = (key: string) => facts.steps[key] ?? '';
    yield* check(
      changes.length >= 2,
      `D24 saw ${String(changes.length)} change(s) of the line, not one from each page`,
    );
    yield* check(
      statuses.every((status) => status < 500),
      `D24 answered a change with a server error: ${statuses.join(', ')}`,
    );
    yield* check(
      statuses.includes(200),
      `no change was applied: D24 answered ${statuses.join(', ')} and the pages said ${said('screen1').slice(0, 200)} | ${said('screen2').slice(0, 200)}`,
    );
    yield* check(said('lines') === '1', `the Cart holds ${said('lines')} lines after the two changes, not one`);
    yield* check(
      ['2', '3'].includes(said('final')),
      `the Cart holds quantity ${said('final')}, neither of the two typed`,
    );
    // The page that lost must not show a quantity the owner does not hold without saying so.
    for (const page of ['1', '2']) {
      const shown = said(`shown${page}`);
      const screen = said(`screen${page}`);
      yield* check(
        shown === said('final') || /nelze|změn|znovu|aktuální|obnov/iu.test(screen),
        `page ${page} shows ${shown} while the Cart holds ${said('final')}, and says nothing: ${screen.slice(0, 300)}`,
      );
    }
    const done: ConcurrencyVerdict = {
      observed: `two pages of one Guest changed the one line at the same instant (2 and 3): D24 saw ${String(changes.length)} changes answered ${statuses.join(', ')}, the pages were answered ${said('status1')} and ${said('status2')} and showed ${said('shown1')} and ${said('shown2')}, the Cart holds ${said('final')} on ${said('lines')} line; nothing was sent to D24 by the harness`,
      outcome: 'PASSED',
    };
    return done;
  });
