import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'effect-rstest';
import { FormInput, FormTextarea } from '../../src/form-controls.tsx';

afterEach(cleanup);

it('keeps native validation when a required label is overridden', () => {
  render(
    <form>
      <FormInput id="name" label="Name" required requiredLabel="" />
      <FormTextarea id="note" label="Note" required />
    </form>,
  );
  const controls = screen.getAllByRole<HTMLInputElement | HTMLTextAreaElement>('textbox');
  expect(controls).toHaveLength(2);
  for (const control of controls) {
    expect(control.labels).toHaveLength(1);
    expect(control.validity.valueMissing).toBe(true);
  }
});
