import { Clock, DateTime, Effect, Schema } from 'effect';
import {
  ExplainAccessPayloadSchema,
  ExplainAccessResponseSchema,
} from '../../apps/shell-super-app/shared/access-admin-api.ts';
import type { ExplainAccessPayload } from '../../apps/shell-super-app/shared/access-admin-api.ts';
import { DemoSeedError } from './seed-client.mts';

export type ReferenceExplain = (question: ExplainAccessPayload) => Effect.Effect<unknown, unknown>;

export const requireReferenceAccess = (
  { legalEntityId, storefrontAppId }: { legalEntityId: string; storefrontAppId: string },
  explain: ReferenceExplain,
) =>
  Effect.gen(function* preflight() {
    const company = { kind: 'company', legalEntityId };
    const questions = [
      {
        capabilityKey: 'commerce.search.storefront-search.publish',
        scope: company,
        target: { moduleKey: 'commerce.search', recordKey: storefrontAppId },
      },
      { capabilityKey: 'commerce.market-catalog.market.list', scope: company },
      { capabilityKey: 'commerce.inventory.stock-position.record-opening-count', scope: { kind: 'tenant' } },
    ];
    let deadline = Infinity;
    for (const question of questions) {
      const refused = new DemoSeedError({ reason: `Reference run access not established: ${question.capabilityKey}` });
      const answer = yield* Schema.decodeUnknownEffect(ExplainAccessPayloadSchema)({ ...question, mode: 'run' }).pipe(
        Effect.flatMap(explain),
        Effect.flatMap(Schema.decodeUnknownEffect(ExplainAccessResponseSchema)),
        Effect.mapError(() => refused),
      );
      if (answer.outcome !== 'ALLOWED') {
        yield* refused;
      }
      if (answer.admissionDeadline !== undefined) {
        deadline = Math.min(deadline, DateTime.toEpochMillis(answer.admissionDeadline));
      }
    }
    if (deadline <= (yield* Clock.currentTimeMillis)) {
      yield* new DemoSeedError({ reason: 'Reference run access expired' });
    }
  });
