import { Option } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  httpProcessesFor,
  balanceOwnerProcesses,
  ownerProcessPort,
  parseCgroupCpuMax,
  sharedPoolCap,
} from '../zerops/http-processes.mts';
import {
  loopbackPortOf,
  ownCallsStayIn,
  ownerCallsInTurn,
  routingOwnerCalls,
} from '../zerops/owner-process-routing.mts';

it('reads a cgroup v2 CPU quota as whole cores and treats `max` and malformed values as no quota', () => {
  expect(parseCgroupCpuMax('400000 100000\n')).toEqual(Option.some(4));
  expect(parseCgroupCpuMax('150000 100000')).toEqual(Option.some(2));
  expect(parseCgroupCpuMax('max 100000\n')).toEqual(Option.none());
  expect(parseCgroupCpuMax('')).toEqual(Option.none());
});

it('gives the owners every core but one, at least one and no more than memory allows, and the Shell one', () => {
  expect([1, 2, 3, 4, 8, 64].map((cores) => httpProcessesFor(cores).owners)).toEqual([1, 1, 2, 2, 2, 2]);
  expect([1, 4, 64].map((cores) => httpProcessesFor(cores).shell)).toEqual([1, 1, 1]);
});

it('divides the container pool cap between the processes of a set, keeping at least one connection', () => {
  expect(sharedPoolCap(20, 2)).toBe(10);
  expect(sharedPoolCap(20, 3)).toBe(6);
  expect(sharedPoolCap(1, 2)).toBe(1);
});

it('serves each owner process on its own ports, above the shared ones and below the ephemeral range', () => {
  expect([0, 1, 2].map((replica) => ownerProcessPort(4102, replica))).toEqual([14_102, 24_102, 34_102]);
});

it('sends each public request to the owner process with the fewest in flight, ties in turn', () => {
  const owners = balanceOwnerProcesses(2);
  expect([owners.pick(), owners.pick(), owners.pick()]).toEqual([0, 1, 0]);
  owners.release(0);
  owners.release(0);
  // In flight: none on 0, one on 1; then one each, the tie taken in turn; then 0 has fewer.
  expect([owners.pick(), owners.pick(), owners.pick()]).toEqual([0, 1, 0]);
});

it('keeps an owner process calls to its units in itself and spreads the Shell calls in turn; other calls pass', () => {
  const sent: (string | URL | undefined)[] = [];
  const dispatch = routingOwnerCalls(
    new Set([4102]),
    ownCallsStayIn(1),
  )((options) => {
    sent.push(options.origin);
    return true;
  });
  const handler = {};
  dispatch({ method: 'GET', origin: 'http://127.0.0.1:4102', path: '/' }, handler);
  dispatch({ method: 'GET', origin: new URL('http://127.0.0.1:3020'), path: '/' }, handler);
  dispatch({ method: 'GET', origin: 'https://example.test', path: '/' }, handler);
  expect(sent.map(String)).toEqual(['http://127.0.0.1:24102', 'http://127.0.0.1:3020/', 'https://example.test']);
  const turns = ownerCallsInTurn(2);
  expect([turns(4102), turns(4102), turns(4200)]).toEqual([14_102, 24_102, 14_200]);
  expect(loopbackPortOf('http://localhost:4102')).toBeUndefined();
});
