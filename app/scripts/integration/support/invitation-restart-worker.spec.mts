import { createHash } from 'node:crypto';

import {
  attachInvitationOwnerReads,
  INVITATION_OWNER_FICTIONS,
  InvitationOwnerAttachmentSchema,
} from '@app/commerce-customer-context/testing/invitation-communications';
import {
  approvedMessageTypes,
  makeRuntimeDatabase,
  makeSourceOwnerWorld,
  nativePlatform,
  standInDatabaseClock,
} from '@app/communications/testing/source-owner-world';
import { Config, Effect, FileSystem, Layer, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../database/identity-enrollment.ts';
import { makeDatabaseIdentityEnrollmentLive } from '../../../packages/core-runtime/src/db/database-identities.ts';
import { privacyOwnerDouble } from '../../../verticals/communications/tests/support/counterparty-invitation-owner-double.ts';
import {
  providerAnswering,
  resendAdapter,
  senderOf,
  sentText,
  variablesOf,
} from '../../../verticals/communications/tests/support/resend-adapter-world.ts';
import type { ProviderSide } from '../../../verticals/communications/tests/support/resend-adapter-world.ts';

/**
 * [#1680 restart] The body of one handoff worker process that holds nothing of the process that queued the messages: it
 * composes the invitation owner's Reads, Communications and the Messaging Adapter from the database and what a deployment
 * is configured with, then runs the REAL pre-handoff step of each named intent. `DIE_MID_CALL` kills this process with
 * the provider request already received and no answer stored. It records what happened as JSON lines for its parent and
 * writes no secret: a proof appears only as its digest.
 */

export const RESTART_INPUT_VARIABLE = 'INVITATION_RESTART_INPUT';

const IntentIdSchema = Schema.String.pipe(Schema.brand('RestartIntentId'), Schema.decodeTo(Schema.String));
const InputSchema = Schema.fromJsonString(
  Schema.Struct({
    observations: Schema.String,
    owner: InvitationOwnerAttachmentSchema,
    steps: Schema.Array(
      Schema.Struct({ intentId: IntentIdSchema, provider: Schema.Literals(['ACCEPT', 'DIE_MID_CALL']) }),
    ),
  }),
);
const SentSchema = Schema.fromJsonString(Schema.Struct({ text: Schema.String, to: Schema.Array(Schema.String) }));
const encodeLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const noPortalAuth = () => Effect.fail({ status: 503 });

const proofDigestIn = (text: string) => {
  const [, after = ''] = text.split(INVITATION_OWNER_FICTIONS.claimLinkBase);
  const [proof = ''] = after.split(/\s/u);
  return createHash('sha256').update(proof).digest('hex');
};

const work = Effect.fn('InvitationRestartWorker.work')(function* restartedWorker() {
  const files = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const inputPath = yield* Config.schema(Schema.NonEmptyString, RESTART_INPUT_VARIABLE);
  const input = yield* Schema.decodeUnknownEffect(InputSchema)(yield* files.readFileString(inputPath));
  const observe = (line: Readonly<Record<string, string>>) =>
    files.writeFileString(input.observations, `${encodeLine(line)}\n`, { flag: 'a' }).pipe(Effect.orDie);
  yield* Effect.logInfo('invitation-restart-worker-started');

  const owner = yield* attachInvitationOwnerReads(input.owner);
  const communications = yield* makeSourceOwnerWorld(yield* makeRuntimeDatabase(), {
    languages: [],
    privacyOwner: privacyOwnerDouble().transport,
    revisionOf: () => Option.none(),
    tenantId: input.owner.tenantId,
    types: approvedMessageTypes,
  });
  const intake = communications.intakeOnProduction({
    invitation: owner.transports.assessment,
    invitationRelease: owner.transports.release,
    portalAuth: noPortalAuth,
    portalAuthRelease: noPortalAuth,
  });

  for (const { intentId, provider } of input.steps) {
    const accept = providerAnswering(200, { id: 'provider-message-restarted' });
    const side: ProviderSide = (request) =>
      Schema.decodeUnknownEffect(SentSchema)(sentText(request)).pipe(
        Effect.orDie,
        Effect.flatMap(({ text, to }) =>
          observe({
            event: 'provider-request',
            idempotencyKey: request.headers['idempotency-key'] ?? '',
            intentId,
            pid: String(process.pid),
            proofDigest: proofDigestIn(text),
            to: to.join(','),
          }),
        ),
        // The process ends here, as a killed worker does: nothing after the request is ever run. The signal comes from
        // outside, because the test runner intercepts `process.kill` of its own worker, and it takes the runner's main
        // process too, which would otherwise silently start a replacement worker.
        Effect.andThen(
          provider === 'DIE_MID_CALL'
            ? spawner
                .exitCode(ChildProcess.make('kill', ['-KILL', String(process.ppid), String(process.pid)]))
                .pipe(Effect.orDie, Effect.andThen(Effect.never))
            : accept(request),
        ),
      );
    const adapter = resendAdapter(side);
    const kind = yield* intake
      .step({ layer: adapter.deployed(variablesOf(senderOf(input.owner.tenantId))) }, intentId)
      .pipe(
        Effect.match({
          onFailure: (failure) => `FAILED:${failure._tag}`,
          onSuccess: (result) => (result.kind === 'SKIPPED' ? `SKIPPED:${result.reason}` : result.kind),
        }),
      );
    yield* observe({ event: 'step', intentId, kind, pid: String(process.pid) });
  }
  return { asked: input.steps.length };
});

it.layer(
  Layer.mergeAll(
    nativePlatform,
    standInDatabaseClock,
    makeDatabaseIdentityEnrollmentLive(APP_DATABASE_IDENTITY_ENROLLMENT),
  ),
  { excludeTestServices: true },
)('one restarted invitation handoff worker', (suite) => {
  suite.effect('runs the steps it was given', () =>
    work().pipe(Effect.tap(({ asked }) => Effect.sync(() => expect(asked).toBeGreaterThan(0)))),
  );
});
