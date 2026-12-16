import './server-only.ts';
import { Redacted } from 'effect';

/** A cause that may carry a request or a credential is kept redacted, so a log or a trace shows none of it. */
export const withheldCause = (cause: unknown): Redacted.Redacted<unknown> => Redacted.make(cause);
