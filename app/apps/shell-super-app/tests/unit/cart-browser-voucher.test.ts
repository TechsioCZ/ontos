import { StorefrontCartReadResponseSchema } from '@app/commerce-storefront-api-contracts/carts';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  expectedReply,
  voucherReadMismatch,
  voucherReply,
  voucherScreen,
} from '../support/storefront-acceptance/cart/browser-voucher.ts';

const terms = ['Zboží před daní', 'Sleva s DPH (již započtena)', 'Daň', 'Doprava', 'Cena s DPH (bez dopravy)'];
const values = ['90,00 Kč', '12,1000\u00A0Kč', '18,90\u202FKč', 'unknown', '108,90 Kč'];
const line = ['Částka: 90,00 Kč'];

const id = 'bf46619c-028b-431d-9d6c-85362e2daee0';
const read = (amount: string, amountBasis: string) =>
  Schema.decodeUnknownSync(StorefrontCartReadResponseSchema)({
    amounts: {
      currencyCode: 'CZK',
      displayMode: 'GROSS',
      lines: [{ amount: '90.000', lineId: id }],
      tax: { amount: '18.9', currencyCode: 'CZK', kind: 'TAX_AMOUNT' },
      termsRef: 'terms',
      total: '90',
      voucher: { discount: { amount, amountBasis, currencyCode: 'CZK' }, kind: 'APPLIED' },
    },
    cartId: id,
    choices: { vouchers: { cartVoucherId: id, product: [] } },
    lines: [{ lineId: id, productId: id, quantity: { amount: '1', unitId: id }, variantId: id }],
    readiness: { blockers: [], state: 'READY' },
    revision: 2,
    state: 'OPEN_CART',
  });

const mismatch = (amount: string, basis: string) => {
  const cart = read(amount, basis);
  return cart.state === 'OPEN_CART' ? voucherReadMismatch('apply', cart) : ['state'];
};

