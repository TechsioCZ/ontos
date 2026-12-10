import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { Effect, Schema } from 'effect';
import { ProjectSchema } from '../../shared/domain/project.ts';

export const tenantId = '10000000-0000-4000-8000-000000000001';
export const ownerId = '20000000-0000-4000-8000-000000000001';
export const creatorId = '20000000-0000-4000-8000-000000000002';
export const projectId = '30000000-0000-4000-8000-000000000001';
export const projectFixture = Schema.decodeUnknownEffect(ProjectSchema)({
  createdAt: '2026-09-03T12:00:00.000Z',
  createdByPrincipalId: creatorId,
  lifecycleState: 'active',
  name: 'Project',
  ownerPrincipalId: ownerId,
  parentProjectId: null,
  prefix: 'ONTO',
  projectId,
  shortText: 'Original',
  tenantId,
});

/** These tests stub every owner write, so none of them opens an OntOS Search staff write. */
export const withoutStaffWrites = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  effect.pipe(
    Effect.provideService(CoreSearchStaffWriters, {
      forTransaction: () => Effect.die('a stubbed owner write opens no staff search write'),
    }),
  );
