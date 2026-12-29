import { NodeServices } from '@effect/platform-node';
import {
  STOREFRONT_CLIENT_ID_ENV,
  STOREFRONT_CLIENT_SECRET_ENV,
  STOREFRONT_DEPLOYMENT_PROFILE_ENV,
} from '@app/storefront-foundation/host';
import { Effect, FileSystem, Path, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { scanForForbiddenTerms, spellingsOf } from '../../scripts/client-bundle-scan.ts';
import { fileURLToPath } from 'node:url';

const SECRET = 'a-secret-that-must-never-leave-the-server';
const CLIENT_ID = 'a-client-id-of-the-storefront';

it('reports the label of what a file contains and never the text itself', () => {
  const findings = scanForForbiddenTerms(
    [
      { path: 'a.js', text: `var s = "${SECRET}"` },
      { path: 'b.js', text: 'nothing here' },
    ],
    [
      { label: 'the client secret value', text: SECRET },
      { label: 'an empty term', text: '' },
    ],
  );
  expect(findings).toEqual([{ label: 'the client secret value', path: 'a.js' }]);
  expect(JSON.stringify(findings)).not.toContain(SECRET);
});

const SCANNER = fileURLToPath(new URL('../../scripts/scan-client-bundle.mts', import.meta.url));

/** Runs the real scanner over a build output made for the test, as the build chain runs it. */
const runScanner = (clientFiles: Readonly<Record<string, string>>, env?: Readonly<Record<string, string>>) =>
  Effect.gen(function* run() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* Effect.forEach(Object.entries(clientFiles), ([name, text]) =>
      Effect.gen(function* write() {
        yield* fs.makeDirectory(path.dirname(path.join(root, name)), { recursive: true });
        yield* fs.writeFileString(path.join(root, name), text);
      }),
    );
    const handle = yield* spawner.spawn(
      ChildProcess.make('node', [SCANNER], {
        cwd: root,
        env: env ?? { [STOREFRONT_CLIENT_ID_ENV]: CLIENT_ID, [STOREFRONT_CLIENT_SECRET_ENV]: SECRET },
        extendEnv: true,
        stderr: 'pipe',
        stdin: 'ignore',
        stdout: 'pipe',
      }),
    );
    const [output, errors, code] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode,
      ],
      { concurrency: 3 },
    );
    return { code, output: `${output}${errors}` };
  }).pipe(Effect.scoped);

const unicodeEscaped = (text: string): string =>
  text
    .split('')
    .map((unit) => `\\u${(unit.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`)
    .join('');

const base64Of = (text: string): string => {
  const bytes = new TextEncoder().encode(`prefix:${text}:suffix`);
  return btoa(Array.from(bytes, (byte) => String.fromCodePoint(byte)).join(''));
};

