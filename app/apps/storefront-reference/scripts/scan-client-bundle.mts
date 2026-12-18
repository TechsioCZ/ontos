import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { STOREFRONT_SERVER_ONLY_MARKER } from '@app/storefront-foundation/d24';
import {
  STOREFRONT_CLIENT_ID_ENV,
  STOREFRONT_CLIENT_SECRET_ENV,
  STOREFRONT_DEPLOYMENT_PROFILE_ENV,
} from '@app/storefront-foundation/host';
import { Config, Effect, FileSystem, Option, Path, Redacted, Schema } from 'effect';

import { scanForForbiddenTerms } from './client-bundle-scan.ts';
import type { ForbiddenTerm, ScannedFile } from './client-bundle-scan.ts';

/**
 * Where the build leaves what a browser can fetch: the static assets (source maps and every other file of them) and the
 * documents, in the build and in what is deployed. Every file below is scanned, whatever its extension.
 */
const CLIENT_DIRECTORIES = ['dist/static', 'dist/html', '.output/static', '.output/html'] as const;

/** Names and wire words that belong to the server's confidential path only. */
const SERVER_ONLY_TERMS: readonly ForbiddenTerm[] = [
  { label: 'the client id variable name', text: STOREFRONT_CLIENT_ID_ENV },
  { label: 'the client secret variable name', text: STOREFRONT_CLIENT_SECRET_ENV },
  { label: 'the deployment profile variable name', text: STOREFRONT_DEPLOYMENT_PROFILE_ENV },
  { label: 'the server-only module marker', text: STOREFRONT_SERVER_ONLY_MARKER },
  { label: 'the client credentials grant', text: 'client_credentials' },
  { label: 'the token endpoint path', text: '/auth/oauth2/token' },
];

/** What the scan found, or what it needs to look for and was not given: a pass would then prove nothing. */
class ClientBundleLeakError extends Schema.TaggedError<ClientBundleLeakError>()('ClientBundleLeakError', {
  message: Schema.String,
}) {}

/** A value shorter than this is no secret to look for: it would match ordinary text. */
const MIN_SECRET_LENGTH = 8;

/** RFC 6749 section 2.3.1: the id and the secret are form-encoded before they are joined into a Basic credential. */
const formEncoded = (value: string): string => new URLSearchParams({ v: value }).toString().slice(2);

const secretOf = (name: string) =>
  Config.Redacted(name).pipe(
    Config.option,
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(
            new ClientBundleLeakError({
              message: `${name} is not set: the scan cannot look for its value, so a pass would prove nothing`,
            }),
          ),
        onSome: (value) =>
          Redacted.value(value).length < MIN_SECRET_LENGTH
            ? Effect.fail(
                new ClientBundleLeakError({
                  message: `${name} is shorter than ${MIN_SECRET_LENGTH} characters: it would match ordinary text, so it cannot be scanned for`,
                }),
              )
            : Effect.succeed(Redacted.value(value)),
      }),
    ),
  );

/** Every file below a directory; a directory the build did not make has none. */
const filesBelow = Effect.fn('scanClientBundle.filesBelow')(function* below(root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(root, { recursive: true }).pipe(Effect.orElseSucceed(() => []));
  const absolute = entries.map((entry) => path.join(root, entry));
  const kinds = yield* Effect.forEach(absolute, (entry) => Effect.map(fs.stat(entry), (info) => info.type), {
    concurrency: 8,
  });
  return absolute.filter((_, position) => kinds[position] === 'File');
});

const readAll = Effect.fn('scanClientBundle.readAll')(function* read(paths: readonly string[]) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.forEach(
    paths,
    (path) => Effect.map(fs.readFileString(path), (text): ScannedFile => ({ path, text })),
    { concurrency: 8 },
  );
});

const scan = Effect.gen(function* scanBuild() {
  const clientId = yield* secretOf(STOREFRONT_CLIENT_ID_ENV);
  const clientSecret = yield* secretOf(STOREFRONT_CLIENT_SECRET_ENV);
  const terms: readonly ForbiddenTerm[] = [
    ...SERVER_ONLY_TERMS,
    { label: 'the client id value', text: clientId },
    { label: 'the client secret value', text: clientSecret },
    { label: 'the Basic credential of the client', text: `${formEncoded(clientId)}:${formEncoded(clientSecret)}` },
    { label: 'the unencoded pair of the client', text: `${clientId}:${clientSecret}` },
  ];
  const paths = (yield* Effect.forEach(CLIENT_DIRECTORIES, filesBelow, { concurrency: 1 })).flat();
  if (paths.length === 0) {
    return yield* new ClientBundleLeakError({
      message: 'No client build output was found: the scan has nothing to prove',
    });
  }
  const findings = scanForForbiddenTerms(yield* readAll(paths), terms);
  if (findings.length > 0) {
    return yield* new ClientBundleLeakError({
      message: findings.map(({ label, path }) => `${path} contains ${label}`).join('\n'),
    });
  }
  return yield* Effect.log(`Scanned ${paths.length} client files: none contains anything of the server-only path`);
});

NodeRuntime.runMain(scan.pipe(Effect.provide(NodeServices.layer)));
