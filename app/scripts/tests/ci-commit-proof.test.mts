import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

/*
 * scripts/ci/commit-proof.sh reads the same candidate proof for two decisions: whether CI can skip already-proven
 * work and whether stage delivery can proceed. An unproven commit runs the gates but cannot be deployed. The GitHub
 * API is a fake gh that answers each recorded call exactly.
 */

const SCRIPT = fileURLToPath(new URL('../ci/commit-proof.sh', import.meta.url));
const REPOSITORY = 'TechsioCZ/ontos';
const BRANCH = 'demo/sales-crm';
const WORKFLOW_ID = 342_952_200;
const RUN_ID = 44_500_000_000;
const HEAD = '1'.repeat(40);
const BEFORE = '2'.repeat(40);
const OLDER = '3'.repeat(40);
const CANDIDATE_RUN = 44_490_000_000;
const OLDER_CANDIDATE_RUN = 44_480_000_000;
const OLDER_CANDIDATE_CREATED = '2026-11-19T00:30:00Z';
const NEWER_CANDIDATE_CREATED = '2026-11-19T01:30:00Z';
const runUrl = (id: number) => `https://github.com/${REPOSITORY}/actions/runs/${id}`;

const COMPARISON_FILE = 'comparison.json';
const GATES_FILE = 'ultramodern-workspace-gates.yml';
const GATES_LOOKUP = `api repos/${REPOSITORY}/actions/workflows/${GATES_FILE}`;
const gatesWorkflow = (workflowPath = `.github/workflows/${GATES_FILE}`) =>
  JSON.stringify({ id: WORKFLOW_ID, path: workflowPath });
const RUN_LOOKUP = `api repos/${REPOSITORY}/actions/runs/${RUN_ID} --jq .workflow_id`;
const PREVIOUS_LIST = `api --method GET repos/${REPOSITORY}/actions/workflows/${WORKFLOW_ID}/runs -f branch=${BRANCH} -f event=push -f head_sha=${BEFORE} -f per_page=100`;
const DISPATCH_LIST = `api --method GET repos/${REPOSITORY}/actions/workflows/${WORKFLOW_ID}/runs -f event=workflow_dispatch -f head_sha=${HEAD} -f per_page=100`;
const artifactList = (run: number) =>
  `api --method GET repos/${REPOSITORY}/actions/runs/${run}/artifacts -f name=ci-comparison`;
const artifactZip = (artifact: number) => `api repos/${REPOSITORY}/actions/artifacts/${artifact}/zip`;

interface Run {
  readonly conclusion: string | null;
  readonly created_at: string;
  readonly event: string;
  readonly head_branch: string;
  readonly head_sha: string;
  readonly id: number;
  readonly run_attempt?: number;
  readonly status: string;
  readonly workflow_id: number;
}
const runs = (list: readonly Run[]) =>
  JSON.stringify({
    total_count: list.length,
    workflow_runs: list.map((run) => ({ ...run, html_url: runUrl(run.id) })),
  });
const greenPush = (sha: string, created = '2026-11-19T00:00:00Z'): Run => ({
  conclusion: 'success',
  created_at: created,
  event: 'push',
  head_branch: BRANCH,
  head_sha: sha,
  id: 44_470_000_000,
  status: 'completed',
  workflow_id: WORKFLOW_ID,
});
const candidate = (id = CANDIDATE_RUN, created = '2026-11-19T01:00:00Z'): Run => ({
  conclusion: 'success',
  created_at: created,
  event: 'workflow_dispatch',
  head_branch: 'candidate/main-merge-20261119',
  head_sha: HEAD,
  id,
  status: 'completed',
  workflow_id: WORKFLOW_ID,
});

/** A one-file stored ZIP archive, as the artifact download endpoint returns the uploaded record. */
const zipOf = (name: string, content: Buffer) => {
  const fileName = Buffer.from(name);
  const checksum = crc32(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04_03_4b_50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x21, 12);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(content.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(fileName.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02_01_4b_50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x21, 14);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(content.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(fileName.length, 28);
  const centralOffset = local.length + fileName.length + content.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06_05_4b_50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + fileName.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, fileName, content, central, fileName, end]);
};

