const DECIMAL = /^(?<whole>\d+)(?:\.(?<fraction>\d+))?$/u;

/**
 * The exact sum of two non-negative decimal amounts as owners write them, with as many fraction digits as the longer one.
 * Never a float: an amount that is no plain decimal has no sum.
 */
export const sumDecimals = (left: string, right: string): string | undefined => {
  const first = DECIMAL.exec(left);
  const second = DECIMAL.exec(right);
  if (first === null || second === null) {
    return undefined;
  }
  const scale = Math.max(first.groups?.['fraction']?.length ?? 0, second.groups?.['fraction']?.length ?? 0);
  const scaled = (parts: RegExpExecArray) =>
    BigInt(`${parts.groups?.['whole'] ?? '0'}${(parts.groups?.['fraction'] ?? '').padEnd(scale, '0')}`);
  const digits = (scaled(first) + scaled(second)).toString().padStart(scale + 1, '0');
  return scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
};
