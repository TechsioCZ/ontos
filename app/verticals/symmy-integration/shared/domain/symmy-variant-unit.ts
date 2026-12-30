import { Option, Schema } from 'effect';

/** The shop units an ERP card's unit maps to. Merchandise's ProductUnit holds the same list. */
export const SymmyShopUnitSchema = Schema.Literals([
  'ks',
  'm',
  'kg',
  'l',
  'bal',
  'pár',
  'sada',
  'tab',
  'm2',
  'rol',
  'cm',
  'm3',
  'gr',
  'Pal.',
]);
export type SymmyShopUnit = typeof SymmyShopUnitSchema.Type;

/**
 * The ERP's main unit code of a card (Abra) to the shop's unit. Explicit on purpose: a code missing here is never
 * guessed, the product reports `VariantUnitHint` as unsupported and the shop keeps its unit. `St.` is the ERP's own
 * spelling of a piece and is an alias of `ks`.
 */
const SYMMY_UNIT_TABLE: ReadonlyMap<string, SymmyShopUnit> = new Map<string, SymmyShopUnit>([
  ['pcs', 'ks'],
  ['pc', 'ks'],
  ['st', 'ks'],
  ['ks.', 'ks'],
  ['kss', 'ks'],
  ['set', 'sada'],
  ['sad', 'sada'],
  ['bal.', 'bal'],
  ['bm', 'm'],
  ['tab', 'tab'],
  ['tab.', 'tab'],
  ['rol', 'rol'],
  ['role', 'rol'],
  ['m2', 'm2'],
  ['m3', 'm3'],
  ['cm', 'cm'],
  ['gr', 'gr'],
  ['Pal.', 'Pal.'],
  ['ks', 'ks'],
  ['St.', 'ks'],
  ['m', 'm'],
  ['kg', 'kg'],
  ['l', 'l'],
  ['bal', 'bal'],
  ['pár', 'pár'],
  ['sada', 'sada'],
]);

/** The shop unit of an ERP unit code, or none when the mapping has no entry for it. */
export const symmyShopUnitOf = (code: string): Option.Option<SymmyShopUnit> =>
  Option.fromNullishOr(SYMMY_UNIT_TABLE.get(code.trim()));
