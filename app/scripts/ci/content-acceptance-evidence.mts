/*
 * The evidence record of one D23 Content acceptance run (#1462), generated from the Rstest JSON report that
 * run-content-acceptance.sh collected. Every case of the acceptance matrix is in it: an executed one is PASS only when
 * its cases all ran and passed, and one this suite cannot execute is listed with the reason, never left out.
 */
import { Config, Console, DateTime, Effect, FileSystem, Option, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import { runQualityCli } from '../quality-cli-lifecycle.mts';
import { coreMediaEvidence, origin, readRuns } from './core-media-evidence.mts';
import type { RunInput } from './core-media-evidence.mts';

/** A case of the matrix and how its Rstest case name begins. */
const EXECUTED_CASES = [
  { caseId: 'C4-01', name: 'C4-01 ' },
  { caseId: 'C4-02', name: 'C4-02 ' },
  { caseId: 'C4-03', name: 'C4-03 ' },
  { caseId: 'C4-03 (Storefront targets)', name: 'C4-03s ' },
  { caseId: 'C4-04', name: 'C4-04 ' },
  { caseId: 'C4-05', name: 'C4-05 and 1452-R4 ' },
  { caseId: 'C4-06 (D23 bindings)', name: 'C4-06 ' },
  { caseId: 'C4-07', name: 'C4-07 ' },
  { caseId: 'C4-08 (a)', name: 'C4-08a ' },
  { caseId: 'C4-08 (b)', name: 'C4-08b ' },
  { caseId: 'C4-08 (c), against an object store emulator', name: 'C4-08c ' },
  { caseId: 'C4-09', name: 'C4-09 ' },
  { caseId: '#2293 public media id and anonymous image bytes, against an object store emulator', name: '#2293 ' },
  { caseId: 'C4-10 and C4-11 (D23 share)', name: 'C4-10 and C4-11 ' },
  { caseId: 'Published clients', name: 'Published clients: ' },
  { caseId: 'Content read unavailable', name: 'Outage: ' },
] as const;

const NOT_EXECUTED_CASES = [
  { caseId: 'C4-06 (filtered customer result)', reason: 'D24 #1422', status: 'BLOCKED_UPSTREAM' },
  {
    caseId: 'C4-08 (c), against a real object store provider',
    reason: 'No real provider is configured; the executed case uses an S3-compatible emulator',
    status: 'NOT_RUN',
  },
  { caseId: 'C4-08 (d)', reason: 'D25 #1574/#1577 own public delivery', status: 'NOT_RUN' },
  {
    caseId: 'C4-11 (product price and availability)',
    reason: 'D24 #1422, Pricing #895, Availability #874',
    status: 'BLOCKED_UPSTREAM',
  },
  {
    caseId: 'C4-12',
    reason: 'A written handoff, not a run: docs/architecture/CONTENT_HANDOFF.md',
    status: 'NOT_RUN',
  },
] as const;

const VerdictSchema = Schema.Literals(['PASS', 'FAIL', 'NOT VERIFIED']);
type Verdict = typeof VerdictSchema.Type;
const [PASS, FAIL, NOT_VERIFIED] = VerdictSchema.literals;

const verdictOf = (failed: boolean, passed: boolean): Verdict => {
  if (failed) {
    return FAIL;
  }
  return passed ? PASS : NOT_VERIFIED;
};

/** The commit a run records, and the commit each compiled server it ran says it was built from. */
interface Builds {
  readonly commit: string;
  readonly compiledServers: readonly { readonly sourceRevision: string | null }[];
}

export const contentAcceptanceEvidence = (runs: readonly RunInput[], { commit, compiledServers }: Builds) => {
  const evidence = coreMediaEvidence(runs);
  const tests = evidence.runs.flatMap((run) => run.files.flatMap((file) => file.tests));
  const executed = EXECUTED_CASES.map(({ caseId, name }) => {
    const cases = tests.filter(({ fullName }) => fullName.includes(name));
    const status = verdictOf(
      cases.some(({ result }) => result === 'fail'),
      cases.length > 0 && cases.every(({ result }) => result === 'pass'),
    );
    return { caseId, status, tests: cases };
  });
  // A server of another or unreadable revision proves nothing about the recorded commit.
  const builtFromCommit =
    compiledServers.length > 0 && compiledServers.every(({ sourceRevision }) => sourceRevision === commit);
  const status = verdictOf(
    evidence.status === FAIL || executed.some((entry) => entry.status === FAIL),
    builtFromCommit && evidence.status === PASS && executed.every((entry) => entry.status === PASS),
  );
  return { cases: [...executed, ...NOT_EXECUTED_CASES], status, totals: evidence.totals };
};

const BuildSchema = Schema.fromJsonString(
  Schema.Struct({ deliveryUnit: Schema.Struct({ buildMarker: Schema.String, sourceRevision: Schema.String }) }),
);

/** The commit each compiled server of the run was built from, as the build itself recorded it. */
const builtFrom = Effect.gen(function* readBuilds() {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.forEach(['verticals/content', 'verticals/privacy', 'verticals/storefront-registry'], (unit) =>
    fs.readFileString(`${unit}/.output/ultramodern-build.json`).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(BuildSchema)),
      Effect.map(({ deliveryUnit }) => ({ unit, ...deliveryUnit })),
      Effect.option,
      Effect.map(Option.getOrElse(() => ({ buildMarker: null, sourceRevision: null, unit }))),
    ),
  );
});

