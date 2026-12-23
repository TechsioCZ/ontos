import { describe, expect, it } from 'effect-rstest';

import { ACTION_GATEWAY_AUDIENCE as principalAudience } from '../../api/auth/action-principal.ts';
import { ACTION_GATEWAY_AUDIENCE as gatewayAudience } from '../../src/api/action-gateway.ts';

describe('Communications Shell-user Action boundary', () => {
  it('accepts and issues assertions for the communications audience only', () => {
    expect(principalAudience).toBe('communications');
    expect(gatewayAudience).toBe(principalAudience);
  });
});
