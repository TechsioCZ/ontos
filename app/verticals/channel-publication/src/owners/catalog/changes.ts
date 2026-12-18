import { CatalogPublicationPositionSchema } from '@app/catalog-selection-contracts/catalog-publication-source';
import { Effect, Option, Schema } from 'effect';

import type { ChangeRead, ChangeSignalsPort } from '../../ports/change-signals.ts';
import { OpaqueCursorSchema } from '../../ports/outcomes.ts';
import type { OpaqueCursor } from '../../ports/outcomes.ts';
import { askCatalogStably, catalogEvidence, unanswered, unverifiable } from './source.ts';
import type { CatalogSourceAsk } from './source.ts';

/*
 * The Catalog's change coverage as change signals (#1722). The Catalog states whether anything it answers from moved
 * since a position, not which item did, so a change revalidates the whole application. The Catalog is the Tenant's:
 * only the Tenant scope of a feed reports it, or one change would be signalled once per scope.
 */

const PositionSchema = Schema.fromJsonString(CatalogPublicationPositionSchema);
const decodePosition = Schema.decodeUnknownOption(PositionSchema);
const encodePosition = Schema.encodeEffect(PositionSchema);

export const catalogChangesSinceWith = (ask: CatalogSourceAsk): (typeof ChangeSignalsPort.Service)['changesSince'] =>
  Effect.fn('CatalogOwner.changesSince')(
    function* changesSince(read: ChangeRead, position?: OpaqueCursor) {
      const since = position === undefined ? Option.none() : decodePosition(position);
      if (position !== undefined && Option.isNone(since)) {
        return unverifiable('OWNER_CONFLICT', 'The change position is none this adapter issued');
      }
      const answer = yield* askCatalogStably(
        ask,
        Option.match(since, {
          onNone: () => ({ kind: 'changes' as const }),
          onSome: (previous) => ({ kind: 'changes' as const, since: previous }),
        }),
      );
      if (answer.kind !== 'changes' && answer.kind !== 'position_lost') {
        return unanswered(answer);
      }
      if (answer.basis.tenantId !== read.tenantId) {
        return unverifiable('OWNER_CONFLICT', 'The Catalog answered for another Tenant');
      }
      if (answer.kind === 'position_lost') {
        return { _tag: 'SignalPositionLost' as const, evidence: catalogEvidence(answer) };
      }
      const { basis, validUntil } = answer;
      // The position is built from a decoded answer, so its encoding cannot fail.
      const encoded = yield* encodePosition(validUntil === undefined ? { basis } : { basis, validUntil }).pipe(
        Effect.orDie,
      );
      const resume = OpaqueCursorSchema.make(encoded);
      const evidence = catalogEvidence(answer);
      const signals =
        answer.changed && read.scope === 'TENANT'
          ? [
              {
                observedAt: evidence.observedAt,
                owner: 'CATALOG' as const,
                position: resume,
                scope: { _tag: 'ChangedApplication' as const, application: read.application },
              },
            ]
          : [];
      return { _tag: 'Usable' as const, evidence, value: { resume, signals } };
    },
    Effect.catchTag('Unverifiable', Effect.succeed),
  );
