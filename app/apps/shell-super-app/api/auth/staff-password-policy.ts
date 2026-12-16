/** Better Auth measures password length in UTF-16 code units. The minimum applies to writes, not sign-in. */
export const staffPasswordLimits = { maxPasswordLength: 128, minPasswordLength: 12 } as const;
