import { expect, it } from 'effect-rstest';
import { ownerCandidateOptions } from '../../src/routes/[lang]/projects/create-project/owner-candidate-options.ts';

it('keeps an owner whose name the caller may not read choosable by the opaque id', () => {
  expect(
    ownerCandidateOptions([
      { displayName: 'Ada Lovelace', principalId: '30000000-0000-4000-8000-000000000001' },
      { principalId: '30000000-0000-4000-8000-000000000002' },
    ]),
  ).toEqual([
    { label: 'Ada Lovelace', value: '30000000-0000-4000-8000-000000000001' },
    { label: '30000000-0000-4000-8000-000000000002', value: '30000000-0000-4000-8000-000000000002' },
  ]);
});
