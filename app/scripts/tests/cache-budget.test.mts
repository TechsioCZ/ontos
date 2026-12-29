import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'yaml';

/**
 * The repository's Actions cache holds 10 GiB. On 2026-11-15 the gates' unit output cache wrote a full 1.7 GiB set on
 * every pull request run (keyed by merge sha, run id and attempt) and evicted the stage deploy's unit caches, so the
 * next deploy rebuilt all 28 units. A cache key names what decides the cache's content, never the commit or the run.
 */
const APP = path.resolve(import.meta.dirname, '../..');
const REPOSITORY = path.resolve(APP, '..');
const PER_RUN =
  /github\.(?:sha|run_id|run_attempt|event\.pull_request\.head\.sha)|\$\{?GITHUB_(?:SHA|RUN_ID|RUN_ATTEMPT)\b|\.github\/workflows\//u;
const CACHE_ACTION = /^actions\/cache(?:\/restore|\/save)?@/u;

/**
 * The caches whose content is the commit or the run itself, so their key must name it. Every other key fails on any
 * per-commit or per-run part.
 */
const PER_RUN_ALLOWED = new Map([
  // Saved only by demo trunk runs after the typecheck row passed: the incremental tsrs state of that commit, restored by
  // prefix on the trunk.
  ['tsrs-', 'the tsrs incremental build of one demo trunk commit, saved by trunk runs only'],
]);

const StepSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))),
});
type Step = typeof StepSchema.Type;
const WorkflowSchema = Schema.Struct({
  jobs: Schema.Record(Schema.String, Schema.Struct({ steps: Schema.optional(Schema.Array(StepSchema)) })),
});
const ActionSchema = Schema.Struct({ runs: Schema.Struct({ steps: Schema.Array(StepSchema) }) });

interface CacheStep {
  readonly job: string;
  readonly key: string;
  readonly label: string;
  readonly save: boolean;
  readonly step: Step;
}

/** A key's text with every `steps.<id>.outputs.*` it reads replaced by what that step computes it from. */
const resolveKey = (key: string, steps: readonly Step[], installApp: readonly Step[]): string =>
  key.replaceAll(
    /\$\{\{\s*steps\.(?<id>[\w-]+)\.outputs\.(?<output>[\w-]+)\s*\}\}/gu,
    (whole, id: string, output: string) => {
      const source = steps.find((candidate) => candidate.id === id);
      if (source === undefined) {
        return whole;
      }
      if (CACHE_ACTION.test(source.uses ?? '')) {
        return resolveKey(String(source.with?.['key'] ?? ''), steps, installApp);
      }
      // The install action names the TS-Go cache in its own `typescript-build` step.
      if (source.uses === './.github/actions/install-app' && output === 'typescript-build-key') {
        return installApp.find((candidate) => candidate.id === 'typescript-build')?.run ?? whole;
      }
      return source.run ?? whole;
    },
  );

const cacheSteps = Effect.gen(function* readCacheSteps() {
  const fs = yield* FileSystem.FileSystem;
  const found: CacheStep[] = [];
  const installApp = (yield* Schema.decodeUnknownEffect(ActionSchema)(
    parse(yield* fs.readFileString(path.join(REPOSITORY, '.github/actions/install-app/action.yml'))),
  )).runs.steps;
  const sources = [
    ...(yield* fs.readDirectory(path.join(REPOSITORY, '.github/workflows')))
      .filter((name) => name.endsWith('.yml'))
      .map((name) => `.github/workflows/${name}`),
    ...(yield* fs.readDirectory(path.join(REPOSITORY, '.github/actions'))).map(
      (name) => `.github/actions/${name}/action.yml`,
    ),
  ].toSorted();
  for (const source of sources) {
    const document: unknown = parse(yield* fs.readFileString(path.join(REPOSITORY, source)));
    const jobs = source.endsWith('action.yml')
      ? [
          [
            path.basename(path.dirname(source)),
            (yield* Schema.decodeUnknownEffect(ActionSchema)(document)).runs.steps,
          ] as const,
        ]
      : Object.entries((yield* Schema.decodeUnknownEffect(WorkflowSchema)(document)).jobs).map(
          ([job, { steps }]) => [job, steps ?? []] as const,
        );
    for (const [job, steps] of jobs) {
      const owner = `${path.basename(source)} ${job}`;
      for (const step of steps.filter(({ uses }) => CACHE_ACTION.test(uses ?? ''))) {
        const raw = [step.with?.['key'], step.with?.['restore-keys']].map((value) => String(value ?? '')).join('\n');
        found.push({
          job: owner,
          key: resolveKey(raw, steps, installApp),
          label: `${owner} › ${step.name ?? step.uses ?? ''}`,
          save: (step.uses ?? '').startsWith('actions/cache/save@'),
          step,
        });
      }
    }
  }
  return found;
});

