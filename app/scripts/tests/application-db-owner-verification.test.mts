import { createRequire } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Config, Effect, Predicate, FileSystem, Schedule, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import {
  MAX_VERIFIER_CONCURRENCY,
  validateVerifierConcurrency,
  verifyOwnerGateway,
  verifyOwnerSchema,
  verifyOwnerSchemas,
} from '../verify-application-db-schema.mts';
import { loadApplicationMigrationInventory } from '../application-migration-inventory.mts';

it.effect(
  'retains every source-owned verifier including Projects, Payment, Promotion, Symmy and the Core application enrollment wrapper',
  () =>
    Effect.gen(function* sourceOwnedVerifiers() {
      const inventory = yield* loadApplicationMigrationInventory();
      const ownerVerifierPaths = inventory.filter((owner) => !owner.optional).flatMap((owner) => owner.verifierPaths);
      expect(inventory.find((owner) => owner.ownerId === 'core-runtime')?.verifierPaths).toEqual([
        'scripts/verify-core-db-schema.mts',
      ]);
      expect(ownerVerifierPaths.toSorted()).toEqual(
        [
          'scripts/verify-core-db-schema.mts',
          'apps/shell-super-app/scripts/verify-auth-db-schema.mts',
          'verticals/assortment/scripts/verify-db-schema.mts',
          'verticals/availability/scripts/verify-db-schema.mts',
          'verticals/party-registry/scripts/verify-db-schema.mts',
          'verticals/party-registry/scripts/verify-engagement-db-schema.mts',
          'verticals/payment/scripts/verify-db-schema.mts',
          'verticals/payment-term-catalog/scripts/verify-db-schema.mts',
          'verticals/price-group-catalog/scripts/verify-db-schema.mts',
          'verticals/commerce-cart/scripts/verify-db-schema.mts',
          'verticals/commerce-customer-context/scripts/verify-db-schema.mts',
          'verticals/commerce-market-catalog/scripts/verify-db-schema.mts',
          'verticals/commerce-order/scripts/verify-database.mts',
          'verticals/commerce-search/scripts/verify-db-schema.mts',
          'verticals/catalog/scripts/verify-db-schema.mts',
          'verticals/inventory/scripts/verify-db-schema.mts',
          'verticals/pricing/scripts/verify-db-schema.mts',
          'verticals/privacy/scripts/verify-db-schema.mts',
          'verticals/legal-agreements/scripts/verify-db-schema.mts',
          'verticals/finance-billing/scripts/verify-db-schema.mts',
          'verticals/property-leasing/scripts/verify-db-schema.mts',
          'verticals/property-portfolio/scripts/verify-db-schema.mts',
          'verticals/crm-activities/scripts/verify-db-schema.mts',
          'verticals/work-tasks/scripts/verify-db-schema.mts',
          'verticals/workforce/scripts/verify-db-schema.mts',
          'verticals/tagging/scripts/verify-db-schema.mts',
          'verticals/crm/scripts/verify-db-schema.mts',
          'verticals/sales-pipeline/scripts/verify-db-schema.mts',
          'verticals/merchandise/scripts/verify-db-schema.mts',
          'verticals/sales-insights/scripts/verify-db-schema.mts',
          'verticals/facility-operations/scripts/verify-db-schema.mts',
          'verticals/storefront-registry/scripts/verify-db-schema.mts',
          'verticals/tax/scripts/verify-db-schema.mts',
          'verticals/projects/scripts/verify-db-schema.mts',
          'verticals/promotion/scripts/verify-db-schema.mts',
          'verticals/communications/scripts/verify-db-schema.mts',
          'verticals/content/scripts/verify-db-schema.mts',
          'verticals/channel-publication/scripts/verify-db-schema.mts',
          'verticals/symmy-integration/scripts/verify-db-schema.mts',
        ].toSorted(),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

const ownerFixture = (source: string) =>
  Effect.gen(function* createOwnerFixture() {
    const fs = yield* FileSystem.FileSystem;
    const temporaryRoot = yield* Config.String('OWNED_TEMP_DIR').pipe(Config.withDefault(tmpdir()));
    const directory = yield* fs.makeTempDirectoryScoped({ directory: temporaryRoot });
    const file = path.join(directory, 'verify-owner.mjs');
    yield* fs.writeFileString(file, source);
    return { directory, file: pathToFileURL(file).href };
  });

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const effectUrl = pathToFileURL(createRequire(import.meta.url).resolve('effect')).href;

it.live('runs the same cached gateway twice with independent lifetimes and awaits both releases', () =>
  Effect.gen(function* verifyScopedGateway() {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* ownerFixture(`
      import { appendFileSync } from 'node:fs';
      import { Effect, Layer } from ${encodeJson(effectUrl)};
      const event = (name) => Effect.sync(() => appendFileSync(new URL('./events', import.meta.url), name));
      export const databaseVerification = Layer.effectDiscard(Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sleep(10).pipe(Effect.andThen(event('closed;'))));
        yield* Effect.sleep(10);
        yield* event('verified;');
      }));
    `);
    const execute = verifyOwnerGateway(new URL(fixture.file));
    yield* execute;
    yield* execute;
    expect(yield* fs.readFileString(path.join(fixture.directory, 'events'))).toBe('verified;closed;verified;closed;');
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live('neither a missing gateway nor a delayed layer failure counts as schema verification', () =>
  Effect.gen(function* failClosedGateway() {
    const fs = yield* FileSystem.FileSystem;
    const missing = yield* ownerFixture('export const databaseVerification = {};');
    const failed = yield* ownerFixture(`
      import { writeFileSync } from 'node:fs';
      import { Effect, Layer } from ${encodeJson(effectUrl)};
      export const databaseVerification = Layer.effectDiscard(Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => writeFileSync(new URL('./closed', import.meta.url), 'closed')));
        yield* Effect.sleep(10);
        return yield* Effect.fail('private driver details');
      }));
    `);
    const invalid = yield* Effect.flip(verifyOwnerGateway(new URL(missing.file)));
    expect(invalid.reason).toContain('Missing database verification layer');
    const problem = yield* Effect.flip(verifyOwnerGateway(new URL(failed.file)));
    expect(problem.reason).toContain('verify-owner.mjs failed');
    expect(problem.reason).not.toContain('private driver details');
    expect(yield* fs.exists(path.join(failed.directory, 'closed'))).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('waits for asynchronous owner verification before reporting readiness', () =>
  Effect.gen(function* waitForOwner() {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* ownerFixture(`
      import { writeFileSync } from 'node:fs';
      setTimeout(() => writeFileSync(new URL('./finished', import.meta.url), 'verified'), 30);
    `);

    yield* verifyOwnerSchema(fixture.file);

    expect(yield* fs.exists(path.join(fixture.directory, 'finished'))).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('rejects a delayed owner exit-code failure instead of treating import completion as success', () =>
  Effect.gen(function* delayedOwnerFailure() {
    const fixture = yield* ownerFixture('setTimeout(() => { process.exitCode = 7; }, 30);');

    const failure = yield* Effect.flip(verifyOwnerSchema(fixture.file));

    expect(Predicate.isTagged(failure, 'ApplicationDatabaseVerificationError')).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('keeps each owner exit status isolated from subsequent successful verifiers', () =>
  Effect.gen(function* isolatedOwnerFailures() {
    const failing = yield* ownerFixture('process.exitCode = 1;');
    const successful = yield* ownerFixture('process.exitCode = 0;');

    const failure = yield* Effect.flip(verifyOwnerSchema(failing.file));
    yield* verifyOwnerSchema(successful.file);

    expect(Predicate.isTagged(failure, 'ApplicationDatabaseVerificationError')).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const verifierUrl = new URL('../verify-application-db-schema.mts', import.meta.url);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  it.live(`CLI ${signal} waits for the active owner verifier to exit`, () =>
    Effect.gen(function* cancelActiveOwner() {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fixture = yield* ownerFixture(`
        import { writeFileSync } from 'node:fs';
        process.once('SIGTERM', () => {
          setTimeout(() => {
            writeFileSync(new URL('./stopped', import.meta.url), 'finalized');
            process.exit(0);
          }, 50);
        });
        writeFileSync(new URL('./ready', import.meta.url), String(process.pid));
        setTimeout(() => process.exit(99), 10000);
      `);
      const readyPath = path.join(fixture.directory, 'ready');
      // Exercise the production footer verbatim, substituting only the database-free main.
      // Keeping Exit imported also lets the previous runPromiseExit footer run as a negative control.
      const source = yield* fs.readFileString(fileURLToPath(verifierUrl));
      const footerOffset = source.lastIndexOf('if (import.meta.main) {');
      const runnerSource = `
        import { NodeRuntime, NodeServices } from '@effect/platform-node';
        import { Effect, Exit, Layer } from 'effect';
        import { Reactivity } from 'effect/reactivity';
        import { verifyOwnerSchema } from ${encodeJson(verifierUrl.href)};
        const main = verifyOwnerSchema(${encodeJson(fixture.file)}).pipe(Effect.provide(NodeServices.layer));
        ${source.slice(footerOffset)}
      `;
      // Reap an orphan even when testing a broken footer that never interrupts its scope.
      yield* Effect.addFinalizer(() =>
        spawner
          .exitCode(
            ChildProcess.make(process.execPath, [
              '-e',
              `
              const { existsSync, readFileSync } = require('node:fs');
              if (existsSync(${encodeJson(readyPath)})) {
                const pid = Number(readFileSync(${encodeJson(readyPath)}, 'utf8'));
                try { process.kill(pid, 'SIGKILL'); }
                catch (error) { if (error.code !== 'ESRCH') throw error; }
              }
            `,
            ]),
          )
          .pipe(Effect.orDie),
      );
      const runner = yield* spawner.spawn(
        ChildProcess.make(process.execPath, ['--input-type=module', '-e', runnerSource], {
          stderr: 'inherit',
          stdout: 'inherit',
        }),
      );
      yield* fs
        .exists(readyPath)
        .pipe(
          Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: (ready) => ready }),
          Effect.timeout('5 seconds'),
        );
      const ownerPid = Number(yield* fs.readFileString(readyPath));

      yield* runner.kill({ killSignal: signal }).pipe(Effect.timeout('5 seconds'));

      expect(yield* runner.exitCode).not.toBe(0);
      expect(yield* fs.exists(path.join(fixture.directory, 'stopped'))).toBe(true);
      const ownerGone = yield* spawner.exitCode(
        ChildProcess.make(process.execPath, [
          '-e',
          `
            try { process.kill(${ownerPid}, 0); process.exitCode = 1; }
            catch (error) { if (error.code !== 'ESRCH') throw error; }
          `,
        ]),
      );
      expect(ownerGone).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

it.effect('rejects unbounded concurrency without replacing canonical source inventory order with a ranking', () =>
  Effect.gen(function* validateConcurrency() {
    expect(yield* validateVerifierConcurrency(4)).toBe(4);
    expect(yield* validateVerifierConcurrency(2)).toBe(2);
    expect(yield* validateVerifierConcurrency(MAX_VERIFIER_CONCURRENCY)).toBe(8);
    for (const value of [0, 9, -1, 1.5]) {
      const failure = yield* validateVerifierConcurrency(value).pipe(Effect.flip);
      expect(Predicate.isTagged(failure, 'ApplicationDatabaseVerificationError')).toBe(true);
    }
  }),
);

it.effect('runs four asynchronous owner children at once and joins all of them', () =>
  Effect.gen(function* boundedChildren() {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* ownerFixture('');
    const paths: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const file = path.join(fixture.directory, `owner-${index}.mjs`);
      yield* fs.writeFileString(
        file,
        `
        import { writeFileSync, readdirSync } from 'node:fs';
        const directory = new URL('./', import.meta.url);
        writeFileSync(new URL('./ready-${index}', directory), 'ready');
        const timer = setInterval(() => {
          if (readdirSync(directory).filter(name => name.startsWith('ready-')).length >= 4) {
            clearInterval(timer);
            writeFileSync(new URL('./finished-${index}', directory), 'finished');
          }
        }, 5);
        setTimeout(() => process.exit(99), 5000).unref();
      `,
      );
      paths.push(pathToFileURL(file).href);
    }
    yield* verifyOwnerSchemas(paths);
    for (let index = 0; index < 6; index += 1) {
      expect(yield* fs.exists(path.join(fixture.directory, `finished-${index}`))).toBe(true);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('a failed parallel owner lets its sibling run to its end and names only the owner that failed', () =>
  Effect.gen(function* everyOwnerReported() {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* ownerFixture('');
    const failure = path.join(fixture.directory, 'fail.mjs');
    const sibling = path.join(fixture.directory, 'sibling.mjs');
    yield* fs.writeFileString(
      failure,
      `
      import { existsSync } from 'node:fs';
      setInterval(() => { if (existsSync(new URL('./ready', import.meta.url))) process.exit(7); }, 5);
      setTimeout(() => process.exit(99), 5000).unref();
    `,
    );
    yield* fs.writeFileString(
      sibling,
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(new URL('./ready', import.meta.url), 'ready');
      setTimeout(() => {
        writeFileSync(new URL('./finished', import.meta.url), 'finished');
        process.exit(0);
      }, 200);
    `,
    );
    const result = yield* verifyOwnerSchemas([pathToFileURL(failure).href, pathToFileURL(sibling).href], 2).pipe(
      Effect.flip,
    );
    expect(Predicate.isTagged(result, 'ApplicationDatabaseVerificationError')).toBe(true);
    expect(yield* fs.exists(path.join(fixture.directory, 'finished'))).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
