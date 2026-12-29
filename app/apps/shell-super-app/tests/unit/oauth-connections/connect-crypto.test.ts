import { pageCarrierCatalog, subjectInspectionFixture } from '../oauth-connections-admin/subject-inspection.fixture.ts';
import { shellTestScope } from '../../support/access-decision-double.ts';
// @rstest-environment node
import { ContextAccess, OAuthGrantRegistry } from '@app/core-runtime';
import { ActionAuthority } from '@app/core-runtime/actions/runtime-wiring';
import { ConnectDraftRequestSchema } from '@app/shared-contracts/oauth-connections';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { makeInstalledModuleCatalogLayer } from '../../../api/modules/installed-module-catalog.ts';
import { createDraft } from '../../../api/oauth-connections/connect-service.ts';
import type { ConnectSession } from '../../../api/oauth-connections/connect-service.ts';
import { OAuthFlow } from '../../../api/oauth-connections/oauth-flow.ts';
import { grantRegistryFixture, retainedGrant } from './grant-registry-fixture.ts';
import { agentConnectionStoreDouble, unusedPeopleCommandsLayer } from '../../support/agent-connection-store-double.ts';

const session: ConnectSession = {
  activeLegalEntityId: retainedGrant.legalEntityId,
  authBindingId: retainedGrant.authBindingId ?? undefined,
  companies: [{ legalEntityId: retainedGrant.legalEntityId, legalName: 'Company' }],
  displayName: 'Person',
  principalId: retainedGrant.userPrincipalId,
  scope: shellTestScope({
    legalEntityId: retainedGrant.legalEntityId,
    principalId: retainedGrant.userPrincipalId,
    tenantId: retainedGrant.tenantId,
  }),
  sessionId: retainedGrant.sessionId ?? '',
  tenantId: retainedGrant.tenantId,
  userId: retainedGrant.userId,
};

const fixture = (previousProfileId: Option.Option<string>) =>
  Effect.gen(function* draftFixture() {
    const request = yield* Schema.decodeEffect(ConnectDraftRequestSchema)({
      actingPrincipalId: null,
      legalEntityId: retainedGrant.legalEntityId,
      modules: 'all',
      oauthQuery: 'verified-query',
      writePolicy: 'read_only',
    });
    // One readable module, so a draft for `all` is within the person's authority and reaches the profile step.
    const { snapshot } = yield* pageCarrierCatalog(['work.tasks']);
    const inserted: string[] = [];
    let uuidCalls = 0;
    const random = SecureRandom.make((size) => {
      uuidCalls += 1;
      return new Uint8Array(size).fill(7);
    });
    const inspection = subjectInspectionFixture({
      capabilities: [{ key: 'work.tasks.page.open', modes: ['run'] }],
      snapshot,
      subjects: [
        {
          legalEntityId: retainedGrant.legalEntityId,
          principalId: retainedGrant.userPrincipalId,
          tenantId: retainedGrant.tenantId,
        },
      ],
    });
    const dependencies = (yield* Layer.build(
      Layer.mergeAll(
        inspection.layer,
        agentConnectionStoreDouble().layer,
        unusedPeopleCommandsLayer,
        makeInstalledModuleCatalogLayer(Effect.succeed(snapshot)),
        Layer.mock(ContextAccess, { modules: () => Effect.succeed([]) }),
        Layer.mock(ActionAuthority, { checkActionAuthorities: () => Effect.succeed([]) }),
      ),
    )).pipe(
      Context.add(SecureRandom.SecureRandom, random),
      Context.add(OAuthFlow, {
        deleteGrantTokens: () => Effect.die('Unexpected token deletion'),
        findClient: () =>
          Effect.succeed(
            Option.some({ clientId: retainedGrant.clientId, logoUri: null, name: retainedGrant.clientName }),
          ),
        verifyQuery: () =>
          Effect.succeed({
            agent: null,
            clientId: retainedGrant.clientId,
            company: null,
            redirectUri: 'https://client.example/callback',
            resource: null,
            scope: 'ontos',
            state: null,
          }),
      }),
      Context.add(
        OAuthGrantRegistry,
        grantRegistryFixture({
          findPreviousProfileId: () => Effect.succeed(previousProfileId),
          insertDraftGrant: (input) =>
            Effect.sync(() => {
              inserted.push(input.profileId);
              return { ...retainedGrant, ...input, status: 'draft' };
            }),
        }),
      ),
    );
    return {
      inserted,
      run: createDraft(session, request).pipe(Effect.provideContext(dependencies)),
      uuidCalls: () => uuidCalls,
    };
  });

it.effect('reuses a previous profile without generating a UUID', () =>
  Effect.gen(function* reuseProfile() {
    const test = yield* fixture(Option.some(retainedGrant.profileId));
    expect(yield* test.run).toEqual({ grantId: retainedGrant.grantId });
    expect(test.inserted).toEqual([retainedGrant.profileId]);
    expect(test.uuidCalls()).toBe(0);
  }),
);

it.effect('generates exactly one native UUIDv4 when the previous profile is absent', () =>
  Effect.gen(function* newProfile() {
    const test = yield* fixture(Option.none());
    expect(yield* test.run).toEqual({ grantId: retainedGrant.grantId });
    expect(test.inserted).toEqual(['07070707-0707-4707-8707-070707070707']);
    expect(test.uuidCalls()).toBe(1);
  }),
);