const allowedFor = (key: string) => [...PER_RUN_ALLOWED.keys()].find((prefix) => key.includes(prefix));

it.layer(NodeServices.layer)((suite) => {
  suite.effect('names no cache by commit, run or workflow file unless its content is that commit or run', () =>
    Effect.gen(function* perRunKeys() {
      const steps = yield* cacheSteps;
      expect(steps.length).toBeGreaterThan(10);
      const offenders = steps
        .filter(({ key }) => PER_RUN.test(key) && allowedFor(key) === undefined)
        .map(({ key, label }) => `${label}: ${key}`);
      expect(offenders).toEqual([]);
      // Every allow-list entry still names a real cache, so the list cannot outlive what it excuses.
      for (const prefix of PER_RUN_ALLOWED.keys()) {
        expect(
          steps.some(({ key }) => key.includes(prefix)),
          prefix,
        ).toBe(true);
      }
    }),
  );

  suite.effect('saves a content-keyed cache only when the run did not restore that exact entry', () =>
    Effect.gen(function* savesOnlyNew() {
      const saves = (yield* cacheSteps).filter(({ key, save }) => save && allowedFor(key) === undefined);
      const always = saves.filter(({ step }) => !/cache-hit != 'true'/u.test(step.if ?? ''));
      // The trunk-only tsrs save is allow-listed above; every other save skips an exact hit.
      expect(always.map(({ label }) => label)).toEqual([]);
    }),
  );
});

/**
 * The only conditions a content-keyed save may have: its exact entry was not restored, and its key was named. Anything
 * else (for example "only when something was built") leaves a cache restored through a prefix without an entry under
 * its own name, so it depends on the fallback forever (run 43725413089: six stage shards reused and saved nothing).
 */
const SAVE_CLAUSE = /^steps\.[\w-]+\.outputs\.(?:cache-hit != 'true'|key != '')$/u;
/**
 * The one other clause, on the pnpm store save alone: a job that used its restored installed workspace restored no
 * store and installed nothing, so it has no store to save. A lockfile change misses that workspace (its key holds the
 * lockfile), so the trunk job that installs it saves the store under its exact key.
 */
const STORE_REQUIRED = "steps.restored.outputs.usable != 'true'";
// The checkout proof provisions a browser in only the tooling shard that collects it. Its cache save must
// follow exactly the restore's selection, not an extra condition on what that shard happened to build.
const CHECKOUT_REQUIRED = "steps.checkout-browser.outputs.required == 'true'";

const clauses = (step: CacheStep | undefined) => step?.step.if?.split('&&').map((clause) => clause.trim()) ?? [];
const primaryKeyOf = (id: string) => `\${{ steps.${id}.outputs.cache-primary-key }}`;

it.layer(NodeServices.layer)((suite) => {
  suite.effect('makes every content-keyed save depend only on its exact entry not being restored', () =>
    Effect.gen(function* saveClauses() {
      const steps = yield* cacheSteps;
      const saves = steps.filter(({ key, save }) => save && allowedFor(key) === undefined);
      const checkout = steps.filter(({ job }) => job === 'ultramodern-workspace-gates.yml workspace-gate');
      const restores = checkout.filter(
        ({ step }) => step.id === 'checkout-chromium-cache' && (step.uses ?? '').startsWith('actions/cache/restore@'),
      );
      const writes = checkout.filter(
        ({ save, step }) => save && step.with?.['key'] === primaryKeyOf('checkout-chromium-cache'),
      );
      expect(restores).toHaveLength(1);
      expect(writes).toHaveLength(1);
      expect(clauses(restores[0])).toEqual([CHECKOUT_REQUIRED]);
      expect(
        clauses(writes[0])
          .filter((clause) => clause.includes('steps.'))
          .toSorted(),
      ).toEqual([CHECKOUT_REQUIRED, "steps.checkout-chromium-cache.outputs.cache-hit != 'true'"]);
      const store = saves.find(
        ({ job, step }) => job === 'action.yml install-app' && step.with?.['key'] === primaryKeyOf('restore'),
      );
      const offenders = saves.flatMap(({ label, step }) =>
        (step.if ?? '')
          .split('&&')
          .map((clause) => clause.trim())
          // Which runs may write (an input, the ref) is policy; what a step produced may only be the exact hit and key.
          .filter((clause) => clause.includes('steps.') && !SAVE_CLAUSE.test(clause))
          .filter((clause) => !(step === store?.step && clause === STORE_REQUIRED))
          .filter((clause) => !(step === writes[0]?.step && clause === CHECKOUT_REQUIRED))
          .map((clause) => `${label}: ${clause}`),
      );
      expect(offenders).toEqual([]);
    }),
  );
});
