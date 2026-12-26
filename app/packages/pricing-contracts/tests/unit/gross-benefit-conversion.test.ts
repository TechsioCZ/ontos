/** The GROSS to NET conversion of a Promotion benefit (w81, #1957, #894, #1808): exact, deterministic, from TAX's numbers only. */
import { describe, expect, it } from 'effect-rstest';

import { convertGrossBenefitsToNet } from '@app/pricing-contracts/domain/gross-benefit-conversion';
import type { GrossBenefitInput } from '@app/pricing-contracts/domain/gross-benefit-conversion';

const line = (
  occurrenceId: string,
  netAmount: string,
  grossAmount: string,
  grossBenefit: string,
): GrossBenefitInput => ({
  grossAmount,
  grossBenefit,
  netAmount,
  occurrenceId,
});

const converted = (inputs: readonly GrossBenefitInput[]) => {
  const result = convertGrossBenefitsToNet(inputs);
  if (result === undefined) {
    throw new Error('Expected a conversion');
  }
  return result;
};

const cents = (amount: number): string => (amount / 100).toString();

describe('Pricing converts a GROSS benefit to the NET effect from TAX numbers only', () => {
  it('states 1000 NET / 1210 GROSS with a 10 % benefit of 121 as a NET benefit of 100', () => {
    expect(converted([line('a', '1000', '1210', '121')])).toEqual([
      {
        grossAfter: '1089',
        grossBefore: '1210',
        grossBenefit: '121',
        netAfter: '900',
        netBefore: '1000',
        netBenefit: '100',
        occurrenceId: 'a',
      },
    ]);
  });

  it('applies the whole of a 100 % benefit to the whole NET line and never past it', () => {
    expect(converted([line('a', '1000', '1210', '1210')])[0]).toMatchObject({
      grossAfter: '0',
      netAfter: '0',
      netBenefit: '1000',
    });
    expect(converted([line('a', '1000', '1210', '0')])[0]).toMatchObject({
      grossAfter: '1210',
      netAfter: '1000',
      netBenefit: '0',
    });
  });

  it('allocates the rounding remainder by largest fraction, then stable occurrence id, so the lines add up', () => {
    // 3 x NET 3.33 / GROSS 4.03 (Tax 0.70 as TAX rounds 0.6993), a 10 % benefit of 0.403 each: exact NET 0.333 each.
    const result = converted([
      line('c', '3.33', '4.03', '0.403'),
      line('a', '3.33', '4.03', '0.403'),
      line('b', '3.33', '4.03', '0.403'),
    ]);
    // The exact total 0.999 rounds to 1.00 (half up): 0.33 + 0.33 + 0.33 and one more cent for the first by id.
    expect(Object.fromEntries(result.map(({ netBenefit, occurrenceId }) => [occurrenceId, netBenefit]))).toEqual({
      a: '0.34',
      b: '0.33',
      c: '0.33',
    });
    // The GROSS side is exact: each customer-visible GROSS line is its GROSS minus its GROSS benefit, to the last digit.
    expect(result.map(({ grossAfter }) => grossAfter)).toEqual(['3.627', '3.627', '3.627']);
  });

  it('rounds an exact half cent of the total up, as the CZK publication rule does', () => {
    // 0.005 NET exact on one line of 1.00 NET / 2.00 GROSS with a GROSS benefit of 0.01.
    expect(converted([line('a', '1', '2', '0.01')])[0]).toMatchObject({ netBenefit: '0.01' });
    expect(converted([line('a', '1', '2', '0.009')])[0]).toMatchObject({ netBenefit: '0' });
  });

  it('keeps a seller without VAT as an identity: NET equals GROSS, so the benefit is unchanged', () => {
    expect(converted([line('a', '500', '500', '50')])[0]).toMatchObject({ netAfter: '450', netBenefit: '50' });
  });

  it('refuses what TAX evidence cannot support instead of guessing', () => {
    expect(convertGrossBenefitsToNet([line('a', '1000', '1210', '1210.01')])).toBeUndefined();
    expect(convertGrossBenefitsToNet([line('a', '1300', '1210', '1')])).toBeUndefined();
    expect(convertGrossBenefitsToNet([line('a', '0', '0', '1')])).toBeUndefined();
    expect(convertGrossBenefitsToNet([line('a', '0', '0', '0')])).toEqual([
      expect.objectContaining({ netBenefit: '0', occurrenceId: 'a' }),
    ]);
  });

  it('keeps every line non-negative, the NET sum consistent with the GROSS benefit and the GROSS exact (property)', () => {
    let seed = 20_261_223;
    const draw = (bound: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % bound;
    };
    for (let round = 0; round < 600; round += 1) {
      const rate = [0, 10, 12, 15, 21][draw(5)] ?? 21;
      const inputs = Array.from({ length: 1 + draw(6) }, (_, index) => {
        const netCents = 1 + draw(2_000_000);
        const taxCents = Math.round((netCents * rate) / 100);
        const grossCents = netCents + taxCents;
        // A benefit of up to the whole GROSS line, at three decimals as a percentage of a cent-line yields.
        const benefitMills = draw(grossCents * 10 + 1);
        return line(`o${index}`, cents(netCents), cents(grossCents), (benefitMills / 1000).toString());
      });
      const result = converted(inputs);
      let exact = 0;
      let stated = 0;
      for (const [index, entry] of result.entries()) {
        const input = inputs[index];
        if (input === undefined) {
          throw new Error('Expected an input per line');
        }
        const [net, gross, benefit] = [Number(input.netAmount), Number(input.grossAmount), Number(input.grossBenefit)];
        const netBenefit = Number(entry.netBenefit);
        expect(netBenefit).toBeGreaterThanOrEqual(0);
        expect(netBenefit).toBeLessThanOrEqual(net + 1e-9);
        expect(Number(entry.netAfter)).toBeGreaterThanOrEqual(-1e-9);
        expect(Number(entry.grossAfter)).toBeCloseTo(gross - benefit, 9);
        const exactLine = (benefit * net) / gross;
        // Within one cent of the exact proportional NET benefit of the line, whichever way the remainder fell.
        expect(Math.abs(netBenefit - exactLine)).toBeLessThanOrEqual(0.01 + 1e-9);
        exact += exactLine;
        stated += netBenefit;
      }
      // The lines add up to the exact total, rounded once to the cent.
      expect(Math.abs(stated - exact)).toBeLessThanOrEqual(0.005 + 1e-6);
      expect(converted(inputs)).toEqual(result);
    }
  });
});
