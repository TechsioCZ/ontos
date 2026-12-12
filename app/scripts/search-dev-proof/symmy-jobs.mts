#!/usr/bin/env node
/**
 * The DEV proof that OntOS staff search finds Symmy Integration jobs (#1599) exactly as their read allows, the moment
 * Symmy admits them. Every check prints one table line (README.md).
 *
 *   node scripts/search-dev-proof/symmy-jobs.mts
 *
 * A run is Symmy connecting to the OntOS Demo company the way a tenant administrator sets it up on the Integrace card:
 * demo-owner creates a Symmy integration Principal and its tenant-managed API key through the Shell, and enables the
 * `productsBatch` route through `integration.symmy.manage-symmy-routes`; a refusal the routes panel resolves (the Symmy
 * executor's enrollment, the integration's workloads in the company) is resolved with the panel's own rules and the
 * route change repeated once. Symmy then posts one Product to `POST /api/symmy/v1/products/batch` with that key, and
 * the very next staff search (no polling) must find the job by its id and by its partner, for every account the
 * Shell's access explanation says holds `integration.symmy.import-job.read` in the company; every other account,
 * demo-norole and the other tenant get no hit, no count and no suggestion. Once the job has run (polled through
 * `GET /api/symmy/v1/jobs/{id}` with the same key) the search must still find it. The key is revoked at the end;
 * the Principal, its route and the job stay in OntOS Demo under the run word.
 * Credentials are read inside the run (`config.mts`) and never printed.
 */
import { NodeRuntime } from '@effect/platform-node';
import { Clock, Duration, Effect, Option, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { SymmyProductsBatchRequestSchema } from '../../apps/shell-super-app/api/symmy/products-batch-request-contract.ts';
import type { RegisterIntegrationWorkloadsPayload } from '../../apps/shell-super-app/shared/browser-api.ts';
import type { ShellClient, StaffSession } from '../search-local/session.mts';
import { ownerCallContext } from '../search-local/session.mts';
import { ManageSymmyRoutesPayloadSchema } from '../../verticals/symmy-integration/shared/actions/manage-symmy-routes.ts';
import { SymmyJobStatusResponseSchema } from '../../verticals/symmy-integration/shared/apis/symmy-job-status.ts';
import { executeManageSymmyRoutesWithAuthorization } from '../../verticals/symmy-integration/src/api/manage-symmy-routes-action-client.ts';
import {
  SYMMY_DEFAULT_RETENTION_DAYS,
  symmySubmitChange,
} from '../../verticals/symmy-integration/src/integration-routes/symmy-routes-model.ts';
import type { SymmyPrerequisite } from '../../verticals/symmy-integration/src/integration-routes/symmy-routes-model.ts';
import { PROOF_ACCOUNT_KEYS } from './config.mts';
import type { ProofAccountKey } from './config.mts';
import { decodeAnswer, exchange, problemOf, statusField } from './http.mts';
import { check, record } from './report.mts';
import { newId, proofRun, proofServices, required, settleProof, visibility } from './search-everything.mts';
import type { HitMatch, ProofRun } from './search-everything.mts';
import { explainListAccess } from './staff.mts';

const SEED = 'seed';
const ENABLE_ROUTE = 'enable the productsBatch route';
const JOB_RESOURCE = 'integration.symmy.import-job';
const JOB_READ = 'integration.symmy.import-job.read';
const SYMMY_REST = '/api/symmy/v1';
const TERMINAL: ReadonlySet<string> = new Set([
  'completed_all',
  'completed_partial',
  'completed_none',
  'indeterminate',
  'blocked',
]);
const JOB_RUN_TIMEOUT = Duration.minutes(3);

const JobIdSchema = SymmyJobStatusResponseSchema.members[0].fields.jobId;
const AcceptedSchema = Schema.Struct({ jobId: JobIdSchema, status: Schema.Literal('queued') });
const JobSchema = Schema.Struct({ jobId: JobIdSchema, status: Schema.String });

class SymmyProofStepFailed extends Schema.TaggedError<SymmyProofStepFailed>()('SymmyProofStepFailed', {
  message: Schema.String,
}) {}
const ProblemFactsSchema = Schema.Struct({
  _tag: Schema.String,
  code: Schema.optionalKey(Schema.String),
  refusals: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        code: Schema.String,
        detail: Schema.optionalKey(Schema.String),
        workloads: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  ),
});
/**
 * A failed step's problem by its tag, code and refusal codes with the workloads they name; only an inactive module's
 * refusal shows its detail (it names the module).
 */
