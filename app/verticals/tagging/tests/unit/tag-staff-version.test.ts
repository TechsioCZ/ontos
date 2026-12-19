import { CoreSearchPositiveBigintSchema } from '@app/core-runtime/search/structured/contracts';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TagSchema } from '../../shared/apis/records.ts';
import { tagStaffIndexEntry } from '../../src/services/tag-staff-index.service.ts';

it('admits a seeded tag into Core and orders its first edit after the backfill', () => {
  const tag = Schema.decodeUnknownSync(TagSchema)({
    color: 'blue',
    createdAt: '2026-11-10T12:00:00.000Z',
    id: 'vip',
    name: 'VIP',
    subjectKinds: ['customer'],
    updatedAt: '2026-11-10T12:00:00.000Z',
  });
  const company = '71000000-0000-4000-8000-000000000021';
  const seeded = tagStaffIndexEntry(tag, company, 0);
  const edited = tagStaffIndexEntry({ ...tag, name: 'Prioritní' }, company, 1);
  const version = Schema.decodeUnknownSync(CoreSearchPositiveBigintSchema);
  expect(BigInt(version(edited.version))).toBeGreaterThan(BigInt(version(seeded.version)));
});
