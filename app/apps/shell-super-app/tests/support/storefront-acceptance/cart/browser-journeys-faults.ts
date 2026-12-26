import { Effect, FileSystem } from 'effect';

import {
  assortment,
  availability,
  cart,
  catalog,
  customerContext,
  pricing,
  tax,
} from '../../commerce-storefront-world.ts';
import type { Unit } from '../../commerce-storefront-world.ts';
import { WORDS } from './browser-facts.ts';
import { runBrowserSpec, writeBrowserInput } from './browser-spec.ts';
import type { BrowserWorld } from './browser-world.ts';
import type { JourneyRecord } from './cart-acceptance-model.mts';
import { check } from './journey-failure.ts';

/*
 * The owner outages of the Cart's browser run as faults of REAL processes (E29 #1906, #2002 F6; S7): the owner's process is
 * killed in the middle of the visit and started again afterwards, instead of the Shell answering 503 for it. The visitor
 * meets what a crashed release gives: the placement of the owner refuses the connection, the Shell relays that as the
 * owner's unavailability and D24 states the typed refusal; the page says what it says for an outage; and after the
 * restart the same visit works.
 *
 * Real: Chromium, the Storefront and its BFF, D24, the owner's process (SIGKILL and a new process on its port).
 * Not real: nothing here is answered by the harness; the lost reply of `i4.lost-reply` is a different tool (a transport
 * fault of the pass-through between BFF and D24) and stays one.
 */

/** The owners a Guest's Cart depends on, as the visitor meets them. */
export const BOUNDARIES: readonly Unit[] = [assortment, availability, pricing, tax, catalog, customerContext, cart];

export type FaultVerdict = Pick<JourneyRecord, 'blockedBy' | 'firstFailingStep' | 'observed' | 'outcome'>;

const quoted = (value: string): string => `“${value.trim().slice(0, 300)}”`;

const isAddition = ({ method, path }: { readonly method: string; readonly path: string }) =>
  method === 'POST' && path.includes('/carts/current/lines');

/** A Guest presses Add while the process of `owner` is dead (killed just before D24 receives the add), then it is restarted. */
const addWithProcessKilled = (bw: BrowserWorld, directory: string, owner: Unit) =>
  Effect.gen(function* addKilled() {
    bw.relay.beforeNext(isAddition, bw.world.killOwner(owner));
    const { add, cart: shown } = yield* runBrowserSpec(bw, directory, 'outage.add').pipe(
      Effect.ensuring(bw.world.restartOwner(owner)),
    );
    // TAX never stops an add: the Cart verifies the Tax again at the read.
    const expected = owner === tax ? 'ADDED' : 'UNAVAILABLE';
    yield* check(
      add?.state === expected,
      `with the ${owner} process killed the page said ${quoted(add?.text ?? '')}, not the ${expected === 'ADDED' ? 'acceptance of the add' : quoted(WORDS.unavailable)}`,
    );
    yield* check(
      shown?.state === (owner === tax ? 'LINES' : 'EMPTY'),
      `after the add with the ${owner} process killed the Cart screen shows ${shown?.state ?? 'nothing'}: nothing may be half-written, and the outage is never an empty Cart`,
    );
    return `${owner} (${String(add?.status)})`;
  });

/** Every boundary owner killed in turn during an add and restarted, then the same Guest's add works with all of them back. */
export const ownerProcessOutage = (bw: BrowserWorld, only: readonly string[]) =>
  Effect.gen(function* processOutage() {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    yield* writeBrowserInput(bw, directory);
    const said: string[] = [];
    for (const owner of BOUNDARIES.filter((unit) => only.length === 0 || only.includes(unit))) {
      said.push(yield* addWithProcessKilled(bw, directory, owner));
    }
    const recovered = yield* runBrowserSpec(bw, directory, 'guest.hold');
    yield* check(
      recovered.steps['ready'] === 'true',
      `after every owner process is back the Guest's Cart is not READY: ${(recovered.steps['screen'] ?? '').slice(0, 300)}`,
    );
    const done: FaultVerdict = {
      observed: `adding with the process of each owner killed in turn (${said.join(', ')}) said ${quoted(WORDS.unavailable)} (TAX: the add is accepted and its Tax verified again later) and left no half-written Cart; after the restarts the same visitor's Cart is READY`,
      outcome: 'PASSED',
    };
    return done;
  });
