import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { shellGatewayBaseUrlConfig } from '@app/shared-contracts/shell-gateway-url';
import { and, eq, gt, sql } from 'drizzle-orm';
import { Config, Context, Duration, Effect, Layer, Option, Redacted, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { executeAdmitOwnerRefreshWithAuthorization } from '../api/admit-owner-refresh-action-client.ts';
import { refreshSchedules } from '../database/schema.ts';
import { PublicationTenantIdSchema } from '../domain/identifiers.ts';
import type { PublicationTargetId } from '../domain/identifiers.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import type { LifecycleTransaction } from '../lifecycle/transaction.ts';
import { ownerReadsWorkload } from '../owners/workload.ts';
import { recordControllerOf } from './record-controller.ts';
import { SystemActionUnavailable } from './system-action-errors.ts';

/*
 * Who admits a refresh whose build asks owners (#1722, #1738). The Shell delegates the builder only for work an
 * integration Principal admitted, so the scheduler calls this module's own `admit-owner-refresh` Action as the Tenant's
 * enrolled integration, through the Shell, in the target's selling legal entity; a sitemap, which has none, in the
 * Tenant's stated record Controller. A request announced by anything else
 * is not built: it brings the target forward and the scheduler admits it. `ONTOS_CHANNEL_PUBLICATION_INTEGRATION_CREDENTIALS`
 * is a JSON array `[{ tenantId, apiKey }]`; a Tenant without exactly one valid entry has no admission.
 */

export const OWNER_CREDENTIALS_VARIABLE = 'ONTOS_CHANNEL_PUBLICATION_INTEGRATION_CREDENTIALS';
const APP_ID = 'channel-publication';
const ADMISSION_TIMEOUT = Duration.seconds(30);

export interface OwnerAdmissionRun {
  readonly compositionRevision: string;
  readonly idempotencyKey: string;
  /** The target's selling legal entity; a sitemap target has none. */
  readonly sellingLegalEntityId: string | undefined;
  /** Admits a check of what the target's owners say changed, not a build. */
  readonly signalsOnly?: true;
  readonly tenantId: string;
}

export interface OwnerAdmissionContract {
  readonly admit: (
    run: OwnerAdmissionRun,
    targetId: PublicationTargetId,
  ) => Effect.Effect<void, SystemActionUnavailable>;
}

/** Stated by the worker process that asks owners; without it the scheduler admits as its own system Principal. */
export const OwnerAdmission = Context.Reference<Option.Option<OwnerAdmissionContract>>(
  '@app/channel-publication/refresh/owner-admission/OwnerAdmission',
  { defaultValue: () => Option.none() },
);

const CredentialsSchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      apiKey: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed())),
      tenantId: PublicationTenantIdSchema,
    }),
  ),
);

const refused = (failure: string) =>
  new SystemActionUnavailable({ failure, refused: true, workload: ownerReadsWorkload });

const unanswered = ({ _tag }: { readonly _tag: string }) =>
  new SystemActionUnavailable({ failure: _tag, refused: false, workload: ownerReadsWorkload });

/** The Tenant's single integration key, read at each admission so a rotated key needs no restart. */
const keyOf = Effect.fn('OwnerAdmission.key')(function* keyOf(tenantId: string) {
  const configured = yield* Config.Redacted(OWNER_CREDENTIALS_VARIABLE).pipe(
    Effect.catchTag('ConfigError', () => Effect.fail(refused('IntegrationCredentialsMissing'))),
  );
  const entries = yield* Schema.decodeEffect(CredentialsSchema)(Redacted.value(configured)).pipe(
    // the decode failure is not kept: it can repeat the keys it could not read
    Effect.catchTag('SchemaError', () => Effect.fail(refused('IntegrationCredentialsInvalid'))),
  );
  const [entry, ...others] = entries.filter((candidate) => candidate.tenantId === tenantId);
  if (entry === undefined || others.length > 0) {
    return yield* refused('IntegrationCredentialMissing');
  }
  return entry.apiKey;
});

export const OwnerAdmissionLive = Layer.effect(
  OwnerAdmission,
  Effect.gen(function* makeOwnerAdmission() {
    const crypto = yield* SecureRandom.SecureRandom;
    // The check each target was last admitted for: the scheduler sees one interval in several of its ticks.
    const checked = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

    const admit = Effect.fn('OwnerAdmission.admit')(function* admit(
      run: OwnerAdmissionRun,
      targetId: PublicationTargetId,
    ) {
      const apiKey = yield* keyOf(run.tenantId);
      const shellGateway = yield* shellGatewayBaseUrlConfig.pipe(
        Effect.catchTag('ConfigError', () => Effect.fail(refused('ShellGatewayMissing'))),
      );
      const requestCorrelation = yield* crypto.uuidV4().pipe(Effect.orDie);
      const audience = { audience: APP_ID, compositionRevision: run.compositionRevision };
      const legalEntityId = run.sellingLegalEntityId ?? Option.getOrUndefined(yield* recordControllerOf(run.tenantId));
      const issued = yield* issueApiKeyGatewayContext(
        legalEntityId === undefined ? audience : { ...audience, legalEntityId },
        { apiKey, baseUrl: shellGateway, requestCorrelation },
      ).pipe(Effect.mapError(unanswered));
      const payload = run.signalsOnly === true ? { signalsOnly: run.signalsOnly, targetId } : { targetId };
      yield* executeAdmitOwnerRefreshWithAuthorization(payload, `Bearer ${issued.token}`, requestCorrelation, {
        baseUrl: new URL(issued.apiBaseUrl, shellGateway),
        compositionRevision: issued.compositionRevision,
        idempotencyKey: run.idempotencyKey,
      }).pipe(Effect.mapError(unanswered));
    });

    const bounded = (run: OwnerAdmissionRun, targetId: PublicationTargetId) =>
      admit(run, targetId).pipe(
        Effect.timeout(ADMISSION_TIMEOUT),
        Effect.catchTag('TimeoutError', (failure) => Effect.fail(unanswered(failure))),
      );
    const onceForAnInterval = Effect.fn('OwnerAdmission.signalCheck')(function* onceForAnInterval(
      run: OwnerAdmissionRun,
      targetId: PublicationTargetId,
    ) {
      if ((yield* Ref.get(checked)).get(targetId) === run.idempotencyKey) {
        return;
      }
      yield* bounded(run, targetId);
      yield* Ref.update(checked, (seen) => new Map(seen).set(targetId, run.idempotencyKey));
    });

    return Option.some({
      admit: (run: OwnerAdmissionRun, targetId: PublicationTargetId) =>
        run.signalsOnly === true ? onceForAnInterval(run, targetId) : bounded(run, targetId),
    });
  }),
);

/** Makes an active target due now, so the scheduler admits what an operator or an owner signal asked for. */
export const bringRefreshForward = (transaction: LifecycleTransaction, targetId: string) =>
  transaction
    .update(refreshSchedules)
    .set({ nextDueAt: sql`now()`, updatedAt: sql`now()`, version: sql`${refreshSchedules.version} + 1` })
    .where(
      and(
        eq(refreshSchedules.tenantId, transaction.scope.tenantId),
        eq(refreshSchedules.targetId, targetId),
        gt(refreshSchedules.nextDueAt, sql`now()`),
      ),
    )
    .pipe(withLifecyclePersistenceFailure);
