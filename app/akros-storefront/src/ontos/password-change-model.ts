import { Option, Schema } from "effect";
import { flow } from "effect/Function";

/** Bounds the owner enforces (`COMMERCE_PORTAL_AUTH_POLICY.password`); the browser never decides the verdict. */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

const PasswordChange = Schema.Struct({
  currentPassword: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(PASSWORD_MAX_LENGTH),
  ),
  newPassword: Schema.String.check(
    Schema.isMinLength(PASSWORD_MIN_LENGTH),
    Schema.isMaxLength(PASSWORD_MAX_LENGTH),
  ),
});
export type PasswordChangeInput = typeof PasswordChange.Type;

/** Only the two declared fields survive; any other key is dropped rather than forwarded. */
export const passwordChangeInput = flow(
  Schema.decodeUnknownOption(PasswordChange),
  Option.getOrNull,
);
