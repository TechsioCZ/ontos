import { expect, it } from 'effect-rstest';

import { worktreeConfig } from '../worktree-unit.mts';

const consumer = { dependencies: ['owner'], directory: 'packages/consumer', name: 'consumer' };
const owner = { dependencies: ['consumer', 'leaf'], directory: 'verticals/owner', name: 'owner' };
const leaf = { dependencies: [], directory: 'packages/leaf', name: 'leaf' };
const leafSource = 'leaf#worktree-source';

it('hashes a cyclic closure once without scheduling dependencies to run', () => {
  const config = worktreeConfig([consumer, owner, leaf]);
  expect(config.tasks).toMatchObject({
    'consumer#test:unit': { cache: true, dependsOn: [leafSource, 'owner#worktree-source'] },
    'leaf#test:unit': { cache: true, dependsOn: [] },
    'owner#test:unit': { cache: true, dependsOn: ['consumer#worktree-source', leafSource] },
    'test:unit': { cache: false },
    'worktree-source': {},
  });
});

it('invalidates producers and their consumers when a separately published contract changes', () => {
  const contract = { contractProducer: 'owner', dependencies: [], directory: 'packages/contract', name: 'contract' };
  const config = worktreeConfig([consumer, owner, leaf, contract]);
  expect(config.tasks).toMatchObject({
    'consumer#test:unit': { dependsOn: ['contract#worktree-source', leafSource, 'owner#worktree-source'] },
    'owner#test:unit': { dependsOn: ['consumer#worktree-source', 'contract#worktree-source', leafSource] },
  });
});

it('runs without result reuse if a dependency is missing, ambiguous or unknown', () => {
  for (const packages of [
    [consumer, owner],
    [consumer, owner, leaf, leaf],
    [consumer, owner, { ...leaf, uncertain: true }],
  ]) {
    expect(worktreeConfig(packages).tasks).toMatchObject({
      'consumer#test:unit': { cache: false, dependsOn: [] },
    });
  }
});

it('keeps task results local by default and requires signed artifacts for remote reuse', () => {
  expect(worktreeConfig([leaf]).remoteCache.enabled).toBe(false);
  expect(worktreeConfig([leaf], true).remoteCache).toEqual({ enabled: true, signature: true });
});