const problemFacts = (cause: unknown) =>
  Option.match(Schema.decodeUnknownOption(ProblemFactsSchema)(cause), {
    onNone: () => ({ reason: 'failed' }),
    onSome: ({ _tag, code, refusals }) => ({
      reason: code === undefined ? _tag : `${_tag} ${code}`,
      refusals: (refusals ?? [])
        .map(({ code: refusal, detail, workloads }) => {
          if (refusal === 'module_not_active') {
            return `${refusal}(${detail ?? ''})`;
          }
          return workloads === undefined ? refusal : `${refusal}[${workloads.join(' ')}]`;
        })
        .join(', '),
    }),
  });
/** Records a step that did not go through, with its problem facts, and ends the run there. */
const orStepFailed =
  (step: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((cause) =>
        record(check(SEED, step, 'FAIL', { expected: 'it went through', fields: problemFacts(cause) })),
      ),
      Effect.mapError((cause) => new SymmyProofStepFailed({ message: `${step}: ${problemFacts(cause).reason}` })),
    );

/** The Symmy integration Principal and its tenant-managed key, as the Shell's Integrace card creates them. */
const createPartner = (identity: ShellClient['identity'], word: string) =>
  Effect.gen(function* partner() {
    const created = yield* identity
      .createNonHumanPrincipal({
        headers: { 'idempotency-key': `${word}-principal` },
        payload: { displayName: `Symmy proof ${word}`, integrationKind: 'symmy', kind: 'integration' },
      })
      .pipe(orStepFailed('create the Symmy integration Principal'));
    const principalId = yield* required(Option.fromUndefinedOr(created.principalId), 'the Principal id');
    const issued = yield* identity
      .issueManagedApiKey({
        headers: { 'idempotency-key': `${word}-key` },
        payload: { name: word.slice(0, 32), principalId, scope: 'tenant-managed' },
      })
      .pipe(orStepFailed('issue the Symmy API key'));
    const secret = yield* required(
      'secret' in issued ? Option.some(issued.secret) : Option.none(),
      'a generated API key secret',
    );
    yield* record(
      check(SEED, `create Symmy integration "${word}" with its API key`, 'PASS', { fields: { principalId } }),
    );
    const revoke = identity
      .setManagedApiKeyStatus({
        headers: { 'idempotency-key': `${word}-key-revoke` },
        payload: {
          authBindingId: issued.authBindingId,
          expectedStatus: 'active',
          newStatus: 'revoked',
          principalId,
          reason: `Symmy search proof ${word} is done`,
          scope: 'tenant-managed',
        },
      })
      .pipe(
        Effect.matchEffect({
          onFailure: () => record(check(SEED, 'revoke the Symmy API key', 'FAIL', { expected: 'revoked' })),
          onSuccess: () => record(check(SEED, 'revoke the Symmy API key', 'PASS')),
        }),
      );
    return { principalId, revoke, secret };
  });

/** One Core identity write the routes panel asks the administrator to confirm, made through the Shell. */
const fulfil = (
  identity: ShellClient['identity'],
  principalId: RegisterIntegrationWorkloadsPayload['principalId'],
  word: string,
  prerequisite: SymmyPrerequisite,
) =>
  prerequisite.kind === 'enrollExecutor'
    ? identity
        .changeSystemWorkloadEnrollment({
          headers: { 'idempotency-key': `${word}-executor` },
          payload: {
            _tag: 'ENROLL',
            moduleKey: prerequisite.moduleKey,
            reason: `Symmy search proof ${word}: the Symmy executor runs admitted jobs`,
            workloadKey: prerequisite.workloadKey,
          },
        })
        .pipe(
          Effect.map((enrolled) => `${prerequisite.workloadKey} ${enrolled._tag}`),
          orStepFailed('enroll the Symmy executor'),
        )
    : identity
        .registerIntegrationWorkloads({
          headers: { 'idempotency-key': `${word}-workloads` },
          payload: { principalId, workloadKeys: prerequisite.workloadKeys },
        })
        .pipe(
          Effect.map(({ workloads }) => workloads.map((w) => `${w.workloadKey} ${w.outcome}`).join(', ')),
          orStepFailed('register the Symmy integration workloads'),
        );

