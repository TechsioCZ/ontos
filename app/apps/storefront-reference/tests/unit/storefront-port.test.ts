import { Option, Result } from 'effect';
import { expect, it } from 'effect-rstest';

import { readStorefrontPort } from '../../server/storefront-port.ts';

it('reads a configured TCP port and leaves an absent one to the default', () => {
  expect(readStorefrontPort('4181')).toEqual(Result.succeed(Option.some(4181)));
  expect(readStorefrontPort('65535')).toEqual(Result.succeed(Option.some(65_535)));
  expect(readStorefrontPort()).toEqual(Result.succeed(Option.none()));
});

it('refuses a value that names no TCP port, an empty one included, and says which', () => {
  for (const value of ['', ' ', 'abc', '0', '-1', '4180.5', '65536', 'Infinity']) {
    expect(Result.getFailure(readStorefrontPort(value)).pipe(Option.map(({ message }) => message)), value).toEqual(
      Option.some(`STOREFRONT_PORT "${value}" is not a TCP port`),
    );
  }
});
