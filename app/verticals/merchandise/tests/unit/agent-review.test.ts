import type { AgentCommand } from '@app/shared-contracts/agent-proposals';
import { expect, it } from 'effect-rstest';

import {
  blockedReasonOf,
  productDiff,
  productRevert,
  productStillInPlace,
  reviewProductProposal,
  targetProductId,
} from '../../src/api/agent-review.ts';
import type { MerchandiseRights } from '../../src/api/agent-review.ts';

const allRights: MerchandiseRights = {
  canEditOrders: true,
  canManageCatalog: true,
  canManageMarkets: true,
  canWrite: true,
};

const review = (
  request: Partial<Parameters<typeof reviewProductProposal>[0]['request']> & { command: AgentCommand },
  product?: AgentCommand,
  /** `null`: the records read failed. */
  rights: MerchandiseRights | null = allRights,
) =>
  reviewProductProposal({
    product,
    request: { actionSlug: 'apply-command', key: 'k', stage: 'proposed', ...request },
    rights: rights ?? undefined,
  });

const expectNoRevert = (plan: ReturnType<typeof productRevert> | undefined) => {
  expect(plan?.kind).toBe('none');
  expect(plan?.kind === 'none' && plan.reason.length > 0).toBe(true);
};

type ProductDiffLine = NonNullable<ReturnType<typeof productDiff>>[number];

const expectChangedLines = (
  diff: readonly ProductDiffLine[] | undefined,
  fields: readonly string[],
  hasBefore = true,
) => {
  expect(diff?.map((line) => line.field)).toEqual(fields);
  for (const line of diff ?? []) {
    expect(line.label).toBeTruthy();
    expect(line.after).toBeTruthy();
    if (hasBefore) {
      expect(line.before).toBeTruthy();
      expect(line.before).not.toBe(line.after);
    }
  }
};

it('a price change diffs the base price and the variant price', () => {
  expectChangedLines(
    productDiff({ _tag: 'ChangePrice', id: 'p', priceMinor: 366_000 }, { currentPriceMinor: 349_000 }),
    ['priceMinor'],
  );
  expectChangedLines(
    productDiff(
      { _tag: 'ChangePrice', id: 'p', priceMinor: 3000, variantId: 'V2' },
      { variants: [{ id: 'V2', priceMinor: 2000 }] },
    ),
    ['priceMinor'],
  );
  expect(productDiff({ _tag: 'RecordStockMovement', delta: 1 })).toBeUndefined();
});

it('a product edit and a new product list their changed fields', () => {
  expectChangedLines(
    productDiff(
      { _tag: 'UpdateProduct', id: 'p', patch: { active: false, name: 'Nový' } },
      { active: true, name: 'Starý' },
    ),
    ['active', 'name'],
  );
  expectChangedLines(
    productDiff({ _tag: 'CreateProduct', id: 'x', name: 'Mýdlo', priceMinor: 12_900 }),
    ['name', 'priceMinor'],
    false,
  );
});

it('detects a price a person changed after the approval', () => {
  const command = { _tag: 'ChangePrice', id: 'p', priceMinor: 360_000 };
  expect(productStillInPlace(command, { currentPriceMinor: 360_000 })).toBe(true);
  expect(productStillInPlace(command, { currentPriceMinor: 365_000 })).toBe(false);
  expect(productStillInPlace(command)).toBe(false);
  const variant = { _tag: 'ChangePrice', id: 'p', priceMinor: 10, variantId: 'V1' };
  expect(productStillInPlace(variant, { variants: [{ id: 'V1', priceMinor: 10 }] })).toBe(true);
  expect(productStillInPlace(variant, { variants: [] })).toBe(false);
  expect(productStillInPlace({ _tag: 'UpdateProduct', id: 'p', patch: { name: 'A' } }, { name: 'A', sku: 'X' })).toBe(
    true,
  );
  expect(productStillInPlace({ _tag: 'CreateProduct', name: 'X' })).toBeUndefined();
});

it('ChangePrice without variant restores currentPriceMinor', () => {
  expect(productRevert({ _tag: 'ChangePrice', id: 'P1', priceMinor: 14_900 }, { currentPriceMinor: 12_900 })).toEqual({
    commands: [{ _tag: 'ChangePrice', id: 'P1', priceMinor: 12_900 }],
    kind: 'commands',
  });
  expectNoRevert(productRevert({ _tag: 'ChangePrice', id: 'P1', priceMinor: 14_900 }));
});

it('ChangePrice with variantId restores that variant priceMinor', () => {
  const plan = productRevert(
    { _tag: 'ChangePrice', id: 'P1', priceMinor: 3000, variantId: 'V2' },
    {
      currentPriceMinor: 1000,
      variants: [
        { id: 'V1', priceMinor: 1000 },
        { id: 'V2', priceMinor: 2000 },
      ],
    },
  );
  expect(plan).toEqual({
    commands: [{ _tag: 'ChangePrice', id: 'P1', priceMinor: 2000, variantId: 'V2' }],
    kind: 'commands',
  });
});