/** Enables `productsBatch` for the partner in the company, resolving what the panel resolves, then once more. */
const enableProductsRoute = (
  session: StaffSession,
  principalId: RegisterIntegrationWorkloadsPayload['principalId'],
  word: string,
) =>
  Effect.gen(function* enable() {
    const payload = yield* Schema.decodeUnknownEffect(ManageSymmyRoutesPayloadSchema)({
      changes: [
        {
          kind: 'enable',
          routeKey: 'productsBatch',
          settings: {
            retentionDays: SYMMY_DEFAULT_RETENTION_DAYS,
            source: { issuerId: 'symmy-search-proof', sourceNamespace: `proof-${word}` },
          },
        },
      ],
      integrationPrincipalId: principalId,
      reason: `Symmy search proof ${word}`,
    }).pipe(orStepFailed('decode the route change'));
    const submit = (attempt: string) =>
      Effect.gen(function* submitOnce() {
        const context = yield* ownerCallContext(session, SEED, 'manage Symmy routes', 'symmy-integration');
        const idempotencyKey = `${word}-routes-${attempt}`;
        return yield* symmySubmitChange(
          executeManageSymmyRoutesWithAuthorization(payload, Redacted.value(context.credential), yield* newId, {
            baseUrl: context.baseUrl,
            compositionRevision: context.compositionRevision,
            idempotencyKey,
          }),
        );
      }).pipe(orStepFailed(ENABLE_ROUTE));
    const first = yield* submit('first');
    if (first.kind === 'confirm') {
      for (const prerequisite of first.prerequisites) {
        const outcome = yield* fulfil(session.client.identity, principalId, word, prerequisite);
        yield* record(check(SEED, `confirm ${prerequisite.kind}`, 'PASS', { fields: { outcome } }));
      }
      const second = yield* submit('confirmed');
      if (second.kind === 'confirm') {
        yield* record(
          check(SEED, ENABLE_ROUTE, 'FAIL', {
            expected: 'enabled once its prerequisites were written',
            fields: { stillNeeds: second.prerequisites.map(({ kind }) => kind).join(',') },
          }),
        );
        return yield* new SymmyProofStepFailed({ message: 'the route change was refused after its prerequisites' });
      }
    }
    return yield* record(check(SEED, ENABLE_ROUTE, 'PASS'));
  });

/** One call of Symmy's REST ingress with the partner's API key. */
const symmyCall = (origin: string, apiKey: Redacted.Redacted, request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* call() {
    const client = yield* HttpClient.HttpClient;
    return yield* exchange(
      client,
      request.pipe(
        HttpClientRequest.prependUrl(origin),
        HttpClientRequest.setHeaders({ accept: 'application/json', 'x-api-key': Redacted.value(apiKey) }),
      ),
    );
  });

/** Polls the job through Symmy's job route until it is terminal or the run's patience ends. */
const awaitJob = (origin: string, apiKey: Redacted.Redacted, jobId: string) =>
  Effect.gen(function* poll() {
    const started = yield* Clock.currentTimeMillis;
    let last = { httpStatus: 0, status: 'unknown' };
    while ((yield* Clock.currentTimeMillis) - started < Duration.toMillis(JOB_RUN_TIMEOUT)) {
      const answer = yield* symmyCall(origin, apiKey, HttpClientRequest.get(`${SYMMY_REST}/jobs/${jobId}`));
      const job = decodeAnswer(JobSchema, answer);
      last = {
        httpStatus: answer.status ?? 0,
        status: Option.match(job, { onNone: () => problemOf(answer), onSome: ({ status }) => status }),
      };
      if (Option.exists(job, ({ status }) => TERMINAL.has(status))) {
        break;
      }
      yield* Effect.sleep(Duration.seconds(2));
    }
    const elapsedMs = (yield* Clock.currentTimeMillis) - started;
    const terminal = TERMINAL.has(last.status);
    yield* record(
      check(SEED, 'the Symmy job runs to a terminal state', terminal ? 'PASS' : 'FAIL', {
        expected: `a terminal job state within ${Duration.format(JOB_RUN_TIMEOUT)}`,
        fields: { elapsedMs, status: last.status },
        httpStatus: last.httpStatus,
      }),
    );
    return last.status;
  });

