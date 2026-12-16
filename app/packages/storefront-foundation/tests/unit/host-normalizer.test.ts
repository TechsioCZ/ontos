import { expect, it } from 'effect-rstest';

import { HOST_NORMALIZER_VERSION, normalizeHost } from '@app/storefront-foundation/host';
import { NormalizedHostSchema } from '@app/storefront-url-contracts';
import { Result, Schema } from 'effect';

/** Each row: what a Host header or an operator states, and the one spelling every caller reduces it to. */
const accepted: readonly (readonly [string, string])[] = [
  ['shop.example.cz', 'shop.example.cz'],
  ['Shop.Example.CZ', 'shop.example.cz'],
  ['SHOP.EXAMPLE.CZ.', 'shop.example.cz'],
  ['shop.example.cz.', 'shop.example.cz'],
  ['shop.example.cz:443', 'shop.example.cz'],
  ['shop.example.cz.:443', 'shop.example.cz'],
  ['shop.example.cz:1', 'shop.example.cz'],
  ['shop.example.cz:65535', 'shop.example.cz'],
  ['localhost', 'localhost'],
  ['localhost:3000', 'localhost'],
  ['a.b', 'a.b'],
  ['xn--caf-dma.example.cz', 'xn--caf-dma.example.cz'],
  ['XN--CAF-DMA.EXAMPLE.CZ', 'xn--caf-dma.example.cz'],
  ['café.example.cz', 'xn--caf-dma.example.cz'],
  ['Café.Example.CZ.', 'xn--caf-dma.example.cz'],
  ['obchod.příklad.cz', 'obchod.xn--pklad-zsa96e.cz'],
  ['ｓｈｏｐ.example.cz', 'shop.example.cz'],
  ['shop-1.example.cz', 'shop-1.example.cz'],
  ['1shop.example.cz', '1shop.example.cz'],
  ['shop.1a', 'shop.1a'],
  ['shop.a1', 'shop.a1'],
  ['9-9a.example.cz', '9-9a.example.cz'],
];

/** Each row: input and the reason it is refused, so a caller can tell a wildcard from an address literal. */
const refused: readonly (readonly [string, string])[] = [
  ['', 'EMPTY'],
  ['.', 'INVALID_LABEL'],
  [':443', 'EMPTY'],
  [' shop.example.cz', 'INVALID_CHARACTER'],
  ['shop.example.cz ', 'INVALID_CHARACTER'],
  ['shop .example.cz', 'INVALID_CHARACTER'],
  ['shop.example.cz\n', 'INVALID_CHARACTER'],
  ['shop.example.cz\u0000', 'INVALID_CHARACTER'],
  ['%73hop.example.cz', 'INVALID_CHARACTER'],
  ['sh_op.example.cz', 'INVALID_CHARACTER'],
  ['shop.example.cz。', 'INVALID_CHARACTER'],
  ['*.example.cz', 'WILDCARD'],
  ['shop.*.example.cz', 'WILDCARD'],
  ['*', 'WILDCARD'],
  ['shop.example.cz/', 'INVALID_CHARACTER'],
  ['shop.example.cz/path', 'INVALID_CHARACTER'],
  ['shop.example.cz?x=1', 'INVALID_CHARACTER'],
  ['shop.example.cz#x', 'INVALID_CHARACTER'],
  ['user@shop.example.cz', 'INVALID_CHARACTER'],
  ['https://shop.example.cz', 'INVALID_PORT'],
  [String.raw`shop.example.cz\evil.example.cz`, 'INVALID_CHARACTER'],
  ['shop.example.cz,evil.example.cz', 'INVALID_CHARACTER'],
  ['127.0.0.1', 'IP_ADDRESS'],
  ['127.0.0.1:8080', 'IP_ADDRESS'],
  ['127.1', 'IP_ADDRESS'],
  ['0x7f.0.0.1', 'IP_ADDRESS'],
  ['2130706433', 'IP_ADDRESS'],
  ['[::1]', 'IP_ADDRESS'],
  ['[::1]:80', 'IP_ADDRESS'],
  ['::1', 'IP_ADDRESS'],
  ['shop.example.cz:', 'INVALID_PORT'],
  ['shop.example.cz:0', 'INVALID_PORT'],
  ['shop.example.cz:65536', 'INVALID_PORT'],
  ['shop.example.cz:abc', 'INVALID_PORT'],
  ['shop.example.cz:-1', 'INVALID_PORT'],
  ['shop.example.cz:80:80', 'INVALID_PORT'],
  ['shop.example.cz:０８０', 'INVALID_PORT'],
  // A last label with no letter is never a top-level domain: these were claimable, and never served.
  ['shop.1-2', 'INVALID_LABEL'],
  ['a.9-9', 'INVALID_LABEL'],
  ['x.0-0', 'INVALID_LABEL'],
  ['1-2', 'INVALID_LABEL'],
  ['shop.example.1-2.', 'INVALID_LABEL'],
  // A last label that is a hexadecimal number reads as an IPv4 number to the URL parser; so does a malformed punycode label.
  ['a.0x', 'INVALID_LABEL'],
  ['a.b.0x', 'INVALID_LABEL'],
  ['shop.0xff', 'INVALID_LABEL'],
  ['0x', 'IP_ADDRESS'],
  ['xn--a.cz', 'INVALID_LABEL'],
  ['127.0.0.2', 'IP_ADDRESS'],
  ['127.0.0.2.', 'IP_ADDRESS'],
  ['256.256.256.256', 'INVALID_LABEL'],
  ['a..b', 'INVALID_LABEL'],
  ['.example.cz', 'INVALID_LABEL'],
  ['example.cz..', 'INVALID_LABEL'],
  ['-a.example.cz', 'INVALID_LABEL'],
  ['a-.example.cz', 'INVALID_LABEL'],
  ['xn--.example.cz', 'INVALID_LABEL'],
  [`${'a'.repeat(64)}.example.cz`, 'INVALID_LABEL'],
  [`${'a.'.repeat(130)}cz`, 'TOO_LONG'],
];

