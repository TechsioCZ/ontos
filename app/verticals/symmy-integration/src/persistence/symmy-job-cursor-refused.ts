import { Schema } from 'effect';

/** A cursor that was not given for the job it is sent with. */
export class SymmyJobCursorRefused extends Schema.TaggedError<SymmyJobCursorRefused>()('SymmyJobCursorRefused', {}) {}
