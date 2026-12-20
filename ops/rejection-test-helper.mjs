import { AssertionError } from 'node:assert';

// A broken fake, failed assertion or programming error is not an operational refusal.
export function operationalError(error) {
  if (error?.syscall || error instanceof URIError || error instanceof EvalError) return false;
  return error instanceof Error && ![AssertionError, TypeError, ReferenceError, RangeError, SyntaxError].some((kind) => error instanceof kind);
}