describe('the hosted Guest voucher proof', () => {
  it('requires a returning browser to read the same discounted totals before editing, not apply the code again', () => {
    expect(expectedReply('resume')).toEqual({ code: 'OPEN_CART', refusal: 'NONE', status: 200 });
    expect(voucherScreen('resume', terms, values, line, '1').mismatch).toEqual([]);
    expect(voucherScreen('resume', terms, values.with(4, '121,00 Kč'), line, '1').mismatch).toEqual(['gross']);
    const cart = read('12.1', 'GROSS');
    if (cart.state !== 'OPEN_CART') {
      throw new Error('Expected the Guest Cart');
    }
    expect(voucherReadMismatch('resume', cart)).toEqual([]);
    expect(voucherReadMismatch('resume', { ...cart, choices: { vouchers: { product: [] } } })).toContain('discount');
  });

  it('requires the gross saving alongside the net, VAT, gross and line, preserving every significant digit', () => {
    expect(voucherScreen('apply', terms, values, line, '1')).toEqual({
      mismatch: [],
      money: {
        basis: 'GROSS',
        discount: '12.10',
        gross: '108.90',
        line: '90.00',
        net: '90.00',
        quantity: '1',
        tax: '18.90',
      },
    });
    for (const wrong of ['−12,10 Kč', '12,10001 Kč', '12,10 €', '112,10 Kč', '12,1 Kč']) {
      expect(voucherScreen('apply', terms, values.with(1, wrong), line, '1').mismatch).toEqual(['discount']);
    }
    expect(voucherScreen('apply', terms.with(1, 'Sleva bez DPH (již započtena)'), values, line, '1').mismatch).toEqual([
      'basis',
    ]);
    expect(voucherScreen('apply', terms.with(1, 'Sleva'), values, line, '1').mismatch).toEqual(['basis']);
    expect(
      voucherScreen('reload', terms, values.with(4, '96,80 Kč').with(2, '21,00 Kč').with(0, '100,00 Kč'), [], '2')
        .mismatch,
    ).toEqual(['gross', 'line', 'net', 'quantity', 'tax']);
  });

  it('requires the benefit and tax to scale with quantity, then return to the exact single-unit state', () => {
    const two = ['180,00 Kč', '24,20 Kč', '37,80 Kč', 'unknown', '217,80 Kč'];
    const twoLine = ['Částka: 180,00 Kč'];
    expect(voucherScreen('double', terms, two, twoLine, '2').mismatch).toEqual([]);
    expect(voucherScreen('double', terms, two.with(1, '12,10 Kč'), twoLine, '2').mismatch).toEqual(['discount']);
    expect(voucherScreen('restore', terms, values, line, '1').mismatch).toEqual([]);
    expect(voucherScreen('refuse', terms, values, line, '1').mismatch).toEqual([]);
  });

  it('rejects a second discount and any residue after removal, even with correct totals', () => {
    expect(voucherScreen('apply', [...terms, 'Sleva'], [...values, '12,10 Kč'], line, '1').mismatch).toEqual(['rows']);
    const baseline = ['100,00 Kč', '12,10 Kč', '21,00 Kč', 'unknown', '121,00 Kč'];
    const original = ['Částka: 100,00 Kč'];
    expect(voucherScreen('remove', terms, baseline, original, '1').mismatch).toEqual(['basis', 'discount']);
    expect(voucherScreen('reopen', terms.toSpliced(1, 1), baseline.toSpliced(1, 1), original, '1').mismatch).toEqual(
      [],
    );
  });

  it('requires D24 to report the held, applied, gross benefit; a label and a held choice alone prove nothing', () => {
    expect(mismatch('12.1', 'GROSS')).toEqual([]);
    expect(mismatch('12.1001', 'GROSS')).toEqual(['discount']);
    expect(mismatch('12.1', 'NET_TAX_EXCLUSIVE')).toEqual(['basis']);
  });

  it('fails a read that retained the choice but omitted or declined the benefit, even if its net still looks right', () => {
    const cart = read('12.1', 'GROSS');
    if (cart.state !== 'OPEN_CART' || cart.amounts === undefined) {
      throw new Error('The public contract must expose an open Cart with amounts');
    }
    const { voucher: _voucher, ...without } = cart.amounts;
    expect(voucherReadMismatch('reload', { ...cart, amounts: without })).toEqual(['basis', 'discount']);
    expect(
      voucherReadMismatch('reload', { ...cart, amounts: { ...without, voucher: { kind: 'NOT_APPLIED' } } }),
    ).toEqual(['basis', 'discount']);
    expect(
      voucherReadMismatch('refuse', {
        ...cart,
        amounts: { ...cart.amounts, tax: { amount: '21', currencyCode: 'CZK', kind: 'TAX_AMOUNT' } },
      }),
    ).toEqual(['tax']);
    expect(voucherReadMismatch('remove', { ...cart, amounts: without })).toContain('discount');
  });

  it('reports an exact known code and refusal, never arbitrary strings from the answer or the page', () => {
    expect(
      voucherReply(
        422,
        JSON.stringify({ code: 'ACTION_INVALID_INPUT', detail: 'private', refusal: 'VOUCHER_BASIS_MISSING' }),
      ),
    ).toEqual({
      code: 'ACTION_INVALID_INPUT',
      refusal: 'VOUCHER_BASIS_MISSING',
      status: 422,
    });
    expect(voucherReply(422, JSON.stringify({ code: 'LOOKS_LIKE_A_CODE', refusal: 'NOT_A_REAL_CODE' }))).toEqual({
      code: 'UNKNOWN',
      refusal: 'UNKNOWN',
      status: 422,
    });
    expect(voucherReply(200, JSON.stringify({ code: 'UPDATED' })).code).toBe('UNKNOWN');
    expect(voucherReply(200, JSON.stringify({ code: 'SENSITIVE', outcome: 'UPDATED' })).code).toBe('UNKNOWN');
    expect(voucherReply(422, JSON.stringify({ outcome: 'ACTION_INVALID_INPUT' })).code).toBe('UNKNOWN');
    expect(voucherReply(503, '<main>private</main>')).toEqual({ code: 'UNKNOWN', refusal: 'NONE', status: 503 });
    expect(JSON.stringify(voucherScreen('apply', ['private'], ['private'], ['private'], 'private'))).not.toContain(
      'private',
    );
  });
});
