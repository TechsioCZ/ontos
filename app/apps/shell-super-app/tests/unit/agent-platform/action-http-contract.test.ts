import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ShellAuthenticationApi } from '../../../shared/browser-api.ts';

const { endpoints } = ShellAuthenticationApi.groups.agentPlatform;

for (const endpoint of [endpoints.submitAgentProposals, endpoints.agentDecide, endpoints.agentRevert]) {
  it(`${endpoint.identifier} requires a bounded idempotency key`, () => {
    const schema = endpoint.headers;
    if (schema === undefined) {
      expect.unreachable('A proposal mutation must validate its headers');
    }
    expect(Schema.is(schema)({})).toBe(false);
    expect(Schema.is(schema)({ 'idempotency-key': '' })).toBe(false);
    expect(Schema.is(schema)({ 'idempotency-key': 'x'.repeat(201) })).toBe(false);
    expect(Schema.is(schema)({ 'idempotency-key': 'x'.repeat(200) })).toBe(true);
    const input = { 'idempotency-key': 'intent', 'x-api-key': 'credential' };
    expect(Schema.decodeUnknownSync(Schema.toType(schema))(input)).toMatchObject(
      endpoint.identifier === 'submitAgentProposals' ? input : { 'idempotency-key': 'intent' },
    );
  });
}
