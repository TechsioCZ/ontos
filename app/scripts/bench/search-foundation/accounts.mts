import { Effect, FileSystem, Schema } from 'effect';

import { CapacityTargetError } from './targets.mts';

/*
 * The owner's DEV account files: the local `~/.config/ontos-dev/accounts.json` (`accounts[]`) and the
 * `DEV_EXTRA_ACCOUNTS_JSON` bundle (`tenants[].accounts[]`) carry the same email and password members. Passwords are
 * decoded as redacted values and used only as sign-in bodies; nothing here prints one.
 */

const AccountEntrySchema = Schema.Struct({
  email: Schema.String,
  password: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1))),
});

const AccountsFileSchema = Schema.Union([
  Schema.Struct({ accounts: Schema.Array(AccountEntrySchema) }),
  Schema.Struct({ tenants: Schema.Array(Schema.Struct({ accounts: Schema.Array(AccountEntrySchema) })) }),
]);

const accountEntries = (file: typeof AccountsFileSchema.Type) =>
  'accounts' in file ? file.accounts : file.tenants.flatMap(({ accounts }) => accounts);

/** Every password of the accounts file by email. */
export const readPasswords = Effect.fn('SearchCapacity.readPasswords')(function* readPasswords(accountsPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs
    .readFileString(accountsPath)
    .pipe(Effect.mapError(() => new CapacityTargetError({ reason: 'the accounts file cannot be read' })));
  const file = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AccountsFileSchema))(text).pipe(
    Effect.mapError(() => new CapacityTargetError({ reason: 'the accounts file is not an account list' })),
  );
  return new Map(accountEntries(file).map(({ email, password }) => [email, password] as const));
});
