import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, rs } from 'effect-rstest';
import { SaveBar } from '../../src/save-bar.tsx';

afterEach(cleanup);

for (const status of [
  'idle',
  'ready',
  'dirty',
  'invalid',
  'saving',
  'saved',
  'proposed',
  'error',
  'conflict',
  'reload-required',
] as const) {
  it(`routes the available draft actions in ${status}`, () => {
    const save = rs.fn<() => void>();
    const latest = rs.fn<() => void>();
    const reload = rs.fn<() => void>();
    const { container } = render(
      <SaveBar onReloadKeepingDrafts={reload} onReloadLatest={latest} onSave={save} status={status} />,
    );
    const buttons = screen.getAllByRole<HTMLButtonElement>('button');
    const primary = buttons.at(-1);
    if (primary === undefined) {
      expect.unreachable('Missing draft action');
    }
    expect(primary.type).toBe('button');
    expect(primary.closest<HTMLElement>('[data-save-state]')?.dataset['saveState']).toBe(status);
    expect(primary.getAttribute('aria-busy')).toBe(status === 'saving' ? 'true' : null);
    const region = container.querySelector('[aria-live="polite"]');
    expect(region).not.toBeNull();
    expect(buttons).toHaveLength(status === 'conflict' || status === 'reload-required' ? 2 : 1);
    for (const button of buttons) {
      expect(region?.contains(button)).toBe(button !== primary);
      if (status !== 'saving') {
        fireEvent.click(button);
      }
    }
    expect(save).toHaveBeenCalledTimes(['ready', 'dirty', 'error', 'reload-required'].includes(status) ? 1 : 0);
    expect(latest).toHaveBeenCalledTimes(status === 'conflict' ? 1 : 0);
    expect(reload).toHaveBeenCalledTimes(status === 'reload-required' ? 1 : 0);
  });
}
