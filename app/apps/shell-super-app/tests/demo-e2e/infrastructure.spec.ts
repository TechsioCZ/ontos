import { expect } from 'e2e';

import topology from '../../../../topology/reference-topology.json';

import { test } from '../support/shell-page.ts';
import { compositionPort } from '../support/demo/demo-config.ts';
import { demoRuntime } from '../support/demo/demo-runtime.ts';

for (const { backendFederation, id, moduleFederation } of topology.verticals) {
  const readiness = new URL(
    backendFederation.exposes['./effect-api'].readiness,
    backendFederation.executionSurfaces.node.manifestUrl,
  );
  test(`${id} serves its own ready API and declared remote`, async ({ request }) => {
    expect(readiness.hostname).toBe('localhost');
    const response = await request.get(readiness.href, { redirect: 'manual' });
    expect(response).toBeOK();
    expect(await response.json()).toMatchObject({
      checks: { api: 'ready' },
      marker: { appId: id },
      status: 'ready',
      versionSkew: 'none',
    });
    if (moduleFederation) {
      expect(new URL(moduleFederation.manifestUrl).hostname).toBe('localhost');
      const remote = await request.get(moduleFederation.manifestUrl, { redirect: 'manual' });
      expect(remote).toBeOK();
      expect(await remote.json()).toMatchObject({ name: moduleFederation.name });
    }
  });
}

test('the Shell publishes the complete local reference composition', async ({ request }) => {
  const manifest = await request.get('/.well-known/ontos-shell-runtime.json', { redirect: 'manual' });
  expect(manifest).toBeOK();
  expect(await manifest.json()).toMatchObject({ deployment: { appId: 'shell-super-app' } });

  const port = await demoRuntime.runPromise(compositionPort);
  expect(await request.get(`http://localhost:${port}/ready`, { redirect: 'manual' })).toBeOK();
  const composition = await request.get(`http://localhost:${port}/active`, { redirect: 'manual' });
  expect(composition).toBeOK();
  expect(await composition.json()).toMatchObject({
    composition: {
      modules: expect.arrayContaining(
        topology.verticals.map(({ id }) =>
          expect.objectContaining({ deployment: expect.objectContaining({ appId: id }) }),
        ),
      ),
      shell: { deployment: { appId: 'shell-super-app' } },
    },
  });
});

test('the storefront and both local mailboxes are available', async ({ request }) => {
  expect(await request.get('http://localhost:3070/cs', { redirect: 'manual' })).toBeOK();
  const dispatcher = await request.get('http://localhost:3096/healthz', { redirect: 'manual' });
  expect(dispatcher).toBeOK();
  expect(await dispatcher.json()).toMatchObject({ ok: true, provider: { configured: true } });

  await Promise.all(
    [8025, 8026].map(async (port) => {
      const mailbox = await request.get(`http://localhost:${port}/api/v1/messages`, { redirect: 'manual' });
      expect(mailbox).toBeOK();
      expect(await mailbox.json()).toMatchObject({ total: expect.any(Number) });
    }),
  );
});
