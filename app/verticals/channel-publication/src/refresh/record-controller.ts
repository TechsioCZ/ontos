import { Effect, Option, Schema } from 'effect';

import { PublicationTenantIdSchema, SellingLegalEntityIdSchema } from '../domain/identifiers.ts';
import { statedConfig } from './stated-config.ts';

/*
 * The Legal Entity that is the Controller of what a publication without a seller leaves behind (#1734, #586). A sitemap
 * names no company, so the operator states one per Tenant: a sitemap refresh is admitted in it, which is what lets the
 * build ask Privacy for that Controller's approved rules. `ONTOS_CHANNEL_PUBLICATION_RECORD_CONTROLLERS` is a JSON array
 * `[{ tenantId, legalEntityId }]`; a Tenant without exactly one valid entry has no stated Controller.
 */

export const RECORD_CONTROLLERS_VARIABLE = 'ONTOS_CHANNEL_PUBLICATION_RECORD_CONTROLLERS';

const ControllersSchema = Schema.Struct({
  legalEntityId: SellingLegalEntityIdSchema,
  tenantId: PublicationTenantIdSchema,
}).pipe(Schema.Array, Schema.fromJsonString);

const decodeControllers = Schema.decodeOption(ControllersSchema);

export const recordControllerOf = Effect.fn('RecordController.of')(function* recordControllerOf(tenantId: string) {
  const configured = yield* statedConfig(RECORD_CONTROLLERS_VARIABLE).pipe(
    Effect.catchTag('ConfigError', () => Effect.succeedNone),
  );
  const entries = configured.pipe(
    Option.flatMap(decodeControllers),
    Option.getOrElse(() => []),
  );
  const [entry, ...others] = entries.filter((candidate) => candidate.tenantId === tenantId);
  return entry === undefined || others.length > 0 ? Option.none() : Option.some(entry.legalEntityId);
});
