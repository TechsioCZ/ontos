import path from 'node:path';

import { Effect, FileSystem, Option, Schema } from 'effect';

import { scaffoldFailure } from '../shared.mts';

const CorePackageSchema = Schema.fromJsonString(Schema.Struct({ name: Schema.Literal('@app/core-runtime') }));
const sourceFile = /\.[cm]?tsx?$/u;
const normalized = (file: string): string => file.replaceAll('\\', '/');

/** Read the platform implementation as proof data; this never imports or executes an SDK module. */
export const readOwnerApprovalCoreLayerSources = (workspaceRoot: string) =>
  Effect.gen(function* readCoreLayerSources() {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = path.resolve(workspaceRoot, 'packages/core-runtime');
    const manifest = path.join(directory, 'package.json');
    const sources = new Map<string, string>();
    if (!(yield* fileSystem.exists(manifest))) {
      return sources;
    }
    const root = normalized(yield* fileSystem.realPath(directory));
    const inside = (file: string) => normalized(file).startsWith(`${root}/`);
    if (!inside(yield* fileSystem.realPath(manifest))) {
      return yield* scaffoldFailure('Core layer proof manifest escapes its platform package');
    }
    const metadata = yield* fileSystem.readFileString(manifest);
    if (Option.isNone(Schema.decodeUnknownOption(CorePackageSchema)(metadata))) {
      return sources;
    }
    sources.set(normalized(manifest), metadata);
    const pending = [path.join(directory, 'src')];
    const visited = new Set<string>();
    for (const current of pending) {
      if (yield* fileSystem.exists(current)) {
        const real = normalized(yield* fileSystem.realPath(current));
        if (!inside(real)) {
          return yield* scaffoldFailure('Core layer proof source escapes its platform package');
        }
        if (!visited.has(real)) {
          visited.add(real);
          const entries = yield* fileSystem.readDirectory(current);
          for (const entry of entries.toSorted()) {
            const file = path.join(current, entry);
            const info = yield* fileSystem.stat(file);
            if (info.type === 'Directory') {
              pending.push(file);
            } else if (sourceFile.test(file)) {
              if (!inside(yield* fileSystem.realPath(file))) {
                return yield* scaffoldFailure('Core layer proof source escapes its platform package');
              }
              sources.set(normalized(file), yield* fileSystem.readFileString(file));
            }
          }
        }
      }
    }
    return sources;
  }).pipe(Effect.mapError((cause) => scaffoldFailure('failed to read Core layer proof sources', cause)));
