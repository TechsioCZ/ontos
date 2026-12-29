import { SubjectKeySchema } from '@app/content-contracts/subject';
import { Deferred, Effect, Fiber, Option } from 'effect';
import { sql } from 'drizzle-orm';
import { expect, it } from 'effect-rstest';

import { contentPublicationService } from '../../src/services/content-publication.service.ts';
import { selectionDeterminationService } from '../../src/services/selection-determination.service.ts';
import type { DeterminationKey } from '../../src/services/selection-determination.service.ts';
import { auditsWithOutcome, makeContentActions } from '../support/actions.fixture.ts';
import { contentModel } from '../support/model.fixture.ts';
import type { ContentTestDatabase } from '../support/persistence.fixture.ts';
import {
  authoringServicesIn,
  makeContentDatabase,
  nativeServices,
  principalId,
} from '../support/persistence.fixture.ts';

/*
 * A writer holds its row to commit while it waits for the Tenant's change position, and a writer holding that position
 * references rows of others. Referencing a held row must therefore not wait, or the two writers wait for each other.
 */

type Transaction = Parameters<typeof contentPublicationService>[0];

const newModel = Effect.fnUntraced(function* newModel() {
  return contentModel(yield* makeContentActions(), yield* makeContentDatabase());
});

/**
 * Runs `meanwhile` while another transaction holds what `hold` did, and says whether `meanwhile` had to wait for it.
 */
const whileHeld = Effect.fnUntraced(function* whileHeld<Answer, Failure, Requirements, HoldFailure, HoldRequirements>(
  database: ContentTestDatabase,
  tenantId: string,
  hold: (transaction: Transaction) => Effect.Effect<unknown, HoldFailure, HoldRequirements>,
  meanwhile: Effect.Effect<Answer, Failure, Requirements>,
) {
  const holds = yield* Deferred.make<string>();
  const release = yield* Deferred.make<boolean>();
  const holding = yield* database
    .inTenant(tenantId, (transaction, raw) =>
      Effect.gen(function* held() {
        const [backend] = yield* raw.execute<{ readonly id: string }>(
          sql`select pg_backend_pid()::text as id`,
          'objects',
        );
        yield* hold(transaction);
        yield* Deferred.succeed(holds, backend?.id ?? '');
        yield* Deferred.await(release);
      }),
    )
    .pipe(Effect.forkScoped);
  const backend = yield* Deferred.await(holds);
  const contender = yield* meanwhile.pipe(Effect.forkScoped);
  const waited = yield* Effect.raceFirst(
    database.waitedFor(backend).pipe(Effect.as(true)),
    Fiber.join(contender).pipe(Effect.as(false)),
  );
  yield* Deferred.succeed(release, true);
  yield* Fiber.join(holding);
  return { answer: yield* Fiber.join(contender), waited };
});

it.layer(nativeServices, { excludeTestServices: true })(
  'writers that only reference a held row on native PostgreSQL',
  (suite) => {
    suite.effect('determines a selection while publication, drafting or renaming holds what it names', () =>
      Effect.gen(function* referencing() {
        const model = yield* newModel();
        const page = yield* model.publishedVariant();
        const { contentId, variantId } = page;
        const chosen = { choice: 'VARIANT', variantId } as const;
        yield* model.select(chosen);

        const holders = [
          {
            hold: (transaction: Transaction) =>
              contentPublicationService(transaction).pipe(
                Effect.flatMap((service) => service.lockVariant(contentId, variantId)),
              ),
            next: { choice: 'NONE' } as const,
          },
          {
            hold: (transaction: Transaction) =>
              authoringServicesIn(transaction).pipe(Effect.flatMap((service) => service.lockContent(contentId))),
            next: chosen,
          },
          {
            hold: (transaction: Transaction) =>
              authoringServicesIn(transaction).pipe(
                Effect.flatMap((service) => service.lockVariant(contentId, variantId)),
              ),
            next: { choice: 'NONE' } as const,
          },
        ];
        let version = 1;
        for (const { hold, next } of holders) {
          const decided = yield* whileHeld(
            model.database,
            model.tenantId,
            hold,
            model.select({ ...next, expectedVersion: version }),
          );
          version += 1;
          expect(decided).toMatchObject({ answer: { version }, waited: false });
        }
      }),
    );

    suite.effect('records for the loser of two first determinations what the winner stored', () =>
      Effect.gen(function* firstDeterminations() {
        const model = yield* newModel();
        const { contentId, variantId } = yield* model.variantOf();
        const key: DeterminationKey = {
          language: 'cs',
          subjectKey: SubjectKeySchema.make(''),
          target: { kind: 'TENANT' },
          useKey: 'about-us',
        };
        const winner = (transaction: Transaction) =>
          selectionDeterminationService(transaction).pipe(
            Effect.flatMap((service) =>
              service.recordDetermination({
                contentId,
                current: Option.none(),
                key,
                next: { choice: 'VARIANT', storefrontApplicationId: null, variantId },
                previous: { choice: 'UNSET', storefrontApplicationId: null, variantId: null },
                principalId,
              }),
            ),
          );

        const loser = yield* whileHeld(
          model.database,
          model.tenantId,
          winner,
          Effect.flip(model.select({ choice: 'NONE' })),
        );

        expect(loser).toMatchObject({ answer: { code: 'stale_version' }, waited: true });
        const { audits } = yield* model.actions.evidence;
        expect(auditsWithOutcome(audits, 'STALE').map(({ evidenceJson }) => evidenceJson)).toMatchObject([
          { previousVariantId: variantId, version: 1 },
        ]);
      }),
    );
  },
);