const outcome = (input: string) => normalizeHost(input);
const spelling = (input: string): string | undefined => {
  const result = outcome(input);
  return Result.isSuccess(result) ? result.success : undefined;
};
const reason = (input: string): string | undefined => {
  const result = outcome(input);
  return Result.isFailure(result) ? result.failure.reason : undefined;
};

it('states the version every claim and every request resolution is made with', () => {
  expect(HOST_NORMALIZER_VERSION).toBe(1);
});

it.each(accepted)('reduces %s to its one spelling %s', (input, expected) => {
  expect(spelling(input)).toBe(expected);
});

it.each(refused)('refuses %s as %s and names no fallback host', (input, expectedReason) => {
  expect(reason(input)).toBe(expectedReason);
  expect(spelling(input)).toBeUndefined();
});

it('only ever produces what the shared contract accepts as a normalized host', () => {
  for (const [input] of accepted) {
    expect(Schema.is(NormalizedHostSchema)(spelling(input))).toBe(true);
  }
});

it('is idempotent: a spelling it produced is its own spelling', () => {
  for (const [, expected] of accepted) {
    expect(spelling(expected)).toBe(expected);
  }
});

it('agrees with the shared contract on every vector: what the contract accepts is a fixed point, nothing else is', () => {
  for (const candidate of [
    ...accepted.flatMap(([input, expected]) => [input, expected]),
    ...refused.map(([input]) => input),
  ]) {
    const normalizedAlready = Schema.is(NormalizedHostSchema)(candidate);
    expect(normalizedAlready).toBe(spelling(candidate) === candidate);
  }
});

it('keeps two spellings of one host apart from two different hosts', () => {
  expect(spelling('Shop.Example.CZ')).toBe(spelling('shop.example.cz.:443'));
  expect(spelling('shop.example.cz')).not.toBe(spelling('shop.example.sk'));
  expect(spelling('shop.example.cz')).not.toBe(spelling('shop-example.cz'));
});

/** A deterministic generator over the characters that matter to a host spelling, so a failure replays. */
const randomInputs = (count: number): readonly string[] => {
  const alphabet = ['a', 'b', 'z', '0', '1', '9', '-', '.', '.', 'x', 'n', ':', 'é', 'A', ' ', '*', '_'];
  let state = 20_261_211;
  const next = (bound: number): number => {
    // A linear congruential step; the product stays below 2 ** 53, so the arithmetic is exact.
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state % bound;
  };
  return Array.from({ length: count }, () =>
    Array.from({ length: 1 + next(14) }, () => alphabet[next(alphabet.length)] ?? 'a').join(''),
  );
};

it('is the one validator: the shared contract and the normalizer agree on every random input', () => {
  const inputs = [...randomInputs(20_000), 'shop.1-2', 'a.9-9', 'x.0-0', '127.0.0.2', 'shop.example.cz'];
  for (const input of inputs) {
    const normalized = spelling(input);
    expect(Schema.is(NormalizedHostSchema)(input), input).toBe(normalized === input);
    if (normalized !== undefined) {
      expect(Schema.is(NormalizedHostSchema)(normalized), input).toBe(true);
    }
  }
});