/** What the artifact list says of one artifact; the case under test overrides one field. */
interface ArtifactFields {
  readonly expired?: boolean;
  readonly name?: string;
  readonly workflow_run?: { readonly head_sha: string; readonly id: number };
}
const artifactOf = (run: number, id: number, fields: ArtifactFields = {}) => ({
  [artifactList(run)]: {
    stdout: JSON.stringify({
      artifacts: [{ expired: false, id, name: 'ci-comparison', workflow_run: { head_sha: HEAD, id: run }, ...fields }],
      total_count: 1,
    }),
  },
});

interface Route {
  readonly exit?: number;
  /** What every later call of the same route answers, as an API state that changes between polls. */
  readonly later?: Buffer | string;
  readonly stderr?: string;
  readonly stdout?: Buffer | string;
}

it.live('requires exact-commit candidate proof to skip gates, and full CI proof to deliver', () =>
  Effect.sync(() => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-ci-commit-proof-'));
    /** The record a candidate plan writes, through the script's own record subcommand. */
    const recorded = (fields: Readonly<Record<string, string>> = {}) => {
      const file = path.join(directory, 'record', COMPARISON_FILE);
      rmSync(path.dirname(file), { force: true, recursive: true });
      execFileSync('/bin/bash', [SCRIPT, 'record', file], {
        env: {
          BASE_REF: BRANCH,
          BASE_SHA: BEFORE,
          HEAD_SHA: HEAD,
          PATH: '/usr/bin:/bin',
          PLAN_MODE: 'affected',
          ...fields,
        },
        stdio: 'pipe',
      });
      return zipOf(COMPARISON_FILE, readFileSync(file));
    };
    /** The answers of a sound proof: a green previous head and one candidate run that compared with it. */
    const sound = (record = recorded()) => ({
      [DISPATCH_LIST]: { stdout: runs([candidate()]) },
      [PREVIOUS_LIST]: { stdout: runs([greenPush(BEFORE)]) },
      [RUN_LOOKUP]: { stdout: `${WORKFLOW_ID}\n` },
      ...artifactOf(CANDIDATE_RUN, 7),
      [artifactZip(7)]: { stdout: record },
    });
    const check = (
      mode: 'find' | 'find-demo-full' | 'require-full',
      routes: Readonly<Record<string, Route>>,
      environment: Readonly<Record<string, string>> = {},
    ) => {
      const bin = path.join(directory, 'bin');
      rmSync(bin, { force: true, recursive: true });
      mkdirSync(bin);
      const calls = path.join(directory, 'calls');
      const output = path.join(directory, 'outputs');
      const summary = path.join(directory, 'summary');
      for (const file of [calls, output, summary]) {
        writeFileSync(file, '');
      }
      const branches = Object.entries(routes).map(([args, { exit = 0, later, stderr = '', stdout = '' }], index) => {
        writeFileSync(path.join(bin, `stdout-${index}`), stdout);
        writeFileSync(path.join(bin, `stderr-${index}`), stderr);
        writeFileSync(path.join(bin, `later-${index}`), later ?? stdout);
        const answer = `if [ -e '${bin}/called-${index}' ]; then cat '${bin}/later-${index}'; else touch '${bin}/called-${index}'; cat '${bin}/stdout-${index}'; fi`;
        return `  '${args}') ${answer}; cat '${bin}/stderr-${index}' >&2; exit ${exit} ;;`;
      });
      writeFileSync(
        path.join(bin, 'gh'),
        [
          '#!/bin/bash',
          `printf '%s\\n' "$*" >> '${calls}'`,
          'case "$*" in',
          ...branches,
          '  *) echo "unexpected gh $*" >&2; exit 97 ;;',
          'esac',
          '',
        ].join('\n'),
      );
      chmodSync(path.join(bin, 'gh'), 0o755);
      const { error, status, stderr } = spawnSync('/bin/bash', [SCRIPT, mode], {
        cwd: directory,
        encoding: 'utf-8',
        env: {
          BEFORE_SHA: BEFORE,
          GITHUB_OUTPUT: output,
          GITHUB_REF_NAME: BRANCH,
          GITHUB_REPOSITORY: REPOSITORY,
          GITHUB_RUN_ID: String(RUN_ID),
          GITHUB_SHA: HEAD,
          GITHUB_STEP_SUMMARY: summary,
          PATH: `${bin}:/usr/bin:/bin`,
          ...environment,
        },
        stdio: 'pipe',
      });
      if (error !== undefined) {
        throw error;
      }
      const outputs = readFileSync(output, 'utf-8');
      return {
        calls: readFileSync(calls, 'utf-8').split('\n').filter(Boolean),
        proven: /^proven=(?<proven>\w+)$/mu.exec(outputs)?.groups?.['proven'],
        run: /^run=(?<run>.+)$/mu.exec(outputs)?.groups?.['run'],
        runId: /^run_id=(?<id>.+)$/mu.exec(outputs)?.groups?.['id'],
        status,
        stderr,
        summaryBytes: readFileSync(summary).length,
      };
    };
    const find = (routes: Readonly<Record<string, Route>>, environment?: Readonly<Record<string, string>>) => {
      const result = check('find', routes, environment);
      expect(result.status, result.stderr).toBe(0);
      return result;
    };
    const unproven = (routes: Readonly<Record<string, Route>>, label: string, environment?: Record<string, string>) => {
      const result = find(routes, environment);
      expect(result.proven, label).toBe('false');
      expect(result.run, label).toBeUndefined();
      expect(result.summaryBytes, label).toBe(0);
      return result;
    };
    const fullProof = (record = recorded({ BASE_SHA: '', PLAN_MODE: 'full' })) => ({
      [DISPATCH_LIST]: { stdout: runs([candidate()]) },
      [GATES_LOOKUP]: { stdout: gatesWorkflow() },
      ...artifactOf(CANDIDATE_RUN, 7),
      [artifactZip(7)]: { stdout: record },
    });
    // Stage delivery has no preceding-push comparison. It releases RELEASE_SHA, never the dispatch's own GITHUB_SHA,
    // and waits for nothing unless a case says so.
    const requireFull = (routes: Readonly<Record<string, Route>>, environment?: Readonly<Record<string, string>>) =>
      check('require-full', routes, {
        BEFORE_SHA: '',
        GITHUB_SHA: OLDER,
        PROOF_POLL_SECONDS: '1',
        PROOF_WAIT_SECONDS: '0',
        RELEASE_SHA: HEAD,
        ...environment,
      });
    const blocked = (routes: Readonly<Record<string, Route>>, label: string, environment?: Record<string, string>) => {
      const result = requireFull(routes, environment);
      expect(result.status, label).toBe(1);
      expect(result.runId, label).toBeUndefined();
      return result;
    };
    try {
      // A sound proof: the push skips its gates, and publishes the proving run (rule 5).
      for (const mode of ['affected', 'scoped', 'full']) {
        const proven = find(sound(recorded({ PLAN_MODE: mode })));
        expect(proven.proven, mode).toBe('true');
        expect(proven.run, mode).toBe(runUrl(CANDIDATE_RUN));
        expect(proven.summaryBytes, mode).toBeGreaterThan(0);
        expect(proven.calls, mode).toEqual([
          RUN_LOOKUP,
          PREVIOUS_LIST,
          DISPATCH_LIST,
          artifactList(CANDIDATE_RUN),
          artifactZip(7),
        ]);
      }

      // Rule 1: only a completed, successful candidate/* dispatch of this workflow on this very commit is looked at;
      // the list may hold anything, its record is never read.
      for (const [label, run] of [
        ['another commit', { ...candidate(), head_sha: OLDER }],
        ['another workflow', { ...candidate(), workflow_id: WORKFLOW_ID + 1 }],
        ['a push run', { ...candidate(), event: 'push' }],
        ['a pull request run', { ...candidate(), event: 'pull_request' }],
        ['a dispatch outside candidate/*', { ...candidate(), head_branch: 'feature/candidate/x' }],
        ['a running candidate', { ...candidate(), conclusion: null, status: 'in_progress' }],
        // Rule 4: a cancelled run and a rerun whose final attempt is not green never count.
        ['a cancelled candidate', { ...candidate(), conclusion: 'cancelled' }],
        ['a red rerun', { ...candidate(), conclusion: 'failure', run_attempt: 2 }],
      ] as const) {
        const result = unproven({ ...sound(), [DISPATCH_LIST]: { stdout: runs([run]) } }, label);
        expect(result.calls, label).not.toContain(artifactList(CANDIDATE_RUN));
        const rejected = blocked({ ...fullProof(), [DISPATCH_LIST]: { stdout: runs([run]) } }, label);
        expect(rejected.calls, label).toEqual([GATES_LOOKUP, DISPATCH_LIST]);
      }

      // Rule 2: a full plan ran every gate whatever it compared with, so a forced-full run, which records no base,
      // proves the commit, as does a full plan against an older merge base.
      for (const [label, fields] of [
        ['a forced-full run with no merge base', { BASE_SHA: '', PLAN_MODE: 'full' }],
        ['a full plan against an older merge base', { BASE_SHA: OLDER, PLAN_MODE: 'full' }],
      ] as const) {
        const proven = find(sound(recorded(fields)));
        expect(proven.proven, label).toBe('true');
        expect(proven.run, label).toBe(runUrl(CANDIDATE_RUN));
      }
      // A narrowed plan compared with this branch at exactly the commit the push starts from; a full one still planned
      // against this branch, for this commit.
      for (const [label, fields] of [
        ['an older merge base', { BASE_SHA: OLDER }],
        ['a scoped plan against an older merge base', { BASE_SHA: OLDER, PLAN_MODE: 'scoped' }],
        ['a narrowed plan with no merge base', { BASE_SHA: '' }],
        ['a forced-full run against another base branch', { BASE_REF: 'main', BASE_SHA: '', PLAN_MODE: 'full' }],
        ['a forced-full record of another commit', { BASE_SHA: '', HEAD_SHA: OLDER, PLAN_MODE: 'full' }],
        ['a narrower custom base-ref', { BASE_REF: 'candidate/earlier-round' }],
        ['another base branch', { BASE_REF: 'main' }],
        ['a record of another commit', { HEAD_SHA: OLDER }],
        ['a documentation plan', { PLAN_MODE: 'docs' }],
        ['a proven plan', { PLAN_MODE: 'proven' }],
      ] as const) {
        unproven(sound(recorded(fields)), label);
      }
      // A run without its own live record, or a record of another run, proves nothing.
      for (const [label, fields] of [
        ['an expired record', { expired: true }],
        ['a record of another run', { workflow_run: { head_sha: HEAD, id: CANDIDATE_RUN + 1 } }],
        ['a record of another commit', { workflow_run: { head_sha: OLDER, id: CANDIDATE_RUN } }],
        ['another artifact', { name: 'ci-changed-paths' }],
      ] as const) {
        unproven({ ...sound(), ...artifactOf(CANDIDATE_RUN, 7, fields) }, label);
        const rejected = blocked({ ...fullProof(), ...artifactOf(CANDIDATE_RUN, 7, fields) }, label);
        expect(rejected.calls, label).not.toContain(artifactZip(7));
      }
      unproven({ ...sound(), [artifactZip(7)]: { stdout: zipOf('other.json', Buffer.from('{}')) } }, 'no record file');
      unproven({ ...sound(), [artifactZip(7)]: { stdout: 'not a zip' } }, 'an unreadable archive');
      // A newer candidate with an unfit record does not hide an older one that compared with the right commit.
      const older = find({
        ...sound(recorded({ BASE_SHA: OLDER })),
        [DISPATCH_LIST]: { stdout: runs([candidate(OLDER_CANDIDATE_RUN, OLDER_CANDIDATE_CREATED), candidate()]) },
        ...artifactOf(OLDER_CANDIDATE_RUN, 8),
        [artifactZip(8)]: { stdout: recorded() },
      });
      expect(older.proven).toBe('true');
      expect(older.run).toBe(runUrl(OLDER_CANDIDATE_RUN));

      // Rule 3: the commit the push starts from is green: its newest push run on this branch succeeded.
      for (const [label, list] of [
        ['a red previous head', [{ ...greenPush(BEFORE), conclusion: 'failure' }]],
        ['an unfinished previous head', [{ ...greenPush(BEFORE), conclusion: null, status: 'in_progress' }]],
        ['a cancelled previous head', [{ ...greenPush(BEFORE), conclusion: 'cancelled' }]],
        ['an unknown previous head', []],
        ['a previous head green only on another branch', [{ ...greenPush(BEFORE), head_branch: 'main' }]],
        ['a previous head green only in another workflow', [{ ...greenPush(BEFORE), workflow_id: WORKFLOW_ID + 1 }]],
        ['a previous head green only as a dispatch', [{ ...greenPush(BEFORE), event: 'workflow_dispatch' }]],
        ['another commit green', [greenPush(OLDER)]],
        [
          'a previous head red after an earlier green run',
          [greenPush(BEFORE), { ...greenPush(BEFORE, '2026-11-19T00:10:00Z'), conclusion: 'failure' }],
        ],
      ] as const) {
        const result = unproven({ ...sound(), [PREVIOUS_LIST]: { stdout: runs(list) } }, label);
        expect(result.calls, label).not.toContain(DISPATCH_LIST);
      }
      expect(
        find({
          ...sound(),
          [PREVIOUS_LIST]: {
            stdout: runs([{ ...greenPush(BEFORE), conclusion: 'failure' }, greenPush(BEFORE, '2026-11-19T00:10:00Z')]),
          },
        }).proven,
      ).toBe('true');
      // A push that creates the branch starts from no commit.
      expect(unproven(sound(), 'a new branch', { BEFORE_SHA: '0'.repeat(40) }).calls).toEqual([]);

      // Every failed lookup is no proof and never fails the step: the gates run.
      for (const [label, routes] of [
        ['an unreadable workflow', { ...sound(), [RUN_LOOKUP]: { exit: 1, stderr: 'gh: Server Error (HTTP 502)\n' } }],
        [
          'unreadable push runs',
          { ...sound(), [PREVIOUS_LIST]: { exit: 1, stderr: 'gh: API rate limit exceeded (HTTP 403)\n' } },
        ],
        ['unparsable push runs', { ...sound(), [PREVIOUS_LIST]: { stdout: '<html>unicorn</html>' } }],
        [
          'unreadable dispatches',
          { ...sound(), [DISPATCH_LIST]: { exit: 1, stderr: 'gh: Server Error (HTTP 500)\n' } },
        ],
        [
          'unreadable artifacts',
          { ...sound(), [artifactList(CANDIDATE_RUN)]: { exit: 1, stderr: 'gh: Not Found (HTTP 404)\n' } },
        ],
        ['an undownloadable record', { ...sound(), [artifactZip(7)]: { exit: 1, stderr: 'gh: Gone (HTTP 410)\n' } }],
      ] as const) {
        unproven(routes, label);
      }

      // Delivery resolves the canonical workflow, not the current stage run's workflow. A full plan tests the whole
      // head regardless of its base; neither the push's before SHA nor an earlier green push is needed.
      for (const [label, record] of [
        ['forced full with the default base ref and no base SHA', recorded({ BASE_SHA: '', PLAN_MODE: 'full' })],
        [
          'full with a custom base ref and base SHA',
          recorded({ BASE_REF: 'main', BASE_SHA: OLDER, PLAN_MODE: 'full' }),
        ],
      ] as const) {
        const proof = requireFull(fullProof(record));
        expect(proof.status, proof.stderr).toBe(0);
        // The delivery takes this run's STABLE unit builds.
        expect(proof.runId, label).toBe(String(CANDIDATE_RUN));
        expect(proof.calls, label).toEqual([GATES_LOOKUP, DISPATCH_LIST, artifactList(CANDIDATE_RUN), artifactZip(7)]);
      }
      const trunk = { ...candidate(), head_branch: BRANCH };
      const trunkRuns = { [DISPATCH_LIST]: { stdout: runs([trunk]) } };
      expect(requireFull({ ...fullProof(), ...trunkRuns }).runId).toBe(String(CANDIDATE_RUN));
      unproven({ ...sound(), ...trunkRuns }, 'trunk dispatch cannot skip push gates');
      blocked({ ...fullProof(recorded()), ...trunkRuns }, 'narrow trunk dispatch');
      blocked({ ...fullProof(), [DISPATCH_LIST]: { stdout: runs([{ ...trunk, event: 'push' }]) } }, 'trunk push');
      blocked(
        {
          ...fullProof(),
          [DISPATCH_LIST]: {
            stdout: runs([candidate(), { ...trunk, conclusion: 'failure', id: CANDIDATE_RUN + 1 }]),
          },
        },
        'newer trunk failure supersedes candidate success',
      );
      // Only a full exact proof with every live STABLE shard can suppress a duplicate demo push. The previous push
      // need not be green because this proof covers the complete same commit, rather than a diff from its parent.
      const allArtifacts = `api --method GET repos/${REPOSITORY}/actions/runs/${CANDIDATE_RUN}/artifacts -f per_page=100`;
      const shards = Array.from({ length: 11 }, (_, index) => ({
        expired: false,
        name: `zerops-units-${index}`,
        workflow_run: { head_sha: HEAD, id: CANDIDATE_RUN },
      }));
      const withShards = (artifacts = shards) => ({ [allArtifacts]: { stdout: JSON.stringify({ artifacts }) } });
      const fullDemo = {
        ...sound(recorded({ BASE_SHA: '', PLAN_MODE: 'full' })),
        ...trunkRuns,
        ...withShards(),
      };
      const demoPush = (routes: Readonly<Record<string, Route>>, environment: Readonly<Record<string, string>> = {}) =>
        check('find-demo-full', routes, {
          DEMO_PROOF_GRACE_SECONDS: '0',
          DEMO_PROOF_POLL_SECONDS: '1',
          DEMO_PROOF_WAIT_SECONDS: '0',
          GITHUB_EVENT_NAME: 'push',
          STABLE_BUILD_SHARDS: String(shards.length),
          ...environment,
        });

      expect(demoPush(fullDemo).proven).toBe('true');
      expect(demoPush(fullDemo, { STABLE_BUILD_SHARDS: '' }).proven).toBe('false');
      expect(demoPush(fullDemo, { STABLE_BUILD_SHARDS: '0' }).proven).toBe('false');
      expect(demoPush(fullDemo).calls).not.toContain(PREVIOUS_LIST);
      expect(demoPush({ ...fullDemo, [DISPATCH_LIST]: { stdout: runs([candidate()]) } }).proven).toBe('true');
      for (const [label, routes] of [
        ['missing shard', { ...fullDemo, ...withShards(shards.slice(1)) }],
        ['missing final shard', { ...fullDemo, ...withShards(shards.slice(0, -1)) }],
        ['duplicate shard', { ...fullDemo, ...withShards([...shards, ...shards.slice(-1)]) }],
        [
          'expired shard',
          {
            ...fullDemo,
            ...withShards(shards.map((shard, index) => (index === 0 ? { ...shard, expired: true } : shard))),
          },
        ],
        ['wrong SHA', { ...fullDemo, [DISPATCH_LIST]: { stdout: runs([{ ...trunk, head_sha: OLDER }]) } }],
        ['failed run', { ...fullDemo, [DISPATCH_LIST]: { stdout: runs([{ ...trunk, conclusion: 'failure' }]) } }],
        ['no plan', { ...fullDemo, [artifactList(CANDIDATE_RUN)]: { stdout: '{"artifacts":[]}' } }],
        ['narrow plan', { ...fullDemo, [artifactZip(7)]: { stdout: recorded() } }],
        [
          'queued, possibly waiting for the push',
          { ...fullDemo, [DISPATCH_LIST]: { stdout: runs([{ ...trunk, conclusion: null, status: 'queued' }]) } },
        ],
      ] as const) {
        expect(demoPush(routes).proven, label).toBe('false');
      }
      expect(demoPush(fullDemo, { GITHUB_REF_NAME: 'main' }).calls).toEqual([]);
      expect(demoPush(fullDemo, { GITHUB_EVENT_NAME: 'workflow_dispatch' }).calls).toEqual([]);
      const activeFullDemo = {
        ...fullDemo,
        [DISPATCH_LIST]: {
          later: runs([trunk]),
          stdout: runs([{ ...trunk, conclusion: null, status: 'in_progress' }]),
        },
      };
      expect(demoPush(activeFullDemo, { DEMO_PROOF_WAIT_SECONDS: '15' }).proven).toBe('true');
      expect(demoPush(activeFullDemo).proven).toBe('false');
      // Unlike find, even a narrowed proof against the immediately previous commit cannot release stage.
      for (const mode of ['affected', 'scoped', 'docs', 'proven', 'unknown']) {
        blocked(fullProof(recorded({ PLAN_MODE: mode })), `plan mode ${mode}`);
      }
      blocked(fullProof(recorded({ HEAD_SHA: OLDER, PLAN_MODE: 'full' })), 'full record for a different commit');
      const earlierFull = requireFull({
        ...fullProof(recorded()),
        [DISPATCH_LIST]: { stdout: runs([candidate(), candidate(OLDER_CANDIDATE_RUN, OLDER_CANDIDATE_CREATED)]) },
        ...artifactOf(OLDER_CANDIDATE_RUN, 8),
        [artifactZip(8)]: { stdout: recorded({ BASE_SHA: '', PLAN_MODE: 'full' }) },
      });
      expect(earlierFull.status, earlierFull.stderr).toBe(0);
      expect(earlierFull.runId).toBe(String(OLDER_CANDIDATE_RUN));

      // A proof still running is waited for, then judged by the same rules: its success releases, its failure refuses.
      // Only the newest run is waited for, and only until the deadline.
      const running = { ...candidate(), conclusion: null, status: 'in_progress' };
      const waited = requireFull(
        { ...fullProof(), [DISPATCH_LIST]: { later: runs([candidate()]), stdout: runs([running]) } },
        { PROOF_WAIT_SECONDS: '60' },
      );
      expect(waited.status, waited.stderr).toBe(0);
      expect(waited.runId).toBe(String(CANDIDATE_RUN));
      expect(waited.calls).toEqual([
        GATES_LOOKUP,
        DISPATCH_LIST,
        DISPATCH_LIST,
        artifactList(CANDIDATE_RUN),
        artifactZip(7),
      ]);
      const failedAfterWait = blocked(
        {
          ...fullProof(),
          [DISPATCH_LIST]: { later: runs([{ ...candidate(), conclusion: 'failure' }]), stdout: runs([running]) },
        },
        'a running proof that fails',
        { PROOF_WAIT_SECONDS: '60' },
      );
      expect(failedAfterWait.calls).toEqual([GATES_LOOKUP, DISPATCH_LIST, DISPATCH_LIST]);
      expect(failedAfterWait.runId).toBeUndefined();

      // An earlier green full run cannot hide a newer failure, cancellation or unfinished candidate on this head.
      const newerCandidateId = CANDIDATE_RUN + 1;
      for (const [label, status, conclusion] of [
        ['a newer failed run', 'completed', 'failure'],
        ['a newer cancelled run', 'completed', 'cancelled'],
        ['a newer running run', 'in_progress', null],
        ['a newer queued run', 'queued', null],
      ] as const) {
        const rejected = blocked(
          {
            ...fullProof(),
            [DISPATCH_LIST]: {
              stdout: runs([
                candidate(),
                { ...candidate(newerCandidateId, NEWER_CANDIDATE_CREATED), conclusion, status },
              ]),
            },
          },
          label,
        );
        expect(rejected.calls, label).toEqual([GATES_LOOKUP, DISPATCH_LIST]);
      }
      blocked(
        {
          ...fullProof(),
          [DISPATCH_LIST]: {
            stdout: runs([{ ...candidate(newerCandidateId), conclusion: 'failure' }, candidate()]),
          },
        },
        'a newer failed run created in the same second',
      );
      for (const [label, fields, omittedField] of [
        ['missing run id', {}, 'id'],
        ['zero run id', { id: 0 }, null],
        ['fractional run id', { id: 1.5 }, null],
        ['string run id', { id: 'unreadable' }, null],
        ['missing run creation time', {}, 'created_at'],
        ['null run creation time', { created_at: null }, null],
        ['unreadable run creation time', { created_at: 'unreadable' }, null],
        ['noncanonical run creation time', { created_at: '2026-1-19T01:30:00Z' }, null],
        ['invalid calendar run creation time', { created_at: '2026-02-30T01:30:00Z' }, null],
      ] as const) {
        const incomplete = Object.fromEntries(
          Object.entries({
            ...candidate(newerCandidateId, NEWER_CANDIDATE_CREATED),
            conclusion: 'failure',
            html_url: runUrl(newerCandidateId),
            ...fields,
          }).filter(([key]) => key !== omittedField),
        );
        const response = JSON.stringify({
          workflow_runs: [{ ...candidate(), html_url: runUrl(CANDIDATE_RUN) }, incomplete],
        });
        const rejected = blocked({ ...fullProof(), [DISPATCH_LIST]: { stdout: response } }, label);
        expect(rejected.calls, label).toEqual([GATES_LOOKUP, DISPATCH_LIST]);
        expect(find({ ...sound(), [DISPATCH_LIST]: { stdout: response } }).proven, label).toBe('true');
      }
      const latestNarrowedId = newerCandidateId + 1;
      blocked(
        {
          ...fullProof(),
          [DISPATCH_LIST]: {
            stdout: runs([
              candidate(),
              { ...candidate(newerCandidateId, NEWER_CANDIDATE_CREATED), conclusion: 'failure' },
              candidate(latestNarrowedId, '2026-11-19T02:00:00Z'),
            ]),
          },
          ...artifactOf(latestNarrowedId, 9),
          [artifactZip(9)]: { stdout: recorded() },
        },
        'a later narrowed success does not supersede an intervening failed full run',
      );
      const supersedingFull = requireFull({
        ...fullProof(),
        [DISPATCH_LIST]: {
          stdout: runs([
            { ...candidate(OLDER_CANDIDATE_RUN, OLDER_CANDIDATE_CREATED), conclusion: 'failure' },
            candidate(),
          ]),
        },
      });
      expect(supersedingFull.status, supersedingFull.stderr).toBe(0);

      for (const [label, route, response] of [
        ['canonical workflow unreadable', GATES_LOOKUP, { exit: 1 }],
        ['wrong workflow path', GATES_LOOKUP, { stdout: gatesWorkflow('.github/workflows/zerops-stage.yml') }],
        ['malformed workflow metadata', GATES_LOOKUP, { stdout: '{' }],
        ['unreadable candidate runs', DISPATCH_LIST, { exit: 1 }],
        ['malformed candidate runs', DISPATCH_LIST, { stdout: '{' }],
        ['an unknown run', DISPATCH_LIST, { stdout: runs([]) }],
        ['a queued run', DISPATCH_LIST, { stdout: runs([{ ...candidate(), conclusion: null, status: 'queued' }]) }],
        ['unreadable artifact lookup', artifactList(CANDIDATE_RUN), { exit: 1 }],
        ['malformed artifact list', artifactList(CANDIDATE_RUN), { stdout: '{' }],
        ['no artifact', artifactList(CANDIDATE_RUN), { stdout: '{"artifacts":[]}' }],
        ['unreadable artifact archive', artifactZip(7), { exit: 1 }],
        ['not a zip archive', artifactZip(7), { stdout: 'not a zip' }],
        ['no comparison file', artifactZip(7), { stdout: zipOf('other.json', Buffer.from('{}')) }],
        ['malformed comparison', artifactZip(7), { stdout: zipOf(COMPARISON_FILE, Buffer.from('{')) }],
        [
          'incomplete comparison',
          artifactZip(7),
          { stdout: zipOf(COMPARISON_FILE, Buffer.from(JSON.stringify({ head: HEAD, mode: 'full' }))) },
        ],
        [
          'extra comparison document',
          artifactZip(7),
          {
            stdout: zipOf(
              COMPARISON_FILE,
              Buffer.from(`{}\n${JSON.stringify({ base: '', 'base-ref': BRANCH, head: HEAD, mode: 'full' })}`),
            ),
          },
        ],
      ] as const) {
        blocked({ ...fullProof(), [route]: response }, label);
      }
      expect(blocked(fullProof(), 'unset repository', { GITHUB_REPOSITORY: '' }).calls).toEqual([]);
      expect(blocked(fullProof(), 'invalid SHA', { RELEASE_SHA: '0'.repeat(40) }).calls).toEqual([]);
      expect(blocked(fullProof(), 'no release commit', { RELEASE_SHA: '' }).calls).toEqual([]);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }),
);
