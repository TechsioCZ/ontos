/**
 * Where a unit process sends its loopback calls to the owner units (http-processes.mts, "Load across the owner
 * processes"). Every owner call of a unit process goes through Node's process-global undici dispatcher (`fetch`, the
 * Shell's module API relay); this file installs it.
 *
 * - An owner process calls the owner units it serves itself on its own ports, so the request the host gave it stays in
 *   it.
 * - The Shell sends each owner call to the next owner process in turn, on that process's own port. Its relayed module
 *   API calls (a storefront search reaches Commerce Search through it) would otherwise reuse the first idle kept-alive
 *   connection, which the kernel placed in one owner process once.
 *
 * Any other origin passes unchanged.
 */
import { Agent, setGlobalDispatcher } from '@effect/platform-node/Undici';
import type { Dispatcher } from '@effect/platform-node/Undici';

import { ownerProcessPort } from './http-processes.mts';

/** The loopback port of an `http://127.0.0.1:<port>` origin, none for any other origin. */
export const loopbackPortOf = (origin: Dispatcher.DispatchOptions['origin']): number | undefined => {
  if (origin === undefined) {
    return undefined;
  }
  const url = new URL(origin);
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '' ? Number(url.port) : undefined;
};

/** The port each call to an owner unit's shared port goes to instead. */
export type OwnerCallRoute = (sharedPort: number) => number;

/** An owner process keeps the calls to its own units in itself. */
export const ownCallsStayIn =
  (replica: number): OwnerCallRoute =>
  (sharedPort) =>
    ownerProcessPort(sharedPort, replica);

/** The Shell spreads its owner calls over the owner processes, one call each in turn. */
export const ownerCallsInTurn = (processes: number): OwnerCallRoute => {
  let turn = 0;
  return (sharedPort) => {
    const replica = turn;
    turn = (turn + 1) % processes;
    return ownerProcessPort(sharedPort, replica);
  };
};

/** The dispatch of this process: calls to `ownerPorts` take `route`, every other call passes unchanged. */
export const routingOwnerCalls =
  (ownerPorts: ReadonlySet<number>, route: OwnerCallRoute) =>
  (dispatch: Dispatcher.Dispatch): Dispatcher.Dispatch =>
  (options, handler) => {
    const port = loopbackPortOf(options.origin);
    return port === undefined || !ownerPorts.has(port)
      ? dispatch(options, handler)
      : dispatch({ ...options, origin: `http://127.0.0.1:${String(route(port))}` }, handler);
  };

/** Installs the routing as this process's global dispatcher, before any unit loads. */
export const installOwnerCallRouting = (ownerPorts: ReadonlySet<number>, route: OwnerCallRoute): void => {
  setGlobalDispatcher(new Agent().compose(routingOwnerCalls(ownerPorts, route)));
};
