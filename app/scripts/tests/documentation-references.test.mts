import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  brokenLinks,
  documentationReferenceFailures,
  isCheckedFile,
  missingCommands,
  trackedPaths,
  workspaceManifestFiles,
  workspaceScripts,
} from '../documentation-references.mts';

const repositoryRoot = path.resolve(import.meta.dirname, '../../..');

const trackedFiles = execFileSync('/usr/bin/git', ['ls-files', '-z'], {
  cwd: repositoryRoot,
  encoding: 'utf-8',
  maxBuffer: 64 * 1024 * 1024,
})
  .split('\0')
  .filter((file) => file !== '');

const readTracked = (file: string) => readFileSync(path.join(repositoryRoot, file), 'utf-8');

const ROOT_MANIFEST = 'app/package.json';

const ManifestSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

it('resolves every link, documented command and operational script path to a tracked file or a declared script', () => {
  const workspace = workspaceManifestFiles(trackedFiles, readTracked('app/pnpm-workspace.yaml'));
  expect(workspace).not.toHaveProperty('unreadable');
  expect(
    documentationReferenceFailures({
      // A tracked document deleted in the working tree has nothing to read.
      documents: trackedFiles
        .filter((file) => isCheckedFile(file) && existsSync(path.join(repositoryRoot, file)))
        .map((file) => ({ file, source: readTracked(file) })),
      manifests: ('manifests' in workspace ? workspace.manifests : []).map((manifest) =>
        Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(readTracked(manifest)),
      ),
      trackedFiles,
    }),
  ).toEqual([]);
});

it('reads the manifests of the root and of every directory a workspace glob matches', () => {
  expect(
    workspaceManifestFiles(
      [
        ROOT_MANIFEST,
        'app/verticals/privacy/package.json',
        'app/verticals/privacy/src/index.ts',
        'app/verticals/notes/README.md',
        'app/tools/fixture/package.json',
        'package.json',
      ],
      'packages:\n  - verticals/*\n',
    ),
  ).toEqual({ manifests: [ROOT_MANIFEST, 'app/verticals/privacy/package.json'] });
});

it('parses angle-bracketed and parenthesized link destinations and ignores fragments', () => {
  expect(
    brokenLinks(
      'app/docs/guide.md',
      [
        '[ok](../package.json#scripts) [anchor](#local) [web](https://example.com/x)',
        '[spaced](<missing file.md>) [nested](missing_(draft).md) [frag](absent.md#section)',
        '[ref]: <../pnpm-workspace.yaml> "title"',
        '`[code](not-a-link.md)`',
      ].join('\n'),
      trackedPaths([ROOT_MANIFEST, 'app/pnpm-workspace.yaml']),
    ),
  ).toEqual([
    'app/docs/guide.md -> missing file.md',
    'app/docs/guide.md -> missing_(draft).md',
    'app/docs/guide.md -> absent.md',
  ]);
});

it('reports a missing script path and an undeclared pnpm script, and holds --filter to the package it names', () => {
  expect(
    missingCommands(
      'docs/runbooks/x.md',
      [
        '```sh',
        'node scripts/absent-tool.mts --check && node app/scripts/also-absent.mjs && node scripts/present.mts',
        'pnpm db:migrate; pnpm run db:nope; pnpm --filter @app/x ops:route; pnpm -F @app/x run db:migrate',
        'pnpm --filter "./verticals/*" ops:route; pnpm --filter @app/unknown db:migrate',
        'pnpm install --frozen-lockfile && pnpm exec oxfmt x && pnpm <script>',
        '```',
      ].join('\n'),
      workspaceScripts([{ scripts: { 'db:migrate': 'x' } }, { name: '@app/x', scripts: { 'ops:route': 'x' } }]),
      trackedPaths(['app/scripts/present.mts']),
    ),
  ).toEqual([
    'docs/runbooks/x.md -> scripts/absent-tool.mts',
    'docs/runbooks/x.md -> scripts/also-absent.mjs',
    'docs/runbooks/x.md -> pnpm db:nope',
    'docs/runbooks/x.md -> pnpm --filter @app/x db:migrate',
    'docs/runbooks/x.md -> pnpm --filter @app/unknown db:migrate',
  ]);
});

const operationalFailures = (file: string) =>
  documentationReferenceFailures({
    documents: [{ file, source: '# Derived by `scripts/ops/retired.mts`.\nrun: node scripts/present.mts\n' }],
    manifests: [],
    trackedFiles: ['app/scripts/present.mts'],
  });

it('reports a script path a deployment descriptor, shell script, workflow or hook names but nobody tracks', () => {
  for (const file of [
    'app/zerops-import.yaml',
    'app/scripts/run.sh',
    'app/scripts/ci/prepare.sh',
    '.github/workflows/gates.yml',
    'lefthook.yml',
  ]) {
    expect(operationalFailures(file)).toEqual([`${file} -> scripts/ops/retired.mts`]);
  }
  expect(operationalFailures('app/verticals/privacy/zerops.yaml')).toEqual([]);
});
