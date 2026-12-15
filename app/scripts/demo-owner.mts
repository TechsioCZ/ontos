import { Config, Effect, FileSystem, Redacted, Schema } from 'effect';
import { stableUuid } from '../packages/core-runtime/src/access/catalog/stable-id.ts';

/** Supply the existing non-production installer with one owner, never a shared demo account. */
export const demoOwnerFile = Effect.gen(function* demoOwnerFile() {
  const fs = yield* FileSystem.FileSystem;
  const origin = yield* Config.String('ONTOS_PUBLIC_ORIGIN');
  const email = yield* Config.String('DEMO_OWNER_EMAIL');
  const password = yield* Config.Redacted('DEMO_OWNER_PASSWORD');
  const id = (kind: string) => stableUuid(`main-demo:${origin}:${kind}`);
  const account = {
    authBindingId: id('binding'),
    displayName: 'Demo Owner',
    email,
    grants: { owner: true, roles: ['full_access'] },
    password: Redacted.value(password),
    principalId: id('owner'),
  };
  const tenant = {
    accounts: [account],
    defaultLocale: 'cs',
    displayName: 'OntOS Main',
    legalEntity: {
      legalEntityId: id('company'),
      legalName: 'OntOS Main',
      registrationCountry: 'CZ',
      registrationNumber: 'DEMO-001',
    },
    moduleStateId: id('module'),
    slug: 'main-demo',
    tenantId: id('tenant'),
  };
  const file = yield* fs.makeTempFileScoped();
  yield* fs.chmod(file, 0o600);
  const text = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
    retiredAccountEmails: [],
    retiredTenants: [],
    schemaVersion: 2,
    tenants: [tenant],
  });
  yield* fs.writeFileString(file, text, { mode: 0o600 });
  return file;
});