it('UpdateProduct with a patch key missing from before is not revertible', () => {
  expectNoRevert(productRevert({ _tag: 'UpdateProduct', id: 'P1', patch: { name: 'B', price: 5 } }, { name: 'A' }));
  expect(productRevert({ _tag: 'UpdateProduct', id: 'P1', patch: { name: 'B' } }, { name: 'A' })).toEqual({
    commands: [{ _tag: 'UpdateProduct', id: 'P1', patch: { name: 'A' } }],
    kind: 'commands',
  });
});

it('CreateProduct is undone by deactivating the created product', () => {
  expect(productRevert({ _tag: 'CreateProduct', name: 'X' })).toEqual({
    commands: [{ _tag: 'UpdateProduct', id: '$createdId', patch: { active: false } }],
    createdIdPath: 'entityIds.0',
    kind: 'commands',
  });
  expectNoRevert(productRevert({ _tag: 'EditOrder', id: 'o' }));
});

it('price changes and product edits read the product they change', () => {
  expect(targetProductId({ _tag: 'ChangePrice', id: 'p1', priceMinor: 100 })).toBe('p1');
  expect(targetProductId({ _tag: 'UpdateProduct', id: 'p1', patch: {} })).toBe('p1');
  expect(targetProductId({ _tag: 'CreateProduct', id: 'p1' })).toBeUndefined();
  expect(targetProductId({ _tag: 'EditOrder', id: 'o1' })).toBeUndefined();
});

it('a catalog change needs catalog management, any change needs module write', () => {
  const changePrice = { _tag: 'ChangePrice', id: 'p', priceMinor: 100 };
  expect(blockedReasonOf(changePrice, { canManageCatalog: false, canWrite: true })).toBeTruthy();
  expect(
    blockedReasonOf(changePrice, { canManageCatalog: true, canManageMarkets: true, canWrite: true }),
  ).toBeUndefined();
  expect(blockedReasonOf({ _tag: 'CreateOrder' }, { canWrite: false })).toBeTruthy();
  expect(blockedReasonOf({ _tag: 'EditOrder', id: 'o' }, { canEditOrders: false, canWrite: true })).toBeTruthy();
  expect(blockedReasonOf({ _tag: 'EditOrder', id: 'o' })).toBeUndefined();
});

it('a pending price change shows the live product, its name and its undo plan', () => {
  const item = review(
    { command: { _tag: 'ChangePrice', id: 'p', priceMinor: 200 } },
    { currentPriceMinor: 100, id: 'p', name: 'Mýdlo' },
  );
  expect(item).toMatchObject({
    key: 'k',
    revert: { commands: [{ _tag: 'ChangePrice', id: 'p', priceMinor: 100 }], kind: 'commands' },
    targetName: 'Mýdlo',
    visible: true,
  });
  expectChangedLines(item.diff, ['priceMinor']);
});

it('a proposal about a product that is gone for the reader is hidden; an unread product stays open', () => {
  const command = { _tag: 'UpdateProduct', id: 'p', patch: { name: 'Y' } };
  expect(review({ command }).visible).toBe(false);
  const unknown = review({ command }, undefined, null);
  expect(unknown).toMatchObject({ key: 'k', visible: true });
  expectChangedLines(unknown.diff, ['name'], false);
  expect(unknown.diff?.[0]?.after).toBe('Y');
  expect(unknown).toHaveProperty('revert');
  expectNoRevert(unknown.revert);
});

it('pending proposals report undo support from the command alone', () => {
  expect(review({ command: { _tag: 'CreateProduct', name: 'X' } }).revertUnavailableReason).toBeUndefined();
  expect(review({ command: { _tag: 'EditOrder', id: 'o' } }).revertUnavailableReason).toBeTruthy();
});

it('undo leaves a change alone when the product was edited since or cannot be read', () => {
  const command = { _tag: 'ChangePrice', id: 'p', priceMinor: 200 };
  expect(review({ command, stage: 'undo' }, { currentPriceMinor: 200 })).toEqual({
    key: 'k',
    stillInPlace: true,
    visible: true,
  });
  expect(review({ command, stage: 'undo' }, { currentPriceMinor: 300 }).stillInPlace).toBe(false);
  expect(review({ command, stage: 'undo' }).visible).toBe(false);
  expect(review({ command: { _tag: 'CreateProduct', name: 'X' }, stage: 'undo' })).toEqual({ key: 'k', visible: true });
});

it('history shows the command lines without a live before', () => {
  const item = review({ command: { _tag: 'ChangePrice', id: 'p', priceMinor: 200 }, stage: 'history' });
  expect(item).toMatchObject({ key: 'k', visible: true });
  expectChangedLines(item.diff, ['priceMinor'], false);
});
