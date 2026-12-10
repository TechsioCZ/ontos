import { readFileSync } from 'node:fs';

import { expect, it } from 'effect-rstest';

import { hasGeneratedOperationGatewayContract } from '../generated-module-api-boundary.mts';

const audience = 'commerce-customer-context';
const source = readFileSync(
  new URL('../../packages/customer-payment-term-contracts/src/api/action-gateway.ts', import.meta.url),
  'utf-8',
).replaceAll('\r\n', '\n');

it('proves the actual package operation gateway with Git and Windows line endings', () => {
  for (const newline of ['\n', '\r\n']) {
    expect(hasGeneratedOperationGatewayContract(source.replaceAll('\n', newline), audience)).toBe(true);
  }
});

it('refuses forged gateway audiences and non-native issuers with either line ending', () => {
  for (const invalid of [
    source.replace("ACTION_GATEWAY_AUDIENCE = 'commerce-customer-context'", "ACTION_GATEWAY_AUDIENCE = 'other-owner'"),
    source.replace("from '@app/shared-contracts'", "from 'foreign-runtime'"),
    `${source}\noperationGateway = foreign;\n`,
    `${source}\nObject.assign(operationGateway, { invoke: foreign });\n`,
  ]) {
    expect(invalid).not.toBe(source);
    for (const newline of ['\n', '\r\n']) {
      expect(hasGeneratedOperationGatewayContract(invalid.replaceAll('\n', newline), audience)).toBe(false);
    }
  }
});
