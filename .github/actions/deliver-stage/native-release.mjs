// The runner alone has GitHub credentials. The builder gets ten-minute reads of two proven blobs, never a
// repository credential. No link in the setup, cache, deployed files, runtime image or command line.
import { createRequire } from 'node:module';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const { parse, stringify } = createRequire(new URL('../../../app/package.json', import.meta.url))('yaml');

const layers = ['zerops-native', 'zerops-dependencies'];

export function selectArtifact({ artifacts }, run, revision, layer) {
  const [artifact] = artifacts;
  if (!/^[1-9]\d*$/.test(run) || !/^[0-9a-f]{40}$/.test(revision) || artifacts.length !== 1 ||
    !layers.includes(layer) || artifact.name !== layer || !Number.isSafeInteger(artifact.id) || artifact.id <= 0 ||
    !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes <= 0 ||
    artifact.expired !== false || String(artifact.workflow_run?.id) !== run || artifact.workflow_run.head_sha !== revision ||
    !/^sha256:[0-9a-f]{64}$/.test(artifact.digest)) throw new Error('No unique native build of this release in the proven run');
  return { id: artifact.id, digest: artifact.digest.slice(7), bytes: artifact.size_in_bytes };
}

export function downloadConfig(location, bytes) {
  const fail = () => { throw new Error('Expected a short-lived, read-only GitHub artifact download'); };
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || !URL.canParse(location) || /[\s"\\]/.test(location)) fail();
  const { hostname, protocol, searchParams, username, password, port, hash } = new URL(location);
  const ttl = Date.parse(searchParams.get('se')) - Date.now();
  if (protocol !== 'https:' || !/^[a-z0-9]+\.blob\.core\.windows\.net$/.test(hostname) ||
    username || password || port || hash || !searchParams.get('sig') || searchParams.get('sr') !== 'b' ||
    searchParams.get('sp') !== 'r' || !(ttl > 120_000 && ttl <= 660_000)) fail();
  // One blob, eight bounded streams. An endpoint ignoring Range cannot write eight whole archives.
  // The builder joins by index and authenticates the original ZIP before it opens any member.
  const width = Math.ceil(bytes / 8);
  const parts = [];
  for (let start = 0; start < bytes; start += width) {
    const length = Math.min(width, bytes - start);
    parts.push([
      'silent', 'fail', 'globoff', 'proto = "=https"', 'max-time = 180',
      `range = "${start}-${start + length - 1}"`, `max-filesize = ${length}`,
      `output = "native.part${parts.length}"`, `url = "${location}"`,
    ].join('\n'));
  }
  return `${parts.join('\nnext\n')}\n`;
}

// The tag installer builds from source for its own origins. For STABLE only the acquisition changes:
// leave the image, deployFiles, runtime, readiness and all secrets exactly as in the release checkout.
export function nativeSetup(yaml) {
  const [app] = parse(yaml).zerops.filter(({ setup }) => setup === 'app');
  const { base, addToRunPrepare, deployFiles } = app.build;
  app.build = {
    base, addToRunPrepare, deployFiles, cache: '.native-dependencies.tar.zst', envVariables: { ZE_FAIL_BUILD: 'true' },
    prepareCommands: ['sudo apk add --no-cache curl tar unzip'],
    buildCommands: ['sudo chown -R "$(id -u):$(id -g)" . && sh assemble.sh'],
  };
  return stringify({ zerops: [app] }, { lineWidth: 0 });
}

if (import.meta.main) {
  const { GITHUB_REPOSITORY, GH_TOKEN, PROOF_RUN, RELEASE_SHA, RUNNER_TEMP } = process.env;
  if (GITHUB_REPOSITORY !== 'TechsioCZ/ontos' || !GH_TOKEN || !RUNNER_TEMP) throw new Error('Expected the STABLE runner');
  const request = (path) => fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/${path}`, {
    headers: { authorization: `Bearer ${GH_TOKEN}` }, redirect: 'manual', signal: AbortSignal.timeout(15_000),
  });
  const dir = join(RUNNER_TEMP, 'zerops-native');
  const artifact = join(RUNNER_TEMP, 'native-artifact.json');
  if (process.argv[2] === 'prepare') {
    if (!/^[1-9]\d*$/.test(PROOF_RUN)) throw new Error('Expected the proven run id');
    const artifacts = await Promise.all(layers.map(async (layer) => {
      const response = await request(`runs/${PROOF_RUN}/artifacts?name=${layer}`);
      if (!response.ok) throw new Error(`Native release lookup failed (${response.status})`);
      return selectArtifact(await response.json(), PROOF_RUN, RELEASE_SHA, layer);
    }));
    await mkdir(dir, { mode: 0o700 });
    await writeFile(artifact, JSON.stringify(artifacts.map(({ id, bytes }) => ({ id, bytes }))));
    await writeFile(join(dir, 'native.sha256'), `${artifacts[0].digest}  native.zip\n`);
    await writeFile(join(dir, 'dependencies.sha256'), `${artifacts[1].digest}  native.zip\n`);
    await writeFile(join(dir, 'expected-revision'), `${RELEASE_SHA}\n`);
    await copyFile(join(RUNNER_TEMP, 'zerops-unit-identities', 'digests.tsv'), join(dir, 'expected-units'));
    await copyFile(new URL('./assemble-native.sh', import.meta.url), join(dir, 'assemble.sh'));
    await writeFile(join(dir, 'zerops.yaml'), nativeSetup(await readFile('app/zerops.yaml', 'utf8')));
  } else if (process.argv[2] === 'authorize') {
    const artifacts = JSON.parse(await readFile(artifact, 'utf8'));
    if (!Array.isArray(artifacts) || artifacts.length !== layers.length) throw new Error('Invalid native release layers');
    const grants = await Promise.all(artifacts.map(async ({ id, bytes }) => {
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid native release artifact');
      const response = await request(`artifacts/${id}/zip`);
      if (response.status !== 302) throw new Error(`Native release download refused (${response.status})`);
      return downloadConfig(response.headers.get('location'), bytes);
    }));
    await writeFile(join(dir, 'download.conf'), grants[0], { mode: 0o600, flag: 'wx' });
    try {
      await writeFile(join(dir, 'dependencies.conf'), grants[1], { mode: 0o600, flag: 'wx' });
    } catch (error) {
      await rm(join(dir, 'download.conf'), { force: true });
      throw error;
    }
  } else throw new Error('Expected prepare or authorize');
}
