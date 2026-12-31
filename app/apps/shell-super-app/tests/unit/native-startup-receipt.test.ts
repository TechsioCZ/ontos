import { Effect, FileSystem, Path, PlatformError, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { NativeStartupReceiptSchema, withNativeStartupReceipt } from '../support/native-startup-receipt.ts';

const privateText = 'password=fake-password token=fake-token https://fake-user:fake-secret@example.invalid/private';
const withheld = '[assignment] [assignment] [url]';
const memoryFilesystem = (files: Map<string, string>) =>
  FileSystem.makeNoop({
    makeDirectory: () => Effect.void,
    writeFileString: (path, contents) =>
      Effect.sync(() => {
        files.set(path, contents);
      }),
  });

const onlyReceipt = (files: Map<string, string>) =>
  Effect.gen(function* decodeOnlyReceipt() {
    expect(files.size).toBe(1);
    const entry = files.entries().next().value;
    expect(entry).toBeDefined();
    if (entry === undefined) {
      return yield* Effect.die('Missing closed startup receipt');
    }
    const [path, encoded] = entry;
    expect(path).toMatch(/\/\.cache\/native-owner-startup\/startup-diagnostic-[\da-f-]{36}\.json$/u);
    expect(encoded).not.toContain('fake-');
    expect(encoded).not.toContain('https://');
    expect(encoded.length).toBeLessThan(512);
    return yield* Schema.decodeEffect(Schema.fromJsonString(NativeStartupReceiptSchema))(encoded);
  });

it.layer(Path.layer)((suite) => {
  for (const launch of ['packaged', 'compiled'] as const) {
    const identity = { appId: 'shell-super-app', launch } as const;

    suite.effect(`${launch}: failed spawn persists a closed receipt and the original failure past scope teardown`, () =>
      Effect.gen(function* failedSpawn() {
        const files = new Map<string, string>();
        const failure = new PlatformError.PlatformError(
          new PlatformError.SystemError({
            _tag: 'NotFound',
            description: privateText,
            method: 'spawn',
            module: 'ChildProcess',
            pathOrDescriptor: privateText,
          }),
        );
        const result = yield* Effect.scoped(
          withNativeStartupReceipt(identity, (startup) => {
            startup.phase('spawn');
            return Effect.fail(failure);
          }).pipe(Effect.provideService(FileSystem.FileSystem, memoryFilesystem(files)), Effect.flip),
        );
        expect(result).toBe(failure);
        expect(yield* onlyReceipt(files)).toEqual({
          ...identity,
          classification: 'SPAWN_NOT_FOUND',
          exitStatus: 'UNKNOWN',
          phase: 'spawn',
        });
      }),
    );

    suite.effect(`${launch}: early exit keeps only the observed closed federation signature and exit status`, () =>
      Effect.gen(function* earlyExit() {
        const files = new Map<string, string>();
        const failure = new Error(privateText);
        const result = yield* withNativeStartupReceipt(identity, (startup) =>
          Effect.gen(function* observeEarlyExit() {
            startup.phase('ready_address');
            startup.line(privateText);
            startup.line(
              `[ Federation Runtime ]: Version 1.170.46 of shared singleton module @tanstack/react-router does not satisfy the requirement of ${privateText}`,
            );
            startup.exited(1);
            return yield* Effect.fail(failure);
          }),
        ).pipe(Effect.provideService(FileSystem.FileSystem, memoryFilesystem(files)), Effect.flip);
        expect(result).toBe(failure);
        expect(yield* onlyReceipt(files)).toEqual({
          ...identity,
          classification: 'FEDERATION_SHARED_VERSION',
          exitStatus: 1,
          phase: 'ready_address',
        });
      }),
    );

    suite.effect(`${launch}: readiness failure remains UNKNOWN for unrecognized credential-bearing output`, () =>
      Effect.gen(function* unknownReadiness() {
        const files = new Map<string, string>();
        const failure = new Error(privateText);
        const result = yield* withNativeStartupReceipt(identity, (startup) =>
          Effect.gen(function* observeUnknownReadiness() {
            startup.phase('contract');
            startup.line(`${privateText} TypeError: arbitrary message`);
            startup.line(`[ Federation Runtime ]: ${privateText}`);
            startup.exited(Number.NaN);
            return yield* Effect.fail(failure);
          }),
        ).pipe(Effect.provideService(FileSystem.FileSystem, memoryFilesystem(files)), Effect.flip);
        expect(result).toBe(failure);
        expect(yield* onlyReceipt(files)).toEqual({
          ...identity,
          classification: 'UNKNOWN',
          exitStatus: 'UNKNOWN',
          phase: 'contract',
        });
      }),
    );

    suite.effect(`${launch}: diagnostic write failure never replaces the original startup failure`, () =>
      Effect.gen(function* unavailableReceiptStorage() {
        const failure = new Error(privateText);
        const result = yield* withNativeStartupReceipt(identity, () => Effect.fail(failure)).pipe(
          Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({ makeDirectory: () => Effect.void })),

          Effect.flip,
        );
        expect(result).toBe(failure);
      }),
    );

    suite.effect(`${launch}: syntax and module errors retain no raw error detail`, () =>
      Effect.gen(function* recognizedNativeSignatures() {
        for (const [line, classification, reported] of [
          [
            `SyntaxError: Cannot use 'import.meta' outside a module ${privateText}`,
            'IMPORT_META_SYNTAX',
            { errorLine: `SyntaxError: Cannot use 'import.meta' outside a module ${withheld}` },
          ],
          [
            `Error [ERR_MODULE_NOT_FOUND]: Cannot find package ${privateText}`,
            'MODULE_NOT_FOUND',
            {
              errorCode: 'ERR_MODULE_NOT_FOUND',
              errorLine: `Error [ERR_MODULE_NOT_FOUND]: Cannot find package ${withheld}`,
            },
          ],
          [
            `Error: Cannot find module ${privateText}`,
            'MODULE_NOT_FOUND',
            { errorLine: `Error: Cannot find module ${withheld}` },
          ],
        ] as const) {
          const files = new Map<string, string>();
          const failure = new Error(privateText);
          const result = yield* withNativeStartupReceipt(identity, (startup) => {
            startup.phase('ready_address');
            startup.line(line);
            startup.exited(1);
            return Effect.fail(failure);
          }).pipe(Effect.provideService(FileSystem.FileSystem, memoryFilesystem(files)), Effect.flip);
          expect(result).toBe(failure);
          expect(yield* onlyReceipt(files)).toEqual({
            ...identity,
            ...reported,
            classification,
            exitStatus: 1,
            phase: 'ready_address',
          });
        }
      }),
    );

    suite.effect(`${launch}: an early exit names its first error without any configured value`, () =>
      Effect.gen(function* namedEarlyExit() {
        const files = new Map<string, string>();
        const observed = yield* withNativeStartupReceipt(identity, (startup) => {
          startup.configured({
            DATABASE_URL: 'postgresql://user:fake-database@db.invalid/x',
            SECRET: 'fake-configured',
          });
          startup.phase('contract');
          startup.line('Starting production server...');
          startup.line(
            '\u001B[31merror  \u001B[39m Error: listen EADDRINUSE: address already in use :::39417 fake-configured fake-database',
          );
          startup.line('Error: a later error');
          startup.exited(1);
          return Effect.fail(startup.reported());
        }).pipe(Effect.provideService(FileSystem.FileSystem, memoryFilesystem(files)), Effect.flip);
        const errorLine = 'Error: listen EADDRINUSE: address already in use :::39417 [value] [value]';
        expect(observed).toBe(`exit=1; ${errorLine}`);
        expect(yield* onlyReceipt(files)).toEqual({
          ...identity,
          classification: 'UNKNOWN',
          errorCode: 'EADDRINUSE',
          errorLine,
          exitStatus: 1,
          phase: 'contract',
        });
      }),
    );

    suite.effect(`${launch}: successful startup writes no failure artifact`, () =>
      Effect.gen(function* successfulStartup() {
        const files = new Map<string, string>();
        const result = yield* withNativeStartupReceipt(identity, () => Effect.succeed(42)).pipe(
          Effect.provideService(FileSystem.FileSystem, memoryFilesystem(files)),
        );
        expect(result).toBe(42);
        expect(files.size).toBe(0);
      }),
    );
  }
});
