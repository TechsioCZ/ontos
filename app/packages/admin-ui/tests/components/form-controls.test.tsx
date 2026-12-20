import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'effect-rstest';
import { FormInput, FormTextarea } from '../../src/form-controls.tsx';

afterEach(cleanup);

it('keeps native validation when a required label is overridden', () => {
  const nameId = 'name';
  const noteId = 'note';
  render(
    <form>
      <FormInput id={nameId} label={nameId} required requiredLabel="" />
      <FormTextarea id={noteId} label={noteId} required />
    </form>,
  );
  const controls = screen.getAllByRole<HTMLInputElement | HTMLTextAreaElement>('textbox');
  expect(controls).toHaveLength(2);
  for (const control of controls) {
    expect(control.labels).toHaveLength(1);
    expect(control.validity.valueMissing).toBe(true);
  }
});
