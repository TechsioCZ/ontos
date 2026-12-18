import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { asc, eq } from 'drizzle-orm';
import { Deferred, Duration, Effect, Fiber, Logger, References, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { inspect } from 'node:util';

import { contentChanges } from '../../src/database/schema.ts';
import { ContentDomainErrorSchema, ContentUnavailable } from '../../shared/content-errors.ts';
import { contentChangeFeed } from '../../src/services/content-change-feed.service.ts';
import type { ContentTestDatabase } from '../support/persistence.fixture.ts';
import { makeContentDatabase, nativeServices, nextId, seedTenant } from '../support/persistence.fixture.ts';

const hostChange = (host: string) => ({ host, kind: 'EXTERNAL_DOMAIN_CHANGED' }) as const;

const record = (database: ContentTestDatabase, tenantId: string, host: string) =>
  database.inTenant(tenantId, (transaction) => contentChangeFeed(transaction).record(hostChange(host)));

const feedOf = (database: ContentTestDatabase, tenantId: string) =>
  database.inTenant(tenantId, (transaction) =>
    transaction
      .select({ host: contentChanges.host, position: contentChanges.position })
      .from(contentChanges)
      .where(eq(contentChanges.tenantId, tenantId))
      .orderBy(asc(contentChanges.position)),
  );

describe('Content change positions on native PostgreSQL', () => {
  it.live('numbers each Tenant from one, independently of every other Tenant', () =>
    Effect.gen(function* numbering() {
      const database = yield* makeContentDatabase();
      const first = yield* nextId;
      const second = yield* nextId;
      expect(yield* record(database, first, 'a.example')).toBe(1);
      expect(yield* record(database, first, 'b.example')).toBe(2);
      expect(yield* record(database, second, 'c.example')).toBe(1);
      expect(yield* feedOf(database, first)).toEqual([
        { host: 'a.example', position: 1 },
        { host: 'b.example', position: 2 },
      ]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('hands the position of a rolled-back writer to the next writer', () =>
    Effect.gen(function* rollback() {
      const database = yield* makeContentDatabase();
      const tenant = yield* nextId;
      yield* record(database, tenant, 'a.example');
      yield* Effect.flip(
        database.inTenant(tenant, (transaction) =>
          contentChangeFeed(transaction)
            .record(hostChange('lost.example'))
            .pipe(Effect.flatMap(() => Effect.fail('rolled-back' as const))),
        ),
      );
      expect(yield* record(database, tenant, 'b.example')).toBe(2);
      expect((yield* feedOf(database, tenant)).map(({ host }) => host)).toEqual(['a.example', 'b.example']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('makes a second writer wait until the first commits, so position order is commit order', () =>
    Effect.gen(function* ordering() {
      const database = yield* makeContentDatabase();
      const tenant = yield* nextId;
      const firstHolds = yield* Deferred.make<boolean>();
      const release = yield* Deferred.make<boolean>();
      const secondRecorded = yield* Deferred.make<boolean>();
      const first = yield* database
        .inTenant(tenant, (transaction) =>
          Effect.gen(function* held() {
            const position = yield* contentChangeFeed(transaction).record(hostChange('first.example'));
            yield* Deferred.succeed(firstHolds, true);
            yield* Deferred.await(release);
            return position;
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(firstHolds);
      const second = yield* record(database, tenant, 'second.example').pipe(
        Effect.tap(() => Deferred.succeed(secondRecorded, true)),
        Effect.forkScoped,
      );
      yield* Effect.sleep(Duration.millis(250));
      expect(yield* Deferred.isDone(secondRecorded)).toBe(false);
      yield* Deferred.succeed(release, true);
      expect([yield* Fiber.join(first), yield* Fiber.join(second)]).toEqual([1, 2]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('neither skips a position nor deadlocks when concurrent writers each record several changes', () =>
    Effect.gen(function* contention() {
      const database = yield* makeContentDatabase();
      const tenant = yield* nextId;
      const writers = [0, 1, 2, 3, 4, 5, 6, 7];
      const positions = yield* Effect.forEach(
        writers,
        (writer) =>
          database.inTenant(tenant, (transaction) =>
            Effect.all(
              [
                contentChangeFeed(transaction).record(hostChange(`w${writer}-a.example`)),
                contentChangeFeed(transaction).record(hostChange(`w${writer}-b.example`)),
              ],
              { concurrency: 1 },
            ),
          ),
        { concurrency: writers.length },
      );
      // each writer's two changes are adjacent, and together they cover 1..16 exactly once
      expect(positions.every(([one, two]) => two === (one ?? 0) + 1)).toBe(true);
      expect(positions.flat().toSorted((left, right) => left - right)).toEqual(
        Array.from({ length: 16 }, (_value, index) => index + 1),
      );
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('stores the ids and keys each change kind names', () =>
    Effect.gen(function* fields() {
      const database = yield* makeContentDatabase();
      const own = yield* seedTenant(database);
      yield* database.inTenant(own.tenantId, (transaction) =>
        contentChangeFeed(transaction).record({
          kind: 'SELECTION_CHANGED',
          language: 'cs',
          previousVariantId: own.variantId,
          storefrontApplicationId: '55555555-5555-4555-8555-555555555555',
          subjectKey: 'commerce.catalog.product|p-1',
          target: {
            channel: 'B2C',
            kind: 'STOREFRONT',
            storefrontAppId: StorefrontApplicationIdSchema.make('main-shop'),
          },
          useKey: 'product-marketing',
        }),
      );
      const rows = yield* database.inTenant(own.tenantId, (transaction) =>
        transaction.select().from(contentChanges).orderBy(asc(contentChanges.position)),
      );
      expect(rows.map(({ kind }) => kind)).toEqual([
        'PUBLICATION_CHANGED',
        'SELECTION_CHANGED',
        'EXTERNAL_DOMAIN_CHANGED',
        'SELECTION_CHANGED',
      ]);
      expect(rows[0]).toMatchObject({
        contentId: own.contentId,
        revisionId: own.revisionId,
        subjectKey: null,
        variantId: own.variantId,
      });
      // a selection of a use without a subject names the empty key
      expect(rows[1]).toMatchObject({ subjectKey: '', targetKind: 'TENANT', useKey: 'about-us' });
      expect(rows[3]).toMatchObject({
        channel: 'B2C',
        contentId: null,
        language: 'cs',
        previousVariantId: own.variantId,
        storefrontAppId: 'main-shop',
        subjectKey: 'commerce.catalog.product|p-1',
        targetKind: 'STOREFRONT',
        useKey: 'product-marketing',
        variantId: null,
      });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('fails with an error that carries no database detail and no parameter, and logs where it failed', () =>
    Effect.gen(function* sanitized() {
      const database = yield* makeContentDatabase();
      const tenant = yield* nextId;
      const logged: unknown[] = [];
      const failure = yield* Effect.flip(record(database, tenant, 'SENTINEL-not-a-canonical-host')).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ fiber, message }) => {
              logged.push({ annotations: fiber.getRef(References.CurrentLogAnnotations), message });
            }),
          ]),
        ),
      );
      expect(Schema.is(ContentUnavailable)(failure)).toBe(true);
      // the whole retryable problem body
      const encode = Schema.encodeUnknownEffect(ContentDomainErrorSchema);
      expect(yield* encode(failure)).toStrictEqual(
        yield* encode(new ContentUnavailable({ code: 'content_persistence_unavailable' })),
      );
      expect(logged).toMatchObject([{ annotations: { constraint: 'content_change_host_ck', sqlState: '23514' } }]);
      const options = { depth: 10, showHidden: true };
      expect(inspect([failure, logged], options)).not.toContain('SENTINEL');
      expect(inspect(failure, options)).not.toMatch(/content_change_host_ck|23514/u);
      expect(yield* feedOf(database, tenant)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
