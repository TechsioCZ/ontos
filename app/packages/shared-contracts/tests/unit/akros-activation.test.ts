import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { AkrosStorefrontOriginSchema } from '../../src/akros-activation.ts';

it('the activation origin must be an exact HTTPS origin', () => {
  expect(Schema.is(AkrosStorefrontOriginSchema)('https://obchod.example.cz')).toBe(true);
  expect(Schema.is(AkrosStorefrontOriginSchema)('https://obchod.example.cz:8443')).toBe(true);
  expect(Schema.is(AkrosStorefrontOriginSchema)('http://example.com')).toBe(false);
  expect(Schema.is(AkrosStorefrontOriginSchema)('https://obchod.example.cz/')).toBe(false);
  expect(Schema.is(AkrosStorefrontOriginSchema)('https://user@obchod.example.cz')).toBe(false);
});
