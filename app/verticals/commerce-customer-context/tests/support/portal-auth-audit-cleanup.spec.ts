import { Config, Effect, Redacted } from 'effect';

import { makeTestPgClient } from '../../../../packages/core-runtime/tests/support/database.ts';

const ADMIN_URL = Config.Redacted('COMMERCE_PORTAL_AUTH_DATABASE_ADMIN_URL').pipe(
  Config.orElse(() => Config.Redacted('DATABASE_ADMIN_URL')),
);

/** The realm's runtime login cannot delete its own trail, so a fixture removes its rows as the schema's owner. */
export const removePortalAuthAuditRows = (column: 'provider_subject_id' | 'subject_digest', value: string) =>
  Effect.scoped(
    Effect.gen(function* removeAuditRows() {
      const admin = yield* makeTestPgClient(Redacted.value(yield* ADMIN_URL), { maxConnections: 1 });
      yield* admin.unsafe(`delete from commerce_auth.portal_auth_audit_event where ${column} = $1`, [value]);
    }),
  );
