import { DateTime, Effect, Schema } from 'effect';

import { ONTOS_SHELL_RUNTIME_CONTRACT_PATH } from '../packages/core-runtime/src/modules/application-composition.ts';
import {
  ONTOS_MODULE_CONTRACT_PATH,
  OntosDeploymentAppIdSchema,
} from '../packages/core-runtime/src/modules/manifest.ts';
import {
  ACTIVE_APPLICATION_COMPOSITION_POLICY,
  deriveActiveApplicationCompositionSnapshot,
} from './active-application-composition.mts';
import { fetchArtifact } from './application-artifact.mts';

const local = (port: number) => `http://127.0.0.1:${String(port)}`;
const portNumber = Schema.Int.check(Schema.isBetween({ maximum: 65_535, minimum: 1024 }));
const host = Schema.Struct({
  modules: Schema.Array(
    Schema.Struct({ appId: OntosDeploymentAppIdSchema, browser: Schema.Boolean, port: portNumber }),
  ),
  publicOrigin: Schema.String.check(
    Schema.makeFilter((value) => {
      const url = URL.parse(value);
      return (url?.protocol === 'https:' && url.origin === value) || 'Expected a public HTTPS origin';
    }),
  ),
  shellPort: portNumber,
});

/** Read the running local processes, not the previous release still serving the public domain. */
export const observeHostedComposition = Effect.fn('Host.observe')(function* observe(input: typeof host.Type) {
  const { modules, publicOrigin, shellPort } = yield* Schema.decodeEffect(host)(input);
  const at = (appId: string, port: number, prefix: string) => (path: string) =>
    fetchArtifact(appId, local(port) + path).pipe(
      Effect.map(({ bytes }) => ({ bytes, url: publicOrigin + prefix + path })),
    );
  const shell = at('shell-super-app', shellPort, '');
  const runtimeContract = yield* shell(ONTOS_SHELL_RUNTIME_CONTRACT_PATH);
  const federationManifest = yield* shell('/mf-manifest.json');
  const owners = yield* Effect.forEach(
    modules,
    ({ appId, browser, port }) =>
      Effect.gen(function* observeModule() {
        const read = at(appId, port, `/_m/${appId}`);
        const contract = yield* read(ONTOS_MODULE_CONTRACT_PATH);
        const owner = { appId, backend: { baseUrl: `${local(port)}/`, transport: 'node-http' as const }, contract };
        return browser ? { ...owner, federationManifest: yield* read('/mf-manifest.json') } : owner;
      }),
    { concurrency: 4 },
  );
  return yield* deriveActiveApplicationCompositionSnapshot({
    // This demo constructs every backend on loopback; the browser origin above still requires HTTPS.
    environment: 'development',
    modules: owners,
    observedAt: yield* DateTime.now,
    shell: { federationManifest, runtimeContract },
    validity: ACTIVE_APPLICATION_COMPOSITION_POLICY.validity,
  });
});
