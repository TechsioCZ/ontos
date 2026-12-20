import { DEMO_TENANT_ID, REFERENCE_STOREFRONT_APP_ID } from './demo-storefront.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { createSecretStore } from '../zerops-stable/secret-store.mjs';
import { ZEROPS_PUBLIC_API_URL } from '../zerops-stable/maintenance.mjs';
import { DEV_PROJECT_ID, REFERENCE_KEY, assertDevConfig, DEV_SHOP_ID as shop, devClient, installedVersion, readDevShop, resumeReference } from './lifecycle.mjs';

const script = join(import.meta.dirname, '../../app/scripts/zerops/push-service.sh');
const requireValue = (ok, reason) => { if (!ok) throw new Error(reason); };

// The shop transport expects these filenames. Its setup is supplied entirely by this push.
const setup = (digest, manifestDigest, version) => `zerops:
  - setup: shop
    build:
      base: alpine/nodejs@26
      buildCommands:
        - echo '${digest}  app/.zerops-storefront.tar.gz' | sha256sum -c -
        - echo '${manifestDigest}  app/.zerops-storefront.json' | sha256sum -c -
        - mkdir reference && tar -xzf app/.zerops-storefront.tar.gz -C reference
        - cd reference && node --check index.js && node -e 'if (require("./package.json").name !== "@app/storefront-reference-prod") process.exit(1)'
      deployFiles:
        - reference
    deploy:
      temporaryShutdown: false
      readinessCheck:
        exec:
          command: node -e 'require("node:net").connect(3070,"127.0.0.1").on("connect",()=>process.exit(0))'
        failureTimeout: 3m
        retryPeriod: 10s
    run:
      base: alpine/nodejs@26
      ports:
        - port: 3070
          protocol: tcp
          httpSupport: true
      envVariables:
        ${REFERENCE_KEY}: '${version}'
        NODE_ENV: production
        PORT: '3070'
        STOREFRONT_PORT: '3070'
      start: sh -c 'cd reference && exec node index.js'
`;

async function stage(artifacts, sha, cwd) {
  const app = join(cwd, 'app');
  await mkdir(app);
  const archive = join(app, '.zerops-storefront.tar.gz');
  await copyFile(join(artifacts, 'reference.tar.gz'), archive);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const archiveSha256 = hash.digest('hex');
  const manifest = await readFile(join(artifacts, 'reference.json'));
  requireValue(isDeepStrictEqual(JSON.parse(manifest), {
    setup: 'dev-reference', package: '@app/storefront-reference', sourceRevision: sha,
    entrypoint: 'node index.js', archiveSha256, nativeAddons: 0,
  }), 'Reference manifest or digest mismatch');
  await writeFile(join(app, '.zerops-storefront.json'), manifest);
  const version = `reference-${sha}-${archiveSha256}`;
  await writeFile(join(app, 'zerops.yaml'), setup(archiveSha256, createHash('sha256').update(manifest).digest('hex'), version));
  return version;
}

function checkProvisioning(entries, shell, installed) {
  const read = (key) => {
    const matches = entries.filter((entry) => entry.key === key);
    requireValue(matches.length === 1 && matches[0].content.trim() && !matches[0].content.startsWith('build-canary-'), `Provision ${key} first`);
    return matches[0].content;
  };
  read('ONTOS_STOREFRONT_CLIENT_ID');
  read('ONTOS_STOREFRONT_CLIENT_SECRET');
  const profile = JSON.parse(read('ONTOS_STOREFRONT_DEPLOYMENT_PROFILE'));
  const application = profile?.application;
  requireValue(application?.storefrontAppId === REFERENCE_STOREFRONT_APP_ID &&
    application.tenantId === DEMO_TENANT_ID &&
    typeof application.storefrontApplicationId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(application.storefrontApplicationId) &&
    profile.d24?.apiBaseUrl === `${shell}/commerce-storefront-api-api` &&
    profile.d24.tokenUrl === `${shell}/shell-super-app-api/auth/oauth2/token`, 'Expected DEV reference profile');
  const mirrors = entries.filter(({ key }) => key === REFERENCE_KEY);
  requireValue(!mirrors.length || (mirrors.length === 1 && mirrors[0].content === installed?.name), 'Unexpected reference override');
  for (const entry of entries) {
    if (['PORT', 'STOREFRONT_PORT'].includes(entry.key)) requireValue(entry.content === '3070', 'Unexpected port override');
  }
}

