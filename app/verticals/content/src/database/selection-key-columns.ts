import { subjectOfKey } from '@app/content-contracts/subject';
import { Effect, Record } from 'effect';

import { contentPersistenceUnavailable } from './persistence-failure.ts';
import { scopeOfColumns } from './scope-columns.ts';

interface StoredSelectionKey {
  readonly channel: string | null;
  readonly storefrontAppId: string | null;
  readonly subjectKey: string;
  readonly targetKind: string;
  readonly useKey: string;
}

/**
 * A stored row with its key columns read back as the use and the target. A key no schema reads is not answered from.
 */
export const readSelectionKey = (tenantId: string) =>
  Effect.fnUntraced(function* readKey<Row extends StoredSelectionKey>({
    channel,
    storefrontAppId,
    subjectKey,
    targetKind,
    useKey,
    ...row
  }: Row) {
    const subject = yield* subjectOfKey(tenantId, subjectKey).pipe(
      // The schema error quotes the stored key; only the fact that it cannot be read leaves here.
      Effect.catchTag('SchemaError', () => Effect.fail(contentPersistenceUnavailable())),
    );
    return {
      ...row,
      target: yield* scopeOfColumns({ channel, scopeKind: targetKind, storefrontAppId }),
      use: { ...Record.getSomes({ subject }), useKey },
    };
  });
