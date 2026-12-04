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

const StringRecord = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));
const ManifestSchema = Schema.Struct({
  dependencies: StringRecord,
  devDependencies: StringRecord,
  name: Schema.optionalKey(Schema.String),
  optionalDependencies: StringRecord,
  peerDependencies: StringRecord,
  scripts: StringRecord,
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

const WORKSPACE = 'workspace:*';
const filterScripts = workspaceScripts([
  { scripts: { 'db:migrate': 'x' } },
  { dependencies: { '@app/contracts': WORKSPACE, effect: '4.0.0' }, name: '@app/x', scripts: { 'ops:route': 'x' } },
  { name: '@app/y', scripts: { 'db:migrate': 'x' } },
  { name: '@other/y', scripts: {} },
  { name: '@app/contracts', scripts: { typecheck: 'x' } },
  { devDependencies: { '@app/loop-b': WORKSPACE }, name: '@app/loop-a', scripts: { 'only:a': 'x' } },
  { dependencies: { '@app/loop-a': WORKSPACE }, name: '@app/loop-b', scripts: {} },
]);
const RUNBOOK = 'docs/runbooks/x.md';
const WRONG_PACKAGE = 'docs/runbooks/x.md -> pnpm --filter @app/x db:migrate';
const isPresentScript = (repositoryPath: string) => repositoryPath === 'app/scripts/present.mts';

it('reports a missing script path and an undeclared pnpm script, and holds --filter to the package it names', () => {
  expect(
    missingCommands(
      RUNBOOK,
      [
        '```sh',
        'node scripts/absent-tool.mts --check && node app/scripts/also-absent.mjs && node scripts/present.mts',
        'pnpm db:migrate; pnpm run db:nope; pnpm --filter @app/x ops:route; pnpm -F @app/x run db:migrate',
        'pnpm --filter "./verticals/*" ops:route; pnpm --filter @app/unknown db:migrate',
        'pnpm install --frozen-lockfile && pnpm exec oxfmt x && pnpm <script>',
        '```',
      ].join('\n'),
      filterScripts,
      isPresentScript,
    ),
  ).toEqual([
    'docs/runbooks/x.md -> scripts/absent-tool.mts',
    'docs/runbooks/x.md -> scripts/also-absent.mjs',
    'docs/runbooks/x.md -> pnpm db:nope',
    WRONG_PACKAGE,
    'docs/runbooks/x.md -> pnpm --filter @app/unknown db:migrate',
  ]);
});

it('reads a filter attached with =, quoted, unscoped or with dependency markers the way pnpm selects packages', () => {
  expect(
    missingCommands(
      RUNBOOK,
      [
        '`pnpm --filter=@app/x db:migrate` `pnpm --filter "@app/x" db:migrate` `pnpm -F=x db:migrate`',
        '`pnpm --filter x ops:route` `pnpm --filter y db:migrate` `pnpm --filter=@app/y db:migrate`',
      ].join('\n'),
      filterScripts,
      isPresentScript,
    ),
  ).toEqual([
    WRONG_PACKAGE,
    WRONG_PACKAGE,
    'docs/runbooks/x.md -> pnpm --filter x db:migrate',
    // Two scoped packages are named y, so the unscoped filter selects neither.
    'docs/runbooks/x.md -> pnpm --filter y db:migrate',
  ]);
});

it('widens a dependency selector along the workspace graph only, with or without the named package', () => {
  expect(
    missingCommands(
      RUNBOOK,
      [
        // @app/x and its workspace dependency @app/contracts; then the dependency alone.
        '`pnpm --filter @app/x... typecheck` `pnpm --filter @app/x^... typecheck` `pnpm --filter @app/x^... ops:route`',
        // @app/contracts and its dependent @app/x; then the dependent alone.
        '`pnpm --filter ...@app/contracts ops:route` `pnpm --filter ...^@app/contracts typecheck`',
        // A package with no workspace dependency selects only itself, whatever another package declares.
        '`pnpm --filter @app/contracts... db:migrate` `pnpm --filter "@app/*" db:migrate`',
        // A dependency cycle leads back to the named package, so even the selectors that exclude it select it.
        '`pnpm --filter @app/loop-a^... only:a` `pnpm --filter ...^@app/loop-a only:a`',
      ].join('\n'),
      filterScripts,
      isPresentScript,
    ),
  ).toEqual([
    'docs/runbooks/x.md -> pnpm --filter @app/x^... ops:route',
    'docs/runbooks/x.md -> pnpm --filter ...^@app/contracts typecheck',
    'docs/runbooks/x.md -> pnpm --filter @app/contracts... db:migrate',
  ]);
});

const operationalFailures = (
  file: string,
  source = '# Derived by `scripts/ops/retired.mts`.\nrun: node scripts/present.mts\n',
) =>
  documentationReferenceFailures({
    documents: [{ file, source }],
    manifests: [],
    trackedFiles: ['app/scripts/present.mts', 'app/scripts/directory.mts/README.md'],
  });

it('reports a script path a deployment descriptor, manifest, shell script, workflow or hook names but nobody tracks', () => {
  for (const file of [
    'app/zerops-import.yaml',
    'app/package.json',
    'app/scripts/ci/prepare.sh',
    'app/apps/shell/tests/support/smoke.sh',
    '.github/workflows/gates.yml',
    'lefthook.yml',
  ]) {
    expect(operationalFailures(file)).toEqual([`${file} -> scripts/ops/retired.mts`]);
  }
  expect(operationalFailures('app/verticals/privacy/zerops.yaml')).toEqual([]);
});

it('reads SQL scripts and redirections, and does not take a directory for a script', () => {
  expect(
    operationalFailures(
      'app/scripts/ci/export.sh',
      'psql <scripts/ci/acl.sql >scripts/ci/out.json\nnode scripts/directory.mts\nnode scripts/present.mts\n' +
        'psql <scripts/ci/gone.sql>/dev/null; sh scripts/ci/piped.sh|tee log; node scripts/ci/chained.mts&&true\n' +
        'true|scripts/ci/after-pipe.sh;scripts/ci/after-semicolon.sh&&scripts/ci/after-and.sh\n',
    ),
  ).toEqual([
    'app/scripts/ci/export.sh -> scripts/ci/acl.sql',
    'app/scripts/ci/export.sh -> scripts/ci/out.json',
    'app/scripts/ci/export.sh -> scripts/directory.mts',
    'app/scripts/ci/export.sh -> scripts/ci/gone.sql',
    'app/scripts/ci/export.sh -> scripts/ci/piped.sh',
    'app/scripts/ci/export.sh -> scripts/ci/chained.mts',
    'app/scripts/ci/export.sh -> scripts/ci/after-pipe.sh',
    'app/scripts/ci/export.sh -> scripts/ci/after-semicolon.sh',
    'app/scripts/ci/export.sh -> scripts/ci/after-and.sh',
  ]);
});
