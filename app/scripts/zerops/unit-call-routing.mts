/**
 * Where a unit process sends its loopback calls to the units of this host (http-processes.mts, "Load across the
 * processes of a set"). Every such call of a unit process goes through Node's process-global undici dispatcher (`fetch`,
 * the Shell's module API relay); this file installs it.
 *
 * - An owner or storefront search process calls the units it serves itself on its own ports, so the request the host
 *   gave it stays in it; its calls to the Shell (mints, the module API relay a storefront search goes through) go to the
 *   Shell processes in turn, and its calls to the units of the other set to that set's processes in turn.
 * - A Shell process sends its calls to the owners and to the storefront search set to that set's processes in turn. Its
 *   relayed module API calls would otherwise reuse the first idle kept-alive connection, which the kernel placed in one
 *   process once.
 *
 * Any other origin passes unchanged.
 */
import { Agent, setGlobalDispatcher } from '@effect/platform-node/Undici';
import type { Dispatcher } from '@effect/platform-node/Undici';

import { processPort } from './http-processes.mts';

/** The loopback port of an `http://127.0.0.1:<port>` origin, none for any other origin. */
export const loopbackPortOf = (origin: Dispatcher.DispatchOptions['origin']): number | undefined => {
  if (origin === undefined) {
    return undefined;
  }
  const url = new URL(origin);
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '' ? Number(url.port) : undefined;
};

/** The port a call to a shared loopback port goes to instead; the same port when it is not a unit's. */
export type UnitCallRoute = (sharedPort: number) => number;

/** One process of a set after another, on each one's own port. */
const inTurn = (processes: number) => {
  let turn = 0;
  return (sharedPort: number) => {
    const replica = turn;
    turn = (turn + 1) % processes;
    return processPort(sharedPort, replica);
  };
};

export interface UnitCallLayout {
  readonly ownerPorts: ReadonlySet<number>;
  readonly ownerProcesses: number;
  /** The ports of the units this process serves; a call to one of them stays in this process. */
  readonly ownPorts: ReadonlySet<number>;
  /** This process's replica when it is an owner or storefront search process; none in a Shell process. */
  readonly ownProcess: number | null;
  /** A test lane's disjoint port block; production leaves it unset. */
  readonly portOffset?: number;
  /** The ports of the storefront search set (http-processes.mts `SEARCH_UNIT_IDS`), served by its own processes. */
  readonly searchPorts: ReadonlySet<number>;
  readonly searchProcesses: number;
  readonly shellPort: number;
  readonly shellProcesses: number;
}

/** The route of every unit call of one process (see above). */
export const unitCallRoute = (layout: UnitCallLayout): UnitCallRoute => {
  const owners = inTurn(layout.ownerProcesses);
  const search = inTurn(layout.searchProcesses);
  const shells = inTurn(layout.shellProcesses);
  const offset = layout.portOffset ?? 0;
  const inLane = (port: number) => port + offset;
  return (sharedPort) => {
    if (sharedPort === layout.shellPort) {
      return inLane(shells(sharedPort));
    }
    if (layout.ownProcess !== null && layout.ownPorts.has(sharedPort)) {
      return inLane(processPort(sharedPort, layout.ownProcess));
    }
    if (layout.searchPorts.has(sharedPort)) {
      return inLane(search(sharedPort));
    }
    return layout.ownerPorts.has(sharedPort) ? inLane(owners(sharedPort)) : sharedPort;
  };
};

/** The dispatch of this process: a call to a unit's shared loopback port takes `route`; every other call passes. */
export const routingUnitCalls =
  (route: UnitCallRoute) =>
  (dispatch: Dispatcher.Dispatch): Dispatcher.Dispatch =>
  (options, handler) => {
    const port = loopbackPortOf(options.origin);
    const routed = port === undefined ? port : route(port);
    return routed === undefined || routed === port
      ? dispatch(options, handler)
      : dispatch({ ...options, origin: `http://127.0.0.1:${String(routed)}` }, handler);
  };

/** Installs the routing as this process's global dispatcher, before any unit loads. */
export const installUnitCallRouting = (layout: UnitCallLayout): void => {
  setGlobalDispatcher(new Agent().compose(routingUnitCalls(unitCallRoute(layout))));
};
