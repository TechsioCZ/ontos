import { Match, Option, Schema } from 'effect';

import { RoleIdSchema } from '../ids.ts';
import type { CatalogSnapshotEntry, Cell, CellSelector, RecordSelector } from '../model.ts';
import { AccessModeSchema, AmountCeilingSchema, CellSchema, RecordSelectorSchema } from '../model.ts';
import { cellOf } from './cells.ts';

/**
 * What an adoption writes into one role. Either a person's choice of the supported modes and record
 * scope, with an optional amount ceiling, or the exact cells Core derived for that role, which is empty
 * when adopting only acknowledges the change. Adoption is the only path that adds cells.
 */
export const AdoptionTargetSchema = Schema.Union([
  Schema.Struct({
    amountCeiling: Schema.optionalKey(AmountCeilingSchema),
    modes: Schema.NonEmptyArray(AccessModeSchema).check(Schema.isUnique()),
    roleId: RoleIdSchema,
    selector: RecordSelectorSchema,
  }),
  Schema.Struct({
    cells: Schema.Array(CellSchema),
    roleId: RoleIdSchema,
  }),
]);
export type AdoptionTarget = typeof AdoptionTargetSchema.Type;

export const targetsCells = (entry: CatalogSnapshotEntry, target: AdoptionTarget): readonly Cell[] =>
  'cells' in target
    ? target.cells
    : target.modes.map((mode) => cellOf(entry.key, mode, target.selector, target.amountCeiling));

/** Adoption names the effect it grants; the same entry always produces the same label (D7c). */
export const capabilityEffectLabel = (entry: CatalogSnapshotEntry): string =>
  `${entry.key} [${entry.kind}/${entry.risk}]`;

/**
 * The record selector a cell names, in the release's own vocabulary; `None` means explicit record
 * targets, which a release declares as scope-wide (`all`) and a role narrows to exact records (O9).
 */
export const recordSelectorOf = (selector: CellSelector): Option.Option<RecordSelector> =>
  Match.value(selector).pipe(
    Match.tag('all', () => Option.some<RecordSelector>('all')),
    Match.tag('assigned', () => Option.some<RecordSelector>('assigned')),
    Match.tag('entrusted', () => Option.some<RecordSelector>('entrusted')),
    Match.tag('team', () => Option.some<RecordSelector>('team')),
    Match.tag('targets', () => Option.none<RecordSelector>()),
    Match.exhaustive,
  );

/** Why one cell's mode or record scope does not fit a declaration, if it does not. */
export const undeclaredCellIssue = (entry: CatalogSnapshotEntry, cell: Cell): string | null => {
  if (!entry.modes.includes(cell.mode)) {
    return `capability ${entry.key} declares no ${cell.mode} mode`;
  }
  const selector = recordSelectorOf(cell.selector);
  if (Option.isNone(selector)) {
    return entry.selectors.includes('all')
      ? null
      : `capability ${entry.key} is not scope-wide, so it takes no explicit record targets`;
  }
  // A declaration with no selectors is scope-wide: the compiler and full-access roles hold it as `all`.
  if (selector.value === 'all' && entry.selectors.length === 0) {
    return null;
  }
  return entry.selectors.includes(selector.value)
    ? null
    : `capability ${entry.key} declares no ${selector.value} record selector`;
};

/** Whether a declaration still supports every part of a cell, so Core may write that cell again. */
export const declarationHolds = (entry: CatalogSnapshotEntry, cell: Cell): boolean =>
  undeclaredCellIssue(entry, cell) === null && (cell.amountCeiling === undefined || entry.amountInput !== undefined);

/**
 * Modes and selectors are never invented at adoption time: only what the declaration supports can
 * be granted, and a money ceiling needs the declaration's one scalar money input (O18).
 */
export const targetIssue = (entry: CatalogSnapshotEntry, target: AdoptionTarget): string | undefined => {
  if ('cells' in target) {
    const unsupported = target.cells.find((cell) => cell.capabilityKey !== entry.key || !declarationHolds(entry, cell));
    return unsupported === undefined
      ? undefined
      : `capability ${entry.key} does not declare the ${unsupported.capabilityKey} ${unsupported.mode} cell`;
  }
  const supportedModes = new Set(entry.modes);
  const unsupportedMode = target.modes.find((mode) => !supportedModes.has(mode));
  if (unsupportedMode !== undefined) {
    return `capability ${entry.key} does not declare mode ${unsupportedMode}`;
  }
  if (entry.selectors.length === 0) {
    if (target.selector !== 'all') {
      return `capability ${entry.key} is not record-scoped; only the all selector is adoptable`;
    }
  } else if (!new Set(entry.selectors).has(target.selector)) {
    return `capability ${entry.key} does not declare selector ${target.selector}`;
  }
  if (target.amountCeiling !== undefined && !(entry.kind === 'action' && entry.amountInput !== undefined)) {
    return `capability ${entry.key} declares no single money input, so an amount ceiling cannot apply (O18)`;
  }
  return undefined;
};
