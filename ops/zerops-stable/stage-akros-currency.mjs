import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseZcliServiceList } from './provision.mjs';
import { market, verifyAkros } from './stage-markets.mjs';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { REMOTE_PREAMBLE } from './gha-bootstrap.mjs';
import { assertProjectServices, createZeropsClient } from './maintenance.mjs';
import { createSecretStore } from './secret-store.mjs';

const shell = 'https://ontos-stage.web-revolution.cz';
const seller = 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7';
export const proveIssuance = (response, expected) => {
  if (
    response.channel !== 'B2C' ||
    !Array.isArray(response.markets) ||
    !response.markets.every(market) ||
    !Array.isArray(expected) ||
    !expected.length
  ) {
    throw new Error('Invalid B2C markets');
  }
  const active = response.markets.filter((m) => m.state === 'ACTIVE');
  if (active.length !== expected.length || new Set(expected.map((m) => m.commerceMarketId)).size !== expected.length) {
    throw new Error('Unexpected AKROS market set');
  }
  for (const item of expected) {
    const matches = active.filter((m) => m.marketId === item.commerceMarketId);
    if (
      item.channelId !== 'B2C' ||
      item.storefrontId !== 'akros-storefront' ||
      item.sellingLegalEntityId !== seller ||
      !item.commerceMarketId ||
      !/^[A-Z]{3}$/u.test(item.currency) ||
      matches.length !== 1 ||
      matches[0].sellingLegalEntityId !== seller ||
      matches[0].currencyCode !== item.currency
    ) {
      throw new Error('Incorrect AKROS issuance');
    }
  }
  return active;
};

