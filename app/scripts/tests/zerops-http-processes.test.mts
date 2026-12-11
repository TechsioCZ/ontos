import { Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { httpProcessesFor, parseCgroupCpuMax, sharedPoolCap } from '../zerops/http-processes.mts';

it('reads a cgroup v2 CPU quota as whole cores and treats `max` and malformed values as no quota', () => {
  expect(parseCgroupCpuMax('400000 100000\n')).toEqual(Option.some(4));
  expect(parseCgroupCpuMax('150000 100000')).toEqual(Option.some(2));
  expect(parseCgroupCpuMax('max 100000\n')).toEqual(Option.none());
  expect(parseCgroupCpuMax('')).toEqual(Option.none());
});

it('runs one process per role per two cores, at least one and no more than memory allows', () => {
  expect([1, 2, 3, 4, 8, 64].map((cores) => httpProcessesFor(cores))).toEqual([1, 1, 1, 2, 2, 2]);
});

it('divides the container pool cap between the processes of a set, keeping at least one connection', () => {
  expect(sharedPoolCap(20, 2)).toBe(10);
  expect(sharedPoolCap(20, 3)).toBe(6);
  expect(sharedPoolCap(1, 2)).toBe(1);
});
