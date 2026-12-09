import { expect, test } from '@playwright/test';
import topology from '../../../../topology/reference-topology.json';

import { compositionPort } from './demo-config';
import { demoTest } from './demo-runtime';

for (const { backendFederation, id, moduleFederation } of topology.verticals) {
  const readiness = new URL(
    backendFederation.exposes['./effect-api'].readiness,
    backendFederation.executionSurfaces.node.manifestUrl,
  );
  test(`${id} serves its own ready API and declared remote`, async ({ request }) => {
    expect(readiness.hostname).toBe('localhost');
    const response = await request.get(readiness.href, { maxRedirects: 0 });
    await expect(response).toBeOK();
    expect(await response.json()).toMatchObject({
      checks: { api: 'ready' },
      marker: { appId: id },
      status: 'ready',
      versionSkew: 'none',
    });
    if (moduleFederation) {
      expect(new URL(moduleFederation.manifestUrl).hostname).toBe('localhost');
      const remote = await request.get(moduleFederation.manifestUrl, { maxRedirects: 0 });
      await expect(remote).toBeOK();
      expect(await remote.json()).toMatchObject({ name: moduleFederation.name });
    }
  });
}

demoTest('the Shell publishes the complete local reference composition', async ({ demoRuntime, request }) => {
  const manifest = await request.get('/.well-known/ontos-shell-runtime.json', { maxRedirects: 0 });
  await expect(manifest).toBeOK();
  expect(await manifest.json()).toMatchObject({ deployment: { appId: 'shell-super-app' } });

  const port = await demoRuntime.runPromise(compositionPort);
  await expect(await request.get(`http://localhost:${port}/ready`, { maxRedirects: 0 })).toBeOK();
  const composition = await request.get(`http://localhost:${port}/active`, { maxRedirects: 0 });
  await expect(composition).toBeOK();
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
  await expect(await request.get('http://localhost:3070/cs', { maxRedirects: 0 })).toBeOK();
  const dispatcher = await request.get('http://localhost:3096/healthz', { maxRedirects: 0 });
  await expect(dispatcher).toBeOK();
  expect(await dispatcher.json()).toMatchObject({ ok: true, provider: { configured: true } });

  await Promise.all(
    [8025, 8026].map(async (port) => {
      const mailbox = await request.get(`http://localhost:${port}/api/v1/messages`, { maxRedirects: 0 });
      await expect(mailbox).toBeOK();
      expect(await mailbox.json()).toMatchObject({ total: expect.any(Number) });
    }),
  );
});
