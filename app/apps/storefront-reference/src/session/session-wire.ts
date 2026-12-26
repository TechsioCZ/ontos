import { Schema } from 'effect';

/*
 * What the sign-in page and the application's own backend say to each other (E29 #1998). Browser and server both read
 * this file, so it imports nothing server-only. It names no credential in an answer: a session lives in the HttpOnly
 * cookie the backend sets, and a password only ever travels in the request that signs in.
 */

export const SignInRequestSchema = Schema.Struct({
  email: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(320)),
  password: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
});

/** Why the portal did not accept a sign-in; every one is the customer's to act on. */
export const SignInReasonSchema = Schema.Literals([
  'ACCOUNT_DISABLED',
  'AUTHENTICATION_FAILED',
  'INVALID',
  'MFA_NOT_SUPPORTED',
  'RATE_LIMITED',
  'SESSION_LIMIT_REACHED',
  'VERIFICATION_REQUIRED',
]);
export type SignInReason = typeof SignInReasonSchema.Type;

export const SignInAnswerSchema = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal('SIGNED_IN') }),
  Schema.Struct({
    outcome: Schema.Literal('REFUSED'),
    reason: SignInReasonSchema,
    retryAfterSeconds: Schema.optionalKey(Schema.Int),
  }),
  Schema.Struct({ outcome: Schema.Literal('UNAVAILABLE') }),
]);
export type SignInAnswer = typeof SignInAnswerSchema.Type;

/** `revoked`: the portal confirmed it ended the session; the browser forgot it either way. */
export const SignOutAnswerSchema = Schema.Struct({ outcome: Schema.Literal('SIGNED_OUT'), revoked: Schema.Boolean });

/** Whether the browser holds a session; the session is not judged here, only the next read of the owner does that. */
export const SessionStateSchema = Schema.Struct({ signedIn: Schema.Boolean });