export async function install({ config, artifacts, sha, apply }, { token = process.env.ZEROPS_TOKEN, fetchImpl = fetch, run = spawnSync } = {}) {
  const dev = assertDevConfig(config);
  requireValue(!Object.values(dev.services).includes(shop), 'Overlapping DEV service identity');
  requireValue(apply === true && token?.trim() && typeof sha === 'string' && /^[a-f0-9]{40}$/u.test(sha), 'Expected --apply, ZEROPS_TOKEN and full SHA');
  const client = devClient(token, fetchImpl);
  const cwd = await mkdtemp(join(tmpdir(), 'reference-'));
  try {
    const version = await stage(artifacts, sha, cwd);
    const service = await readDevShop(client);
    const before = installedVersion(service);
    const empty = service.activeAppVersion === null && !service.userData?.some(({ key }) => [REFERENCE_KEY, 'appVersionName'].includes(key));
    requireValue((['READY_TO_DEPLOY', 'STOPPED'].includes(service.status) && empty) ||
      (['STOPPED', 'ACTIVE'].includes(service.status) && before), 'Unverified shop state');
    checkProvisioning(await createSecretStore({ token, fetchImpl }).list(shop), dev.origins.shell, before);
    if (before?.name === version) {
      if (service.status === 'STOPPED') await resumeReference(client, before);
      return { sha, pushed: false };
    }
    // Build-and-deploy the replacement directly; never start the old shop to prepare a push.
    const result = run('bash', [script, shop, 'shop', version], {
      cwd, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', env: { PATH: process.env.PATH, ZEROPS_TOKEN: token },
    });
    requireValue(result.status === 0, 'Reference push failed');
    // push-service may create several versions on upload retries. Bind the last create
    // to the single submitted process, then verify both IDs against Zerops itself.
    const lines = result.stdout.split(/\r?\n/u).filter((line) => / (?:app version create ended|build and deploy process) /u.test(line));
    const submitted = /^\S+ \[shop\] build and deploy process ([\w-]+) for app version ([\w-]+)$/u.exec(lines.pop());
    requireValue(submitted && lines.length > 0, 'Invalid push receipt');
    const [, processId, id] = submitted;
    const created = [];
    for (const [index, line] of lines.entries()) {
      const match = /^\S+ \[shop\] app version create ended \(attempt (\d+)\): version ([\w-]+)$/u.exec(line);
      requireValue(match && match[1] === String(index + 1) && !created.includes(match[2]) && match[2] !== before?.id, 'Invalid push receipt');
      created.push(match[2]);
    }
    requireValue(created.at(-1) === id, 'Invalid push receipt');
    const response = await fetchImpl(`${ZEROPS_PUBLIC_API_URL}/process/${processId}`, {
      headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    requireValue(response.ok, 'Cannot verify push process');
    const receipt = await response.json();
    requireValue(receipt.id === processId && receipt.status === 'FINISHED' && receipt.projectId === DEV_PROJECT_ID &&
      receipt.serviceStackId === shop && receipt.appVersion?.id === id && receipt.appVersion.name === version, 'Invalid push process');
    const active = await readDevShop(client);
    const after = installedVersion(active);
    requireValue(['ACTIVE', 'STOPPED'].includes(active.status) && after?.name === version && after.id === id, 'Reference version not active');
    if (active.status === 'STOPPED') await resumeReference(client, after);
    return { sha, pushed: true };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      config: { type: 'string' }, artifacts: { type: 'string' }, sha: { type: 'string' }, apply: { type: 'boolean' },
    } });
    console.log(JSON.stringify(await install({ ...values, config: JSON.parse(await readFile(values.config, 'utf8')) })));
  } catch {
    // Never echo API responses, command output, config or JSON parse errors.
    console.error('DEV reference install failed; check release, shop state and provisioning.');
    process.exitCode = 1;
  }
}
