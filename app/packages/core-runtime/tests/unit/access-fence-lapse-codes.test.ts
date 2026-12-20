import { expect, it } from 'effect-rstest';
import { ACCESS_FAILURES_BEFORE_ENGINE_WRITE } from '../../src/access/lifecycle/fence.ts';

it('permits immediate take-over only before an engine write', () => {
  expect(new Set(ACCESS_FAILURES_BEFORE_ENGINE_WRITE)).toEqual(
    new Set(['fence_refused', 'intent_moved', 'intent_unavailable']),
  );
});