const symmyJobProof = ({ config, fallback, session, signed, word }: ProofRun) =>
  Effect.gen(function* symmyJobs() {
    const owner = yield* required(Option.fromUndefinedOr(signed.owner), 'demo-owner signed in');
    const runWord = word('symmy');
    const partner = yield* createPartner(session.client.identity, runWord);
    yield* Effect.gen(function* withKey() {
      yield* enableProductsRoute(session, partner.principalId, runWord);
      const body = yield* Schema.decodeUnknownEffect(SymmyProductsBatchRequestSchema)({
        products: [{ name: `Proof ${runWord}`, sku: runWord, variants: [{ sku: `${runWord}-1` }] }],
      }).pipe(orStepFailed('decode the products batch'));
      const encoded = yield* Schema.encodeEffect(SymmyProductsBatchRequestSchema)(body).pipe(
        orStepFailed('encode the products batch'),
      );
      const admitted = yield* symmyCall(
        session.shellOrigin,
        partner.secret,
        HttpClientRequest.post(`${SYMMY_REST}/products/batch`).pipe(
          HttpClientRequest.setHeader('idempotency-key', `${runWord}-products`),
          HttpClientRequest.bodyJsonUnsafe(encoded),
        ),
      );
      const accepted = decodeAnswer(AcceptedSchema, admitted);
      yield* record(
        check(
          SEED,
          'Symmy admits a products batch job with its API key',
          admitted.status === 202 && Option.isSome(accepted) ? 'PASS' : 'FAIL',
          {
            expected: 'HTTP 202 and a queued job',
            fields: {
              jobId: Option.match(accepted, { onNone: () => problemOf(admitted), onSome: ({ jobId }) => jobId }),
            },
            ...statusField(admitted),
          },
        ),
      );
      const { jobId } = yield* required(accepted, 'an admitted Symmy job');

      // Who may read the job: the Shell's own explanation, never a guess from role names.
      const oracle = yield* explainListAccess(config, owner, [{ resourceId: jobId, resourceType: JOB_RESOURCE }]);
      const visibleTo = new Set<ProofAccountKey>(
        PROOF_ACCOUNT_KEYS.filter(
          (key) => key !== 'norole' && key !== 'otherTenant' && oracle.get(key)?.get(JOB_READ) === true,
        ),
      );
      yield* record(
        check(SEED, `${JOB_READ} holders`, visibleTo.size > 0 ? 'PASS' : 'FAIL', {
          expected: 'at least one Demo account explained ALLOWED',
          fields: { visibleTo: [...visibleTo].join(',') },
        }),
      );
      const isJob: HitMatch = (_, id) => id === jobId;
      // The entry is written in the admission's own transaction: the very next search must find it.
      yield* visibility(signed, fallback, 'Symmy job by id, at once', jobId, isJob, visibleTo, jobId);
      yield* visibility(
        signed,
        fallback,
        'Symmy job by partner',
        partner.principalId,
        isJob,
        visibleTo,
        partner.principalId,
      );

      const status = yield* awaitJob(session.shellOrigin, partner.secret, jobId);
      yield* visibility(signed, fallback, `Symmy job after it ran (${status})`, jobId, isJob, visibleTo, jobId);
    }).pipe(Effect.ensuring(partner.revoke));
  });

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  NodeRuntime.runMain(settleProof(proofRun.pipe(Effect.flatMap(symmyJobProof))).pipe(Effect.provide(proofServices)));
}
