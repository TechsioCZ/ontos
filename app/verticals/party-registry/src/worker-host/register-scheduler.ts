import { loadActiveApplicationComposition } from '@app/core-runtime';
import { ActiveApplicationCompositionService } from '@app/core-runtime/outbox/worker';
import { acquireWorkloadGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Config, Duration, Effect, Layer, Option, Schedule, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { companyDic, registerInput } from '../../shared/domain/abra-register-enrichment.ts';
import { makePartyRef } from '../../shared/domain/identity-contracts.ts';
import type { ApplyRegisterEnrichmentPayload } from '../../shared/actions/apply-register-enrichment.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { executeApplyRegisterEnrichmentWithAuthorization } from '../api/apply-register-enrichment-action-client.ts';
import { dueRegisterChecks, PartyDatabase } from '../db/client.ts';
import { AresSubjectService } from '../integrations/ares/ares-subject.service.ts';
import { ViesCheckService } from '../integrations/vies/vies-check.service.ts';

const owner = 'party-registry';
const id = Schema.String.check(Schema.isUUID());
const enrollment = Schema.Struct({ tenantId: id, legalEntityId: id }).pipe(Schema.fromJsonString);
export const lookupRegister = Effect.fn('PartyRegistry.lookupRegister')(function* lookup(
  register: 'ARES' | 'VIES',
  identifier: string,
) {
  if (registerInput(register === 'ARES' ? 'ICO' : 'CZ_DIC', identifier).length === 0) {
    return;
  }
  if (register === 'ARES') {
    const service = yield* AresSubjectService;
    const correlationId = yield* (yield* SecureRandom.SecureRandom).uuidV4().pipe(Effect.orDie);
    return yield* service.subject({ ico: identifier, correlationId }).pipe(
      Effect.map(
        (evidence) =>
          ({
            kind: 'ARES',
            evidence: {
              ...evidence,
              subject: { ...evidence.subject, dic: evidence.subject.dic.pipe(Option.filter(companyDic)) },
            },
          }) as const,
      ),
      Effect.catchTag('AresSubjectNotFound', () => Effect.succeed({ kind: 'NOT_FOUND' } as const)),
      Effect.orElseSucceed(() => ({ kind: 'UNAVAILABLE' }) as const),
    );
  }
  const service = yield* ViesCheckService;
  const { status, checkedAt } = yield* service.check(identifier);
  return { kind: 'VIES', observation: { status, checkedAt } } as const;
});
const runBatch = Effect.fn('PartyRegistry.runRegisterBatch')(function* batch(
  register: 'ARES' | 'VIES',
  scope: typeof enrollment.Type,
) {
  const authority = yield* ActiveApplicationCompositionService;
  const { composition } = yield* loadActiveApplicationComposition(authority);
  const module = composition.modules.find((item) => item.moduleId === 'party.registry');
  if (
    module?.deployment.appId !== ultramodernApiMarker.appId ||
    module.deployment.buildMarker !== ultramodernApiMarker.buildMarker
  ) {
    return;
  }
  const database = yield* PartyDatabase;
  const crypto = yield* SecureRandom.SecureRandom;
  const jobs = yield* dueRegisterChecks(database, scope.tenantId, register);
  yield* Effect.forEach(
    jobs,
    Effect.fn('PartyRegistry.dispatchRegisterCheck')(
      function* dispatch(job) {
        const correlation = yield* crypto.uuidV4();
        const gateway = yield* acquireWorkloadGatewayContext({
          ...scope,
          audience: owner,
          callingAppId: owner,
          compositionRevision: composition.revision,
          requestCorrelation: correlation,
          workloadKey: 'party.registry.register-enrichment',
        });
        const result = yield* lookupRegister(register, job.identifier);
        if (result === undefined) {
          return;
        }
        const payload: ApplyRegisterEnrichmentPayload = {
          partyRef: makePartyRef(scope.tenantId, job.partyId),
          revision: job.revision,
          identifier: job.identifier,
          register,
          attempts: job.attempts,
          result,
        };
        yield* executeApplyRegisterEnrichmentWithAuthorization(payload, gateway.authorization, correlation, {
          baseUrl: gateway.apiBaseUrl,
          compositionRevision: gateway.compositionRevision,
          idempotencyKey: `party-register:${job.partyId}:${register}:${job.revision}:${job.attempts}:${correlation}`,
        });
      },
      (effect) =>
        effect.pipe(
          Effect.catch((error) =>
            Effect.logWarning('Party register delivery failed; observation remains due', error._tag),
          ),
          Effect.ensuring(Effect.sleep(register === 'ARES' ? Duration.millis(250) : Duration.seconds(1))),
        ),
    ),
    { concurrency: 1, discard: true },
  );
});
export const registerSchedulerLive = Layer.effectDiscard(
  Effect.gen(function* schedule() {
    const configured = yield* Config.option(Config.schema(enrollment, 'ONTOS_PARTY_REGISTER_ENRICHMENT')).pipe(
      Effect.catch((error) =>
        Effect.logWarning('Invalid Party register enrollment', error._tag).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(configured)) {
      return;
    }
    yield* Effect.forEach(
      ['ARES', 'VIES'] as const,
      (register) =>
        runBatch(register, configured.value).pipe(
          Effect.catch((error) => Effect.logWarning('Party register batch unavailable', error._tag)),
          Effect.repeat(Schedule.spaced('1 second')),
          Effect.forkScoped,
        ),
      { concurrency: 1, discard: true },
    );
  }),
);
