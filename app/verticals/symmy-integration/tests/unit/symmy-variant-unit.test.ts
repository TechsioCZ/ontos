import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmyShopUnitSchema, symmyShopUnitOf } from '../../shared/domain/symmy-variant-unit.ts';

describe('Symmy variant unit mapping', () => {
  it('maps each listed ERP unit code to the shop unit of the same name', () => {
    for (const code of ['ks', 'm', 'kg', 'l', 'bal', 'pár', 'sada']) {
      expect(symmyShopUnitOf(code)).toEqual(Option.some(code));
    }
  });

  it('maps the ERP spelling of a piece to ks', () => {
    expect(symmyShopUnitOf('St.')).toEqual(Option.some('ks'));
  });

  it('gives no unit for a code the mapping does not list, and never guesses one', () => {
    for (const code of ['hod', 'KS', 'Ks', 'pcs', 'constructor', '__proto__', '']) {
      expect(symmyShopUnitOf(code)).toEqual(Option.none());
    }
  });

  it('ignores the spaces around a code', () => {
    expect(symmyShopUnitOf('  m ')).toEqual(Option.some('m'));
  });

  it('holds only shop units the mapping can return', () => {
    for (const unit of ['ks', 'm', 'kg', 'l', 'bal', 'pár', 'sada']) {
      expect(Schema.is(SymmyShopUnitSchema)(unit)).toBe(true);
    }
    expect(Schema.is(SymmyShopUnitSchema)('hod')).toBe(false);
  });
});
