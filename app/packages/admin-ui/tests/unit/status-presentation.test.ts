import { describe, expect, it } from 'effect-rstest';
import { statusPresentation } from '../../src/status-presentation.ts';

describe('statusPresentation', () => {
  it('maps domain values to severity variants', () => {
    expect(statusPresentation('payment', 'OVERDUE').variant).toBe('danger');
    expect(statusPresentation('task', 'DONE').variant).toBe('success');
    expect(statusPresentation('order', 'NEW').variant).toBe('warning');
    expect(statusPresentation('stock-movement', 'ADJUSTMENT').variant).toBe('warning');
  });

  it('treats unknown and inherited keys as neutral', () => {
    expect(statusPresentation('task', 'MYSTERY').variant).toBe('neutral');
    expect(statusPresentation('task', 'constructor').variant).toBe('neutral');
  });
});
