import { Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';
import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { makeTestDatabase } from '../../packages/core-runtime/tests/support/database.ts';
import { PublisherConnection } from '../application-composition-publication-backend.mts';
import { proveMigratorArtifact } from '../prove-zerops-migrator-artifact.mts';

for (const outcome of ['fresh', 'initialized', 'lost lock'] as const) {
  it.effect(`fences the artifact bootstrap: ${outcome}`, () =>
    Effect.gen(function* artifactProof() {
      const events: string[] = [];
      const executor = yield* makeTestDatabase((statement) =>
        Effect.sync(() => {
          if (statement.includes('pg_catalog.pg_locks')) {
            events.push('ownership');
            return [{ held: outcome !== 'lost lock' }];
          }
          if (statement.includes('current_database()')) {
            events.push('target');
            return [{ fresh: outcome === 'fresh' }];
          }
          if (statement.includes('pg_advisory_unlock(1879048193,')) {
            events.push('revoke');
          }
          if (statement.includes('pg_advisory_unlock(hashtextextended')) {
            events.push('unlock');
          }
          return [{ ok: true }];
        }),
      );
      const result = yield* proveMigratorArtifact((attempt) =>
        Effect.sync(() => {
          expect(attempt).toMatch(/^[a-f0-9]{32}$/u);
          events.push('child');
        }),
      ).pipe(
        Effect.provideService(PublisherConnection, (client) => client.reserve),
        Effect.provideService(CoreDatabase, { executor }),
        Effect.exit,
      );
      expect(Exit.isSuccess(result)).toBe(outcome === 'fresh');
      if (outcome === 'fresh') {
        expect(events).toEqual(['ownership', 'target', 'ownership', 'child', 'revoke', 'unlock']);
      } else {
        expect(events).not.toContain('child');
        expect(events.includes('target')).toBe(outcome === 'initialized');
      }
    }),
  );
}
