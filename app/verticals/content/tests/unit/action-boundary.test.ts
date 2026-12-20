import { describe, expect, it } from 'effect-rstest';

import { ACTION_GATEWAY_AUDIENCE as principalAudience } from '../../api/auth/action-principal.ts';
import { ACTION_GATEWAY_AUDIENCE as gatewayAudience } from '../../src/api/action-gateway.ts';

describe('Content Shell-user Action boundary', () => {
  it('accepts and issues assertions for the content audience only', () => {
    expect(principalAudience).toBe('content');
    expect(gatewayAudience).toBe(principalAudience);
  });
});