class ContentAcceptanceIncomplete extends Schema.TaggedError<ContentAcceptanceIncomplete>()(
  'ContentAcceptanceIncomplete',
  { reason: Schema.String },
) {}

const cli = Command.make(
  'content-acceptance-evidence',
  { commit: Flag.String('commit'), output: Flag.String('output'), runs: Flag.String('runs') },
  ({ commit, output, runs }) =>
    Effect.gen(function* writeEvidence() {
      const fs = yield* FileSystem.FileSystem;
      const compiledServers = yield* builtFrom;
      const evidence = contentAcceptanceEvidence(yield* readRuns(runs), { commit, compiledServers });
      const record = {
        commit,
        compiledServers,
        environment: {
          fixtures:
            'Tenants, Principals, bindings, module credentials, grants and module states are seeded; Storefront registrations are written through the Storefront Registry’s own database routines, which serves no Action route; the Application Composition is sealed from the published deployment documents; the one Outbox consumer is the suite’s reference consumer.',
          node: yield* Config.String('CONTENT_ACCEPTANCE_NODE_VERSION').pipe(Config.withDefault('unrecorded')),
          objectStore: `S3-compatible EMULATOR, not Cloudflare R2 and no real provider: ${yield* Config.String(
            'ONTOS_CI_MINIO_IMAGE',
          ).pipe(Config.withDefault('unrecorded'))}`,
          real: 'Built Content, Privacy and Storefront Registry servers; the Shell’s production runtime, bundled into its test fixture process (not the deployed Shell artifact), issuing every assertion (the storefront client’s through the Commerce Storefront API edge relay, performed by the suite because no edge route to Content exists), delegating to Content’s module credential and serving Core Media’s upload, download and current-asset routes; PostgreSQL; SpiceDB; Core’s Outbox worker entry.',
          requiredRun: 'No case skips: one the run cannot execute fails.',
        },
        generatedAt: DateTime.formatIso(yield* DateTime.now),
        origin: yield* origin,
        schema: 'ontos.content.acceptance-evidence/v1',
        ...evidence,
      };
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(record);
      yield* fs.writeFileString(output, `${encoded}\n`);
      for (const entry of evidence.cases) {
        yield* Console.log(`${entry.status}: ${entry.caseId}`);
      }
      return yield* evidence.status === PASS
        ? Effect.void
        : Effect.fail(new ContentAcceptanceIncomplete({ reason: `The Content acceptance is ${evidence.status}` }));
    }),
);

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  runQualityCli(Command.run(cli, { version: '1.0.0' }));
}
