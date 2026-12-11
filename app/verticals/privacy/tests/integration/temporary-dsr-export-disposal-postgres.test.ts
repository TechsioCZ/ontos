import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { DateTime, Effect, Option } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { privacyOperationRepositoryForScope } from '../../src/persistence/privacy-operation-postgres-repository.ts';
import type { TemporaryDsrExport } from '../../shared/domain/dsr-delivery-access.ts';
import { privacyOrganizationBusinessNativeContext } from '../support/privacy-ico-native-composition.ts';

const upsertExport = (
  native: Effect.Success<ReturnType<typeof privacyOrganizationBusinessNativeContext>>,
  tenantId: string,
  legalEntityId: string,
  record: TemporaryDsrExport,
) =>
  native
    .prepareOwner((transaction, scope) =>
      Effect.gen(function* recordExport() {
        const crypto = yield* SecureRandom.SecureRandom;
        const repository = yield* privacyOperationRepositoryForScope(transaction, scope);
        return yield* repository.upsertTemporaryDsrExport(tenantId, legalEntityId, yield* crypto.uuidV4(), record);
      }),
    )
    .pipe(Effect.provide(native.layer));

it.live('never restores a disposed temporary DSR export and keeps its retention apart from the receipt', () =>
  Effect.gen(function* liveNativeClock() {
    const currentTime = yield* DateTime.now;
    return yield* Effect.gen(function* nativeTemporaryExport() {
      yield* TestClock.setTime(DateTime.toEpochMillis(currentTime));
      const native = yield* privacyOrganizationBusinessNativeContext(
        'privacy.core.organization-business-applicability.read',
      );
      const { tenantId } = native.principal;
      const legalEntityId = Option.getOrThrow(Option.fromUndefinedOr(native.principal.legalEntityId));
      const exported: TemporaryDsrExport = {
        createdAt: DateTime.formatIso(currentTime),
        deliveryOutputRef: 'internal:export-output',
        deliveryOutputRevision: 1,
        disposedAt: null,
        dispositionEvidenceRef: null,
        exportRef: 'internal:temporary-export',
        retainUntil: DateTime.formatIso(DateTime.add(currentTime, { days: 1 })),
        storageRef: 'internal:export-storage',
      };
      const disposed: TemporaryDsrExport = {
        ...exported,
        disposedAt: DateTime.formatIso(DateTime.add(currentTime, { minutes: 1 })),
        dispositionEvidenceRef: 'internal:export-disposition',
      };
      const upsert = (record: TemporaryDsrExport) => upsertExport(native, tenantId, legalEntityId, record);
      yield* upsert(exported);
      yield* upsert(disposed);
      for (const restored of [exported, { ...exported, storageRef: 'internal:export-copy' }]) {
        expect(yield* Effect.flip(upsert(restored))).toMatchObject({
          reason: 'Temporary DSR Export immutable identity or disposition changed invalidly',
        });
      }
      expect(yield* upsert(disposed)).toEqual(disposed);
    }).pipe(Effect.provide(TestClock.layer()));
  }).pipe(Effect.provide(NodeServices.layer), Effect.provide(NodeCrypto.layer)),
);
