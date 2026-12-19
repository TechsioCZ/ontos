import { RetentionClassificationRequestSchema } from '@app/privacy-contracts/retention-classification';
import { Effect, Layer, Option, Schema } from 'effect';

import { RetentionRulesPort } from '../../ports/retention-rules.ts';
import { OwnerReadAuthority } from '../authority.ts';
import { unverifiable } from '../catalog/source.ts';
import { ownerCallsFor } from '../clients.ts';
import type { OwnerCallAcquirer } from '../clients.ts';

/*
 * Which approved rule covers this module's records (#1734), asked of Privacy within the Controller Legal Entity for the
 * delivery being built. Privacy states rules only; nothing is kept shorter or longer for its answer.
 */

/** The port over Privacy's retention classification. */
export const retentionRulesPortWith = (acquire?: OwnerCallAcquirer) =>
  Layer.succeed(RetentionRulesPort, {
    statuses: Effect.fn('PrivacyRetentionOwner.statuses')(
      function* statuses(controllerLegalEntityId: string, contentScopeRefs: readonly string[]) {
        const caller = yield* OwnerReadAuthority;
        if (Option.isNone(caller)) {
          return unverifiable('NOT_ADMITTED', 'The retention rules were asked without a caller Privacy admits');
        }
        const question = yield* Schema.decodeUnknownEffect(RetentionClassificationRequestSchema)({
          contentScopeRefs,
        }).pipe(
          Effect.catchTag('SchemaError', () =>
            Effect.fail(unverifiable('INDETERMINATE', 'These content scopes cannot be asked')),
          ),
        );
        const answer = yield* ownerCallsFor(caller.value, acquire)
          .retentionRules(question, controllerLegalEntityId)
          .pipe(
            Effect.tapError(({ failure }) =>
              Effect.logWarning('The retention rules could not be asked').pipe(Effect.annotateLogs({ failure })),
            ),
            Effect.mapError(({ reason }) => unverifiable(reason, 'Privacy did not answer')),
          );
        return answer.outcome === 'ANSWERED'
          ? { _tag: 'Answered' as const, scopes: answer.scopes }
          : unverifiable('OWNER_UNAVAILABLE', 'Privacy cannot state the retention rules');
      },
      Effect.catchTag('Unverifiable', Effect.succeed),
    ),
  });