it.layer(NodeServices.layer)((suite) => {
  suite.effect('passes a client build that holds nothing of the server-only path', () =>
    Effect.gen(function* clean() {
      const { code } = yield* runScanner({ 'dist/static/js/app.js': 'console.log("storefront")' });
      expect(code).toBe(0);
    }),
  );

  suite.effect.each([
    { label: 'the client secret value', text: `fetch("x", {headers: {a: "${SECRET}"}})` },
    { label: 'the client secret variable name', text: `process.env.${STOREFRONT_CLIENT_SECRET_ENV}` },
    { label: 'the client id variable name', text: STOREFRONT_CLIENT_ID_ENV },
    { label: 'the deployment profile variable name', text: STOREFRONT_DEPLOYMENT_PROFILE_ENV },
    { label: 'the client credentials grant', text: 'grant_type=client_credentials' },
    { label: 'the token endpoint path', text: '/shell-super-app-api/auth/oauth2/token' },
  ])('fails the build when a client file contains $label, without repeating the secret', ({ label, text }) =>
    Effect.gen(function* leaking() {
      const { code, output } = yield* runScanner({ 'dist/static/js/app.js': text });
      expect(code).not.toBe(0);
      expect(output).toContain(label);
      expect(output).not.toContain(SECRET);
    }),
  );

  suite.effect('fails the build when no client output exists, as it then proves nothing', () =>
    Effect.gen(function* empty() {
      const { code } = yield* runScanner({});
      expect(code).not.toBe(0);
    }),
  );

  /** The ways a secret can be in a file that a browser fetches, whatever characters it has. */
  const TRICKY_SECRETS = [
    'plain-secret-value-123',
    String.raw`with"quote\and\backslash-value`,
    'ünïcode-sécret-値-value',
    "a&b<c>d'e-secret",
  ];

  it.each(TRICKY_SECRETS)('finds %s however it is spelled, and only by its label', (secret) => {
    const quoted = JSON.stringify(secret);
    const files = [
      { path: 'json.js', text: `x=${quoted}` },
      { path: 'html.html', text: `<p>${spellingsOf(secret)[5] ?? ''}</p>` },
      { path: 'url.js', text: `fetch("/?s=${encodeURIComponent(secret)}")` },
      { path: 'escaped.js', text: `"${unicodeEscaped(secret)}"` },
      { path: 'base64.js', text: `atob("${base64Of(secret)}")` },
      { path: 'split.js', text: `x="${secret.slice(0, 7)}"+"${secret.slice(7)}"` },
      { path: 'template.js', text: `x=\`${secret.slice(0, 7)}\${"${secret.slice(7)}"}\`` },
      { path: 'template-both.js', text: `x=\`\${"${secret.slice(0, 7)}"}\${"${secret.slice(7)}"}\`` },
      { path: 'codes.js', text: `String.fromCharCode(${[...new TextEncoder().encode(secret)].join(',')})` },
      { path: 'codes-spaced.js', text: `[${[...new TextEncoder().encode(secret)].join(', ')}]` },
      {
        path: 'codes-hex.js',
        text: `new Uint8Array([${[...new TextEncoder().encode(secret)].map((byte) => '0x'.concat(byte.toString(16))).join(',')}])`,
      },
      { path: 'reversed.js', text: `x=[..."${secret.split('').toReversed().join('')}"].reverse().join("")` },
      { path: 'map.js.map', text: JSON.stringify({ sourcesContent: [`const key = ${quoted};`], version: 3 }) },
      { path: 'clean.js', text: 'console.log("storefront")' },
    ];
    const found = scanForForbiddenTerms(files, [{ label: 'the secret', text: secret }]).map(({ path }) => path);
    expect(found).toEqual([
      'json.js',
      'html.html',
      'url.js',
      'escaped.js',
      'base64.js',
      'split.js',
      'template.js',
      'template-both.js',
      'codes.js',
      'codes-spaced.js',
      'codes-hex.js',
      'reversed.js',
      'map.js.map',
    ]);
  });

  it('finds the Basic credential of the client at every alignment of its base64', () => {
    const pair = `${CLIENT_ID}:${SECRET}`;
    const files = ['', 'x', 'xy'].map((pad, index) => {
      const credential = btoa(pad + pair);
      return { path: `basic-${index}.js`, text: `Authorization: Basic ${credential}` };
    });
    expect(
      scanForForbiddenTerms(files, [{ label: 'the Basic credential', text: pair }]).map(({ path }) => path),
    ).toEqual(['basic-0.js', 'basic-1.js', 'basic-2.js']);
  });

  suite.effect('fails the build when the value of the secret is not known, as a pass would prove nothing', () =>
    Effect.gen(function* unknown() {
      const clean = { 'dist/static/js/app.js': 'console.log("storefront")' };
      const noSecret = yield* runScanner(clean, { [STOREFRONT_CLIENT_ID_ENV]: CLIENT_ID });
      expect(noSecret.code).not.toBe(0);
      expect(noSecret.output).toContain(STOREFRONT_CLIENT_SECRET_ENV);
      const short = yield* runScanner(clean, {
        [STOREFRONT_CLIENT_ID_ENV]: CLIENT_ID,
        [STOREFRONT_CLIENT_SECRET_ENV]: 'short',
      });
      expect(short.code).not.toBe(0);
      expect(short.output).not.toContain('short"');
    }),
  );

  suite.effect('fails the build on a secret in a source map or in a deployed file', () =>
    Effect.gen(function* maps() {
      const inMap = yield* runScanner({ 'dist/static/js/app.js.map': JSON.stringify({ sourcesContent: [SECRET] }) });
      expect(inMap.code).not.toBe(0);
      const deployed = yield* runScanner({ '.output/html/index.html': `<script>var k="${SECRET}"</script>` });
      expect(deployed.code).not.toBe(0);
    }),
  );
});
