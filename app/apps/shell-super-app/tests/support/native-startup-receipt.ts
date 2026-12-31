import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

import { Cause, Effect, FileSystem, Path, Schema } from 'effect';

const AppIdSchema = Schema.Literals([
  'shell-super-app',
  'party-registry',
  'catalog',
  'commerce-customer-context',
  'commerce-market-catalog',
  'price-group-catalog',
]);
const PhaseSchema = Schema.Literals(['prepare', 'spawn', 'ready_address', 'contract']);
const ExitStatusSchema = Schema.Union([
  Schema.Int.check(Schema.isBetween({ maximum: 255, minimum: -255 })),
  Schema.Literal('UNKNOWN'),
]);
const ClassificationSchema = Schema.Literals([
  'FEDERATION_SHARED_VERSION',
  'IMPORT_META_SYNTAX',
  'MODULE_NOT_FOUND',
  'SPAWN_NOT_FOUND',
  'UNKNOWN',
]);
export const NativeStartupReceiptSchema = Schema.Struct({
  appId: AppIdSchema,
  classification: ClassificationSchema,
  /** The code of the child's first error (`EADDRINUSE`, `ERR_...`), and that error's first line without values. */
  errorCode: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]{2,63}$/u))),
  errorLine: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  exitStatus: ExitStatusSchema,
  launch: Schema.Literals(['packaged', 'compiled']),
  phase: PhaseSchema,
});

type Identity = Pick<typeof NativeStartupReceiptSchema.Type, 'appId' | 'launch'>;
export interface StartupObservation {
  /** The child's environment, whose values never enter the receipt. */
  readonly configured: (environment: Readonly<Record<string, string>>) => void;
  readonly exited: (status: number) => void;
  readonly line: (line: string) => void;
  readonly phase: (phase: typeof PhaseSchema.Type) => void;
  /** The early exit in words: its status, and the first error when the child printed one. */
  readonly reported: () => string;
}

const missingExecutable = Schema.Struct({
  reason: Schema.Struct({ _tag: Schema.Literal('NotFound') }),
});
const missingFile = Schema.Struct({ code: Schema.Literal('ENOENT') });

/** The line as the error states it: `modern serve` puts its own `error` label, in colour, before it. */
const errorText = (raw: string) =>
  stripVTControlCharacters(raw.slice(0, 2048))
    .trim()
    .replace(/^error\s+/u, '');

const classifyLine = (raw: string): typeof ClassificationSchema.Type => {
  const line = errorText(raw);
  if (
    line.includes('[ Federation Runtime ]:') &&
    line.includes('of shared singleton module ') &&
    line.includes('does not satisfy the requirement of ')
  ) {
    return 'FEDERATION_SHARED_VERSION';
  }
  if (line.startsWith("SyntaxError: Cannot use 'import.meta' outside a module")) {
    return 'IMPORT_META_SYNTAX';
  }
  if (line.startsWith('Error [ERR_MODULE_NOT_FOUND]:') || line.startsWith('Error: Cannot find module ')) {
    return 'MODULE_NOT_FOUND';
  }
  return 'UNKNOWN';
};

const publicEnvironment = new Set(['NODE_ENV', 'PATH', 'PORT', 'APP_ENV_PATH']);
const errorHeader = /^(?:FATAL ERROR|(?:Uncaught )?(?:[A-Z][A-Za-z]*)?(?:Error|Exception)(?: \[\w+\])?): \S/u;
const errorCode =
  /\b(?:ERR_[A-Z0-9_]{2,59}|EADDR[A-Z]+|ECONN[A-Z]+|EACCES|EMFILE|ENOENT|ENOMEM|ENOTFOUND|EPERM|EPIPE|ETIMEDOUT)\b/u;

const withoutValue = (word: string) => {
  if (word.includes('://')) {
    return '[url]';
  }
  if (word.includes('=')) {
    return '[assignment]';
  }
  return !word.includes('/') && /[\w+-]{32}/u.test(word) ? '[opaque]' : word;
};

/** The line without anything that can carry a secret: configured values, URLs, assignments and long opaque words. */
const withoutValues = (line: string, secrets: readonly string[]) => {
  let text = line;
  for (const secret of secrets) {
    text = text.replaceAll(secret, '[value]');
  }
  return text.split(' ').map(withoutValue).join(' ').slice(0, 200);
};

// Only closed classifications and the first error's code and value-free first line cross this boundary.
// Redacted output is never unwrapped, and no other line and no configuration is retained.
export const withNativeStartupReceipt = <Value, Failure, Requirements>(
  identity: Identity,
  start: (observation: StartupObservation) => Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.suspend(() => {
    let phase: typeof PhaseSchema.Type = 'prepare';
    let exitStatus: typeof ExitStatusSchema.Type = 'UNKNOWN';
    let classification: typeof ClassificationSchema.Type = 'UNKNOWN';
    let secrets: readonly string[] = [];
    let firstError: string | undefined;
    const observation: StartupObservation = {
      configured: (environment) => {
        secrets = Object.entries(environment)
          .filter(([name, value]) => !publicEnvironment.has(name) && value.length >= 6)
          .flatMap(([, value]) => [value, decodeURIComponent(URL.parse(value)?.password ?? '')])
          .filter((value) => value !== '')
          .toSorted((left, right) => right.length - left.length);
      },
      exited: (status) => {
        exitStatus = Schema.is(ExitStatusSchema)(status) ? status : 'UNKNOWN';
      },
      line: (line) => {
        if (classification === 'UNKNOWN') {
          classification = classifyLine(line);
        }
        const text = errorText(line);
        if (firstError === undefined && errorHeader.test(text)) {
          firstError = withoutValues(text, secrets);
        }
      },
      phase: (next) => {
        phase = next;
      },
      reported: () => `exit=${String(exitStatus)}; ${firstError ?? 'the child printed no error'}`,
    };
    return start(observation).pipe(
      Effect.tapCause((cause) =>
        Effect.gen(function* persistClosedStartupFailure() {
          const failure = Cause.squash(cause);
          if (phase === 'spawn' && (Schema.is(missingExecutable)(failure) || Schema.is(missingFile)(failure))) {
            classification = 'SPAWN_NOT_FOUND';
          }
          const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(NativeStartupReceiptSchema))({
            appId: identity.appId,
            classification,
            errorCode: errorCode.exec(firstError ?? '')?.[0],
            errorLine: firstError,
            exitStatus,
            launch: identity.launch,
            phase,
          });
          const filesystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          // Both owner fixtures run from the Shell package; this is not a scoped temporary directory.
          const directory = path.resolve('.cache', 'native-owner-startup');
          yield* filesystem.makeDirectory(directory, { recursive: true });
          const id = yield* Effect.sync(randomUUID);
          yield* filesystem.writeFileString(path.join(directory, `startup-diagnostic-${id}.json`), encoded);
        }).pipe(Effect.uninterruptible, Effect.ignoreCause),
      ),
    );
  });
