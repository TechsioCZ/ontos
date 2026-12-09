import { Cause, Effect, Exit, Fiber, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CommunicationResourceRefSchema } from '../../src/domain/catalog/vocabulary.ts';
import { containDefect } from '../../src/domain/handoff/defect-containment.ts';
import { ProtectedReleaseAnswer, releaseSnapshot } from '../../src/domain/handoff/protected-release.ts';
import type { ProtectedReleaseCase } from '../../src/domain/handoff/protected-release.ts';
import { diagnostics, leaksIn } from '../support/diagnostics.ts';

/**
 * [#1636] What an owner or adapter port throws never reaches a log or a span of the caller, also when the caller is being
 * shut down while the port runs, and also when the port's answer throws only once it is read.
 */

const ADDRESS = 'puvodni@example.test';
const PROTECTED = ['puvodni@'];

const contained = <Value, Failure>(port: Effect.Effect<Value, Failure>) =>
  port.pipe(
    containDefect('PROTECTED_RELEASE_DEFECT', () => 'replaced' as const),
    Effect.withSpan('Communications.contained'),
  );

/** A port that waits for ever and whose clean-up dies with the address, as a careless adapter could. */
const dyingWhenInterrupted = Effect.never.pipe(Effect.ensuring(Effect.die(new Error(`release of ${ADDRESS} lost`))));

const interrupting = <Value, Failure>(port: Effect.Effect<Value, Failure>) =>
  Effect.gen(function* shutdown() {
    const fiber = yield* Effect.forkChild(contained(port));
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  });

describe('a defect of a port is contained where the port is called (#1636)', () => {
  it.live('a shutdown stays a shutdown and carries nothing of the port', () =>
    Effect.gen(function* interrupted() {
      const seen = diagnostics();
      const exits = yield* seen.capture(Effect.all([interrupting(dyingWhenInterrupted), interrupting(Effect.never)]));
      for (const exit of exits) {
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      }
      expect(seen.spans).toHaveLength(2);
      expect(leaksIn(PROTECTED, [...seen.spans, ...seen.logs, ...seen.output])).toEqual([]);
      // the defect of the clean-up is said, by its closed code only
      expect(seen.logs.join('\n')).toContain('PROTECTED_RELEASE_DEFECT');
    }),
  );

  it.live('a port that interrupts only itself is replaced, and a typed failure passes', () =>
    Effect.gen(function* own() {
      expect(yield* Effect.flip(contained(Effect.interrupt))).toBe('replaced');
      expect(yield* Effect.flip(contained(Effect.die(new Error(ADDRESS))))).toBe('replaced');
      expect(yield* Effect.flip(contained(Effect.fail('typed' as const)))).toBe('typed');
    }),
  );

  it.live('an answer that throws when it is read is a defect of the port, before anything else reads it', () =>
    Effect.gen(function* hostile() {
      const seen = diagnostics();
      const contactRef = yield* Schema.decodeUnknownEffect(CommunicationResourceRefSchema)({
        moduleId: 'fixture.contacts',
        resourceId: 'contact-1',
        resourceType: 'fixture.contacts.contact',
      });
      const endpoint = { address: Redacted.make(ADDRESS), channel: 'email', contactRef };
      const answer = ProtectedReleaseAnswer.Released({
        binding: { attemptId: 'attempt', intentId: 'intent', templateContentDigest: 'digest' },
        endpoint,
        ownerSlots: new Map(),
        ownerValues: {},
        recipientRef: endpoint.contactRef,
      });
      const read = (): never => {
        throw new Error(`reading the release of ${ADDRESS}`);
      };
      const throwing = ['binding', 'endpoint', 'ownerSlots', 'ownerValues', 'recipientRef'].map((field) => {
        const copy: ProtectedReleaseCase = { ...answer };
        Object.defineProperty(copy, field, { enumerable: true, get: read });
        return copy;
      });
      const reading = throwing.map((one) =>
        Effect.flip(contained(Effect.succeed(one).pipe(Effect.map(releaseSnapshot)))),
      );
      const failures = yield* seen.capture(Effect.all(reading));
      expect(failures).toEqual(throwing.map(() => 'replaced'));
      expect(leaksIn(PROTECTED, [...seen.spans, ...seen.logs])).toEqual([]);
      // a readable answer comes back with the same content
      expect(releaseSnapshot(answer)).toEqual(answer);
    }),
  );
});
