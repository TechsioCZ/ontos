import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Schema } from 'effect';
import { Hex } from 'effect/encoding';

import { RoleIdSchema } from '../ids.ts';
import { recordSelectorOf } from '../decision/selector.ts';
import type { CatalogSnapshotEntry, Cell } from '../model.ts';
import { AccessModeSchema, AmountCeilingSchema, CellSchema, RecordSelectorSchema } from '../model.ts';
import { cellOf } from './cells.ts';
import { compareText } from './compare.ts';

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

/** The wire bound of a named effect; a longer label is shortened and stays distinct by its digest. */
const NAMED_EFFECT_BOUND = 500;
const NAMED_EFFECT_DIGEST_LENGTH = 16;

const listed = (values: readonly string[]): string => values.toSorted(compareText).join(', ');

/**
 * Adoption names the effect it grants: the whole permission surface the release publishes, because a
 * changed meaning can keep the key, kind and risk (D7c, C1). The same entry always produces the same
 * label.
 */
export const capabilityEffectLabel = (entry: CatalogSnapshotEntry): string => {
  const facts = [
    `modes: ${listed(entry.modes)}`,
    `records: ${entry.selectors.length === 0 ? 'all' : listed(entry.selectors)}`,
    entry.fields === undefined ? undefined : `fields: ${listed(entry.fields)}`,
    entry.fieldClass === undefined ? undefined : `field class: ${entry.fieldClass}`,
    entry.amountInput === undefined ? undefined : `amount: ${entry.amountInput}`,
    entry.parentKey === undefined ? undefined : `parent: ${entry.parentKey}`,
    `module: ${entry.moduleKey}`,
    entry.meaningVersion === undefined ? undefined : `meaning: ${entry.meaningVersion}`,
    entry.ephemeral === true ? 'ephemeral' : undefined,
    entry.explicitGrantOnly === true ? 'explicit grant only' : undefined,
    entry.admitsAdminSurface === undefined
      ? undefined
      : `admin surface: ${entry.admitsAdminSurface ? 'admitted' : 'not admitted'}`,
  ].filter((fact) => fact !== undefined);
  const label = `${entry.key} [${entry.kind}/${entry.risk}] ${facts.join('; ')}`;
  if (label.length <= NAMED_EFFECT_BOUND) {
    return label;
  }
  const digest = Hex.encode(sha256(utf8ToBytes(label))).slice(0, NAMED_EFFECT_DIGEST_LENGTH);
  const suffix = `… #${digest}`;
  return `${label.slice(0, NAMED_EFFECT_BOUND - suffix.length)}${suffix}`;
};

/** Why one cell's mode or record scope does not fit a declaration, if it does not. */
export const undeclaredCellIssue = (entry: CatalogSnapshotEntry, cell: Cell): string | null => {
  if (!entry.modes.includes(cell.mode)) {
    return `capability ${entry.key} declares no ${cell.mode} mode`;
  }
  const selector = recordSelectorOf(cell.selector);
  if (selector === undefined) {
    return entry.selectors.includes('all')
      ? null
      : `capability ${entry.key} is not scope-wide, so it takes no explicit record targets`;
  }
  // A declaration with no selectors is scope-wide: the compiler and full-access roles hold it as `all`.
  if (selector === 'all' && entry.selectors.length === 0) {
    return null;
  }
  return entry.selectors.includes(selector) ? null : `capability ${entry.key} declares no ${selector} record selector`;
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
