import { Digest } from 'effect/crypto';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ShellCryptoLive } from '../../apps/shell-super-app/api/auth/gateway-issuer.ts';
import { buildMcpCatalog, buildMcpModules } from '../../apps/shell-super-app/api/mcp/catalog.ts';
import { buildConnectionTools } from '../../apps/shell-super-app/api/mcp/tools.ts';
import type { McpBackend } from '../../apps/shell-super-app/api/mcp/types.ts';
import { connectionDescription, fixtureModule } from '../../apps/shell-super-app/tests/unit/mcp/fixture-vertical.ts';
import { agentTier } from '../../packages/core-runtime/src/access/decision/engine.ts';
import { CapabilityKeySchema } from '../../packages/core-runtime/src/access/ids.ts';
import { OntosMcpToolCatalogJsonSchema } from '../../packages/core-runtime/src/modules/mcp-contribution.ts';
import { startCustomerImpersonationAction } from '../../verticals/commerce-customer-context/src/actions/start-customer-impersonation.action.ts';
import { commerceCustomerContextManifest } from '../../verticals/commerce-customer-context/vertical.manifest.ts';
import { deriveOntosMcpContribution } from '../ontos-mcp-contribution.mts';

/*
 * No agent acts as a customer: the tools are the ones a release really publishes, derived from the module's own manifest
 * and built by the Shell for a connection that may write everything in the module.
 */

const MODULE = commerceCustomerContextManifest.module.id;
const APP = 'commerce-customer-context';
const SLUG = 'start-customer-impersonation';
/** An ordinary Action of the same module: what the list would hold if the start were published. */
const PUBLISHED = 'add-saved-address';

const publishedCatalog = Effect.gen(function* publishedCatalog() {
  const { actions, api, mcp } = commerceCustomerContextManifest.publicSurface;
  const derived = deriveOntosMcpContribution({ actions, api, appId: APP, authored: mcp, moduleId: MODULE });
  if (derived === undefined) {
    return yield* Effect.die('The Customer Context MCP contribution was not derived');
  }
  const { contribution, toolCatalog } = derived;
  const document = JSON.stringify({ manifest: { publicSurface: { mcp: contribution } } });
  return buildMcpCatalog(
    buildMcpModules({
      modules: [fixtureModule(MODULE, APP, document, 'http://127.0.0.1:9')],
      revision: 'f'.repeat(64),
    }),
    { toolCatalogs: new Map([[MODULE, yield* Schema.decodeEffect(OntosMcpToolCatalogJsonSchema)(toolCatalog)]]) },
  );
});
const untouched: McpBackend = {
  callModule: (_appId, path) => Effect.die(`An agent reached ${path}`),
  listProposals: Effect.die('No proposal is read'),
  submitProposals: () => Effect.die('An agent proposed acting as a customer'),
};

it.layer(ShellCryptoLive)((suite) => {
  suite.effect(
    'the agent tool list has no start of acting as a customer, and a run or a proposal of it is refused',
    () =>
      Effect.gen(function* noAgentStart() {
        const catalog = yield* publishedCatalog;
        const digest = yield* Digest.Digest;
        expect(catalog.warnings).toEqual([]);
        const published = catalog.modules.flatMap(({ tools }) => tools.map(({ invoke }) => invoke.path));
        expect(published).toContain(`/${APP}/actions/${PUBLISHED}`);
        expect(published).not.toContain(`/${APP}/actions/${SLUG}`);

        for (const writePolicy of ['direct', 'approval'] as const) {
          const tools = buildConnectionTools({
            backend: untouched,
            catalog,
            description: connectionDescription({
              modules: [{ label: MODULE, moduleId: MODULE, read: true, write: true }],
              writePolicy,
            }),
            digest,
            prmUrl: 'https://ontos.test/.well-known/oauth-protected-resource/mcp',
            publicOrigin: 'https://ontos.test',
          });
          expect(JSON.stringify(tools.map(({ inputSchema, name }) => ({ inputSchema, name })))).not.toMatch(
            /customer[-_]impersonation/iu,
          );
          const call = (name: string, input: Schema.JsonObject) =>
            tools.find((tool) => tool.name === name)?.handler(input) ?? Effect.die(`No tool ${name}`);
          // The neighbour is known to the same tools, so what refuses the start is that it is not published.
          expect((yield* call('ontos_capabilities', { id: `${MODULE}/action/${PUBLISHED}` })).isError).not.toBe(true);
          for (const id of [
            `${MODULE}/action/${SLUG}`,
            `${MODULE}.${SLUG}`,
            `commerce_customer_context__${SLUG.replaceAll('-', '_')}`,
          ]) {
            for (const refused of [
              yield* call('ontos_capabilities', { id }),
              yield* call('ontos_execute', { id, idempotencyKey: 'agent-1', input: {} }),
              yield* call('ontos_propose', {
                changes: [{ id, input: {}, reason: 'Agent' }],
                idempotencyKey: 'agent-2',
                instruction: 'Agent',
              }),
            ]) {
              expect(refused.isError).toBe(true);
              // Not one of this module's tools; a name that does not even lead to the module is refused as no module of it.
              expect(JSON.stringify(refused.content)).toMatch(/Neznámé id |nesmí měnit modul /u);
            }
          }
        }
      }),
  );
});

it('Core forbids an agent to run or approve it, whatever the agent was granted', () => {
  const { accessDeclaration } = startCustomerImpersonationAction.descriptor;
  if (accessDeclaration === undefined) {
    throw new Error('The start declares no access');
  }
  const policy = { ...accessDeclaration, capabilityKey: CapabilityKeySchema.make(accessDeclaration.key) };
  for (const mode of ['run', 'approve'] as const) {
    expect(agentTier(policy, mode)).toMatchObject({ reason: { code: 'deny.agent_forbidden' } });
  }
  // Nor is there a proposal a person could approve for it.
  expect(accessDeclaration.modes).toEqual(['run']);
});
