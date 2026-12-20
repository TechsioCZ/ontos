import { expect, it } from 'effect-rstest';
import { withNativeLabels } from '../../src/select-template.tsx';

it('separates native option labels from submitted IDs and preserves explicit display values', () => {
  const owner = { label: 'Eva Nová', value: 'ec45f76f-2063-5946-b700-bf3ea3da3189' };
  const other = { displayValue: 'Custom', label: 'Other', value: 'other' };
  expect(withNativeLabels([owner, other])).toEqual([{ ...owner, displayValue: owner.label }, other]);
});