const config = join(homedir(), '.config/ontos-zerops');
const pinnedOperation = (project, app, exec, readPin, operate) => {
  const alias = `stable-${project}-${app}`;
  const record = readPin(join(config, 'stable-app.known_hosts'), 'utf8').replace(/\r?\n$/u, '');
  const key = record.split(' ')[2];
  if (
    !/^[\w-]+$/u.test(app) ||
    record !== `${alias} ssh-ed25519 ${key}` ||
    !/^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/u.test(key)
  )
    throw new Error('Invalid STABLE pin');
  const dir = mkdtempSync('/tmp/akros-');
  try {
    const hosts = join(dir, 'known_hosts');
    const identity = join(dir, 'id_ed25519');
    writeFileSync(hosts, `${record}\n`, { mode: 0o600 });
    const options = { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } };
    exec('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', identity], options);
    const args = [
      '-F',
      '/dev/null',
      '-T',
      '-i',
      identity,
      '-o',
      'BatchMode=yes',
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'IdentityAgent=none',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      `UserKnownHostsFile=${hosts}`,
      '-o',
      `HostKeyAlias=${alias}`,
      '-o',
      'UpdateHostKeys=no',
      '-o',
      'ConnectTimeout=30',
      '-o',
      'ServerAliveInterval=30',
      'app',
      'sh -l -s',
    ];
    return operate((input) => {
      try {
        return exec('/usr/bin/ssh', args, { ...options, input, maxBuffer: 64 * 1024 * 1024 });
      } catch {
        throw new Error('STABLE SSH operation failed');
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// Run after delivery on the STABLE VPN, not from the DEV bootstrap or from a still-unpublished host.
export const provision = async (
  mode,
  {
    env = process.env,
    fetchImpl = fetch,
    readPin = readFileSync,
    readPassword = () => env.ONTOS_AKROS_DESTINATION_PASSWORD,
    vpnOperator = false,
    exec = execFileSync,
  } = {},
) => {
  const projectId = env.ZEROPS_PROJECT_ID;
  const services = { app: env.ZEROPS_APP_SERVICE_ID, storefront: env.ZEROPS_STOREFRONT_SERVICE_ID };
  if (
    !['dry-run', 'apply', 'verify'].includes(mode) ||
    projectId !== 't1ljmn3DRDafgi8AuPvhdQ' ||
    env.STAGE_SHELL_URL !== shell ||
    !services.app ||
    !services.storefront ||
    (!vpnOperator && !env.ZEROPS_TOKEN)
  ) {
    throw new Error('Expected STABLE and AKROS operator');
  }
  const provider = {
    fetchImpl: async (url, options) => fetchImpl(url, { ...options, redirect: 'error' }),
    token: env.ZEROPS_TOKEN,
  };
  if (vpnOperator) {
    const listed = parseZcliServiceList(
      exec(join(homedir(), '.config/ontos-zerops/zcli'), ['service', 'list', '--project-id', projectId], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    for (const [name, id] of Object.entries(services)) {
      const matches = listed.filter((row) => row.hostname === name);
      if (matches.length !== 1 || matches[0].id !== id || matches[0].status !== 'ACTIVE')
        throw new Error('STABLE service mismatch');
    }
  } else await assertProjectServices({ projectId, services }, { client: createZeropsClient(provider) });
  const output = pinnedOperation(projectId, services.app, exec, readPin, (remote) => {
    const pinned = remote(`set -eu\ntest "$ONTOS_PUBLIC_ORIGIN" = '${shell}'\nprintf '%s' STABLE_AKROS_APP`);
    if (pinned.trim() !== 'STABLE_AKROS_APP') throw new Error('STABLE app mismatch');
    const raw = readPassword();
    if (!raw?.trim() || /[\r\n\0]/u.test(raw)) throw new Error('Invalid password');
    const password = Buffer.from(raw).toString('base64');
    return remote(
      [
        'set +vx',
        ...REMOTE_PREAMBLE,
        `test "$ONTOS_PUBLIC_ORIGIN" = '${shell}'`,
        `ONTOS_AKROS_DESTINATION_PASSWORD="$(printf %s '${password}' | base64 -d)"`,
        'export ONTOS_AKROS_DESTINATION_PASSWORD',
        `node scripts/demo/seed-akros-purchase-currency.mts --mode ${mode}`,
      ].join('\n'),
    );
  });
  const evidence = output.split('\n').filter((line) => line.startsWith('AKROS_MARKETS='));
  if (evidence.length !== 1) {
    throw new Error('Missing market evidence');
  }
  if (vpnOperator && mode !== 'dry-run') return 'issuance-pending';
  if (mode === 'dry-run') {
    return;
  }
  const entries = await createSecretStore(provider).list(services.storefront);
  const credential = (key) => {
    const matches = entries.filter((entry) => entry.key === key);
    if (matches.length !== 1 || !matches[0].content) {
      throw new Error('Missing storefront credential');
    }
    return matches[0].content;
  };
  const basic = Buffer.from(
    `${credential('ONTOS_STOREFRONT_CLIENT_ID')}:${credential('ONTOS_STOREFRONT_CLIENT_SECRET')}`,
  ).toString('base64');
  const request = async (path, options) => {
    const response = await fetchImpl(shell + path, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status !== 200) {
      throw new Error('Storefront unavailable');
    }
    return await response.json();
  };
  const { access_token: token } = await request('/shell-super-app-api/auth/oauth2/token', {
    body: 'grant_type=client_credentials',
    headers: {
      authorization: `Basic ${basic}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    method: 'POST',
  });
  if (typeof token !== 'string' || !token) {
    throw new Error('No storefront token');
  }
  const active = proveIssuance(
    await request('/commerce-storefront-api-api/storefront/v1/markets', {
      headers: { authorization: `Bearer ${token}`, 'ontos-channel': 'B2C' },
      method: 'GET',
    }),
    JSON.parse(evidence[0].slice('AKROS_MARKETS='.length)),
  );
  await verifyAkros(active, token, fetchImpl, { appId: 'akros-storefront', seller });
};
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(`Usage: node stage-akros-currency.mjs [--dry-run|--verify|--apply] [--vpn-operator] --password-stdin
Provision ${config}/stable-app.known_hosts independently: stable-t1ljmn3DRDafgi8AuPvhdQ-<app-service-id> ssh-ed25519 <trusted-public-key-base64>`);
    process.exit(0);
  }
  try {
    const stdin = args.at(-1) === '--password-stdin';
    if (stdin) {
      args.pop();
      if (process.stdin.isTTY || process.env.ONTOS_AKROS_DESTINATION_PASSWORD !== undefined)
        throw new Error('Expected only one password source');
    }
    const vpnOperator = args.at(-1) === '--vpn-operator';
    if (vpnOperator) {
      args.pop();
      if (!stdin) throw new Error('Use piped operator password');
    }
    if (args.length > 1 || (args.length && !['--apply', '--verify', '--dry-run'].includes(args[0]))) {
      throw new Error('Unexpected provisioning arguments');
    }
    const mode = args[0]?.slice(2) ?? 'dry-run';
    const readPassword = stdin ? () => readFileSync(0, 'utf8').replace(/\r?\n$/u, '') : undefined;
    const status = await provision(mode, { readPassword, vpnOperator });
    if (status === 'issuance-pending') {
      process.stderr.write('Operator completed; independent STABLE stage-markets issuance proof required.\n');
      process.exitCode = 2;
    } else console.log(`STABLE AKROS ${mode} passed`);
  } catch {
    console.error('STABLE AKROS currency provisioning or storefront issuance failed');
    process.exitCode = 1;
  }
}
