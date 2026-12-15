// Same hosted runner: up → exec -- <native command> … → down (if: always()).
// ZEROPS_TOKEN is step-scoped, including down. Never put derived values in runner files or logs.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createConnection, isIPv4, Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const project = 'UaSxKjiwQJAAjdugIQq5ZQ';
const api = 'https://api.app-prg1.zerops.io/api/rest/public';
const release = 'https://github.com/zeropsio/zcli/releases/download/v1.1.4/zcli-linux-amd64';
const digest = '293ddf0519c623f62bae2d20da3866014bcbfaeef8e28be70b088be44001163a';
const bin = `${process.env.RUNNER_TEMP}/ontos-main-vpn`;
const device = 'ontosmain';
const mtu = '1280';
const link = `/sys/class/net/${device}`;
const ram = `/dev/shm/ontos-main-vpn-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
const config = `${ram}/${device}.conf`;
const keyFile = `${bin}/public-key`;
const system = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C' };

// Only static diagnostics may cross the Actions log boundary, including on subprocess/fetch failure.
let phase = 'runner context';
class SafeError extends Error {}
export class ZeropsHttpError extends SafeError {
  constructor(status) {
    super(`Zerops HTTP ${status}; check PROD token scope and sudo permission`);
    this.status = status;
  }
}

function requireValid(condition, message = 'Invalid MAIN VPN input') {
  if (!condition) throw new SafeError(message);
}

async function request(path, options) {
  requireValid(process.env.ZEROPS_TOKEN?.trim(), 'Missing ZEROPS_TOKEN');
  const response = await fetch(api + path, {
    ...options,
    headers: { Authorization: `Bearer ${process.env.ZEROPS_TOKEN}`, 'Content-Type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new ZeropsHttpError(response.status);
  return response.json();
}

export async function services(get = request) {
  const target = await get(`/project/${project}`);
  requireValid(
    target.id === project && target.name === 'OntOS - PROD' && target.status === 'ACTIVE',
    'Expected the active OntOS - PROD project',
  );
  const { list, total } = await get(`/project/${project}/service-stack?isSystem=false&limit=100`);
  requireValid(
    list.length === total &&
      new Set(list.map((s) => s.id)).size === total &&
      list.every((s) => s.projectId === project && s.isSystem === false && /^[a-zA-Z0-9]{22}$/.test(s.id)),
    'Incomplete, duplicate, or foreign PROD service inventory',
  );
  function select(name) {
    const matches = list.filter((s) => s.name === name);
    requireValid(matches.length === 1 && matches[0].subdomainAccess === false, `Expected one private ${name}`);
    return matches[0];
  }
  const db = select('db18');
  requireValid(db.status === 'ACTIVE', 'db18 is not active');
  return { db, migrator: select('migrator'), spice: select('spicedb') };
}

function requiredValue(value, key) {
  requireValid(typeof value === 'string' && value.trim() && !value.includes('\0'), `Missing ${key}`);
  requireValid(!/^(?:REDACTED|\*+)$/i.test(value), `Masked ${key}; require a non-read-only PROD token with sudo`);
  return value;
}

// zcli project env -P <project> --service db18 --reveal. Generated names are unprefixed here.
// Never source the env-file or request all project secrets with overrideEnvIsolation=none.
async function database(get) {
  const { envFile } = await get(
    `/project/${project}/env-file?name=db18&overrideEnvIsolation=service&userOnly=false&reveal=true`,
  );
  const lines = envFile.split(/\r?\n/);
  const pg = (key) => {
    const matches = lines.filter((line) => line.startsWith(`${key}=`));
    requireValid(matches.length === 1, `Missing or ambiguous db18 ${key}`);
    const raw = matches[0].slice(key.length + 1);
    const value = raw.startsWith('"') ? JSON.parse(raw) : raw;
    return requiredValue(value, key);
  };
  requireValid(
    ['db18', 'db18.zerops'].includes(pg('hostname')) && pg('port') === '5432',
    'Expected the private db18 primary, not a pooler',
  );
  return pg;
}

// Only vault entries come from user-data. Keep multiline certificates and passwords verbatim.
async function variables(service, filter, get) {
  const data = new Map();
  let offset = 0;
  for (;;) {
    const { list, total } = await get(
      `/service-stack/${service.id}/user-data?limit=100&offset=${offset}&keyContains=${filter}`,
    );
    requireValid(
      list.length && Number.isSafeInteger(total) && offset + list.length <= total,
      'Missing or incomplete service vault entries',
    );
    for (const { key, content, serviceStackId, projectId } of list) {
      requireValid(
        projectId === project && serviceStackId === service.id && !data.has(key),
        'Foreign or duplicate service vault entry',
      );
      data.set(key, content);
    }
    offset += list.length;
    if (offset === total) break;
  }
  return (key) => requiredValue(data.get(key), key);
}

export async function migrationEnv({ migrator, spice }, address, refresh, get = request) {
  requireValid(isIPv4(address));
  phase = 'db18 generated variables';
  const pg = await database(get);
  const dbName = pg('dbName');
  requireValid(dbName !== '.' && dbName !== '..');
  // Pin the verified tunnel IP. Session locks cannot use the transaction pooler on 6432.
  const url = (user, password) =>
    `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${address}:5432/${encodeURIComponent(dbName)}`;
  const connection = {
    ZEROPS_PROJECT_ID: project,
    ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'production',
    DATABASE_ADMIN_URL: url(pg('superUser'), pg('superUserPassword')),
    DATABASE_URL: url('ontos_runtime', pg('password')),
  };
  if (refresh) return connection;
  phase = 'migrator and SpiceDB vault entries';
  const [role, spiceDb] = await Promise.all([
    variables(migrator, '_DB_PASSWORD', get),
    variables(spice, 'SPICEDB_', get),
  ]);
  return {
    ...connection,
    ASSORTMENT_DATABASE_URL: url('assortment_runtime', role('ASSORTMENT_DB_PASSWORD')),
    ASSORTMENT_WORKER_DATABASE_URL: url('assortment_worker', role('ASSORTMENT_WORKER_DB_PASSWORD')),
    PARTY_REGISTRY_DATABASE_URL: url('party_registry_runtime', role('PARTY_REGISTRY_DB_PASSWORD')),
    PARTY_REGISTRY_WORKER_DATABASE_URL: url('party_registry_worker', role('PARTY_REGISTRY_WORKER_DB_PASSWORD')),
    SHELL_GATEWAY_ISSUER_DATABASE_URL: url('shell_gateway_issuer', role('SHELL_GATEWAY_ISSUER_DB_PASSWORD')),
    SPICEDB_DATABASE_PASSWORD: spiceDb('SPICEDB_DATABASE_PASSWORD'),
    SPICEDB_PRESHARED_KEY: spiceDb('SPICEDB_GRPC_PRESHARED_KEY'),
    SPICEDB_CA_CERT: spiceDb('SPICEDB_GRPC_TLS_CERT'),
    SPICEDB_ENDPOINT: 'spicedb:50051',
  };
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    env: system,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 60000,
    ...options,
  }).trim();
}
const sudo = (...args) => run('sudo', ['-n', ...args], { timeout: 180000 });

async function databaseAddress() {
  const { address } = await lookup('db18.zerops', { family: 4 });
  const [route] = JSON.parse(run('ip', ['-j', 'route', 'get', address]));
  requireValid(route.dev === device, 'db18 is not routed through the PROD tunnel');
  await new Promise((resolve, reject) => {
    const socket = createConnection({ host: address, port: 5432, timeout: 3000 });
    socket.once('error', reject);
    socket.once('timeout', () => socket.destroy(new Error('Timeout')));
    socket.once('connect', () => {
      socket.destroy();
      resolve();
    });
  });
  return address;
}

// A TCP handshake can succeed even when full-sized tunnel packets never arrive.
export async function probePostgres(address, pg, Client) {
  const stream = new Socket();
  const client = new Client({
    host: address,
    port: 5432,
    database: pg('dbName'),
    user: pg('superUser'),
    password: pg('superUserPassword'),
    options: '-c default_transaction_read_only=on',
    statement_timeout: 5000,
    stream,
  });
  // Bound the entire exchange, including authentication and shutdown. A server
  // statement timeout alone cannot interrupt a lost response.
  let expired = false;
  const deadline = setTimeout(() => {
    expired = true;
    stream.destroy(new Error('Timeout'));
  }, 10000);
  client.on('error', () => stream.destroy());
  try {
    phase = 'private PostgreSQL authentication';
    await client.connect();
    phase = 'private PostgreSQL small response';
    const small = await client.query("SELECT 'x' AS payload");
    requireValid(small.rows[0]?.payload === 'x');
    phase = 'private PostgreSQL large response';
    const large = await client.query("SELECT repeat('x', 65536) AS payload");
    requireValid(large.rows[0]?.payload === 'x'.repeat(65536));
    phase = 'private PostgreSQL disconnect';
    await client.end();
    // pg resolves end() even when the deadline forced the socket closed.
    requireValid(!expired);
  } catch {
    throw new SafeError('PostgreSQL probe failed; output withheld');
  } finally {
    clearTimeout(deadline);
    stream.destroy();
  }
}

function publicKey() {
  const privateKey = /^PrivateKey = ([A-Za-z0-9+/]{43}=)$/m.exec(readFileSync(config, 'utf8'))?.[1];
  requireValid(privateKey, 'No WireGuard configuration; check PROD VPN access and sudo permission');
  return run('wg', ['pubkey'], { input: `${privateKey}\n` });
}

const keyPattern = /^[A-Za-z0-9+/]{43}=$/;

// Setup must publish a complete key before it can discard the RAM config.
export function savePublicKey(file, value, write = writeFileSync) {
  requireValid(keyPattern.test(value));
  const pending = `${file}.tmp`;
  try {
    write(pending, value, { flag: 'wx', mode: 0o600 });
    renameSync(pending, file);
  } catch (error) {
    if (error.code !== 'EEXIST') rmSync(pending, { force: true });
    throw error;
  }
}

function transientFailure(error) {
  if (error instanceof ZeropsHttpError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  // Node fetch rejects network failures with TypeError and deadline expiry with TimeoutError.
  return error instanceof TypeError || error?.name === 'TimeoutError';
}

// Same DELETE as zcli vpn clear, scoped to this job's public key, even after partial setup.
export async function revokeKey(keyFile, derive, send = request, wait = sleep) {
  let value = existsSync(keyFile) ? readFileSync(keyFile, 'utf8') : '';
  if (!keyPattern.test(value)) {
    value = derive();
    requireValid(keyPattern.test(value));
    try {
      savePublicKey(keyFile, value);
    } catch {
      // Persistence is only for a later down(). Use the in-memory key for every attempt now.
    }
  }
  const options = { method: 'DELETE', body: JSON.stringify({ publicKey: value }) };
  const maxAttempts = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await send(`/project/${project}/vpn`, options);
      requireValid(result?.success === true, 'PROD key revocation was not confirmed');
      break;
    } catch (error) {
      if (!transientFailure(error)) throw error;
      if (attempt === maxAttempts) {
        throw new SafeError(`PROD key revocation was not confirmed after ${maxAttempts} attempts`);
      }
      await wait(1000 * attempt);
    }
  }
  rmSync(keyFile, { force: true });
}

async function down() {
  if (!existsSync(bin)) return;
  phase = 'WireGuard cleanup';
  try {
    // wg-quick installs only device routes and per-link resolved settings. Removing the link removes both.
    if (existsSync(link)) sudo('ip', 'link', 'delete', 'dev', device, 'type', 'wireguard');
  } finally {
    try {
      if (existsSync(keyFile) || existsSync(config)) await revokeKey(keyFile, publicKey);
    } finally {
      rmSync(ram, { recursive: true, force: true });
      rmSync(`${bin}/zcli`, { force: true });
    }
  }
  rmSync(bin, { recursive: true, force: true });
}

async function up() {
  requireValid(!existsSync(link) && !existsSync(ram));
  mkdirSync(bin, { mode: 0o700 });
  try {
    phase = 'WireGuard installation';
    sudo('apt-get', '-qq', 'update');
    sudo('apt-get', '-qq', 'install', '-y', '--no-install-recommends', 'wireguard-tools');
    run('resolvectl', ['status']);
    phase = 'pinned zcli installation';
    const response = await fetch(release, { signal: AbortSignal.timeout(60000) });
    requireValid(response.ok);
    const binary = Buffer.from(await response.arrayBuffer());
    requireValid(createHash('sha256').update(binary).digest('hex') === digest);
    writeFileSync(`${bin}/zcli`, binary, { flag: 'wx', mode: 0o700 });
    phase = 'PROD key registration (requires VPN access and token sudo permission)';
    mkdirSync(ram, { mode: 0o700 });
    // zcli reads ZEROPS_TOKEN directly. No login, default profile or token on argv.
    run(`${bin}/zcli`, ['vpn', 'config', '--mtu', mtu, '--project-id', project, '--output', config], {
      cwd: ram,
      env: {
        ...system,
        HOME: ram,
        TMPDIR: ram,
        CI: 'true',
        ZEROPS_TOKEN: process.env.ZEROPS_TOKEN,
        ZEROPS_CLI_DATA_FILE_PATH: `${ram}/cli.data`,
        ZEROPS_CLI_LOG_FILE_PATH: `${ram}/cli.log`,
      },
    });
    savePublicKey(keyFile, publicKey());
    phase = 'WireGuard connection';
    sudo('wg-quick', 'up', config);
    rmSync(ram, { recursive: true });
    phase = 'WireGuard inner MTU verification';
    requireValid(readFileSync(`${link}/mtu`, 'utf8').trim() === mtu, 'Expected WireGuard MTU 1280');
    phase = 'private PostgreSQL DNS, route and TCP readiness';
    let address;
    for (let attempt = 0; ; attempt++) {
      try {
        address = await databaseAddress();
        break;
      } catch (error) {
        if (attempt === 9) throw error;
        await sleep(2000);
      }
    }
    phase = 'db18 generated variables';
    const pg = await database(request);
    phase = 'private PostgreSQL driver';
    const { Client } = createRequire(new URL('../../app/packages/core-runtime/package.json', import.meta.url))('pg');
    await probePostgres(address, pg, Client);
  } catch (error) {
    const failed = phase;
    await down();
    phase = failed;
    throw error;
  }
}

export function validateCommand(env, [action, separator, ...command]) {
  const refresh = env.GITHUB_EVENT_NAME === 'schedule';
  requireValid(
    env.GITHUB_REPOSITORY === 'TechsioCZ/ontos' &&
      env.GITHUB_REF === 'refs/heads/main' &&
      (refresh || env.GITHUB_EVENT_NAME === 'push') &&
      /^[a-f0-9]{40}$/.test(env.GITHUB_SHA),
    'Expected a main push or scheduled refresh',
  );
  requireValid(
    action === 'exec'
      ? separator === '--' && command.length
      : ['up', 'down'].includes(action) && separator === undefined,
    'Expected up, exec -- <command>, or down',
  );
  if (action === 'down') return;
  requireValid(
    env.MAIN_ZEROPS_PROJECT_ID === project && (!env.ZEROPS_PROJECT_ID || env.ZEROPS_PROJECT_ID === project),
    'Expected the pinned MAIN_ZEROPS_PROJECT_ID',
  );
  if (refresh && action === 'exec') {
    requireValid(
      command.length === 3 &&
        command[0] === 'node' &&
        command[1] === '../.github/scripts/zerops-main-publish.mjs' &&
        command[2] === 'refresh',
      'Schedules can only refresh the MAIN lease',
    );
  }
}

const failureStages = new Map([
  ['INSTALL_SOURCE', 'verifying the installation checkout'],
  ['INSTALL_TARGET', 'validating the prepared release'],
  ['INSTALL_INVENTORY', 'checking the live installation inventory'],
  ['INSTALL_PLAN', 'planning the database migration'],
  ['INSTALL_CUTOVER', 'checking the locked database baseline'],
  ['INSTALL_OWNERS', 'migrating and verifying database owners'],
  ['INSTALL_MIGRATOR', 'running or stopping the verification-only migrator'],
  ['INSTALL_SERVICES', 'installing or verifying services'],
  ['ASSETS_BUILD', 'preparing the asset build'],
  ['ASSETS_NODE_ASSETS', 'retaining or verifying immutable assets (node-assets)'],
  ['ASSETS_UPLOAD', 'uploading assets'],
  ['ASSETS_READBACK', 'reading back published assets'],
  ['ASSETS_VERSION', 'checking the asset version'],
  ['ASSETS_LOOKUP', 'looking up assets'],
  ['ASSETS_ROUTING', 'checking asset routing'],
  ['ASSETS_HEADERS', 'verifying asset response headers'],
  ['ASSETS_BYTES', 'verifying asset bytes'],
  ['ASSETS_TIMEOUT', 'waiting for assets (timed out)'],
]);

export async function nativeResult(child) {
  // One short token, optionally LF-terminated. Drain but discard malformed or oversized reports.
  let token = '';
  const report = child.stdio[3];
  report?.on('data', (chunk) => {
    token = token !== null && token.length + chunk.length <= 32 ? token + chunk.toString('latin1') : null;
  });
  report?.on('error', () => {
    token = null;
  });
  // Unlike exit, close waits for the diagnostic pipe to drain.
  const [code] = await once(child, 'close');
  const stage = failureStages.get(token?.replace(/\n$/, ''));
  const exitCode = code ?? 1;
  if (exitCode) {
    const detail = stage ? ` while ${stage}` : '';
    console.error(`::error::MAIN native command failed${detail} (exit ${exitCode}); output withheld.`);
  }
  return exitCode;
}

async function main(args) {
  const env = process.env;
  requireValid(
    process.platform === 'linux' &&
      process.arch === 'x64' &&
      env.GITHUB_ACTIONS === 'true' &&
      env.RUNNER_TEMP?.startsWith('/') &&
      /^\d+$/.test(env.GITHUB_RUN_ID) &&
      /^\d+$/.test(env.GITHUB_RUN_ATTEMPT),
  );
  validateCommand(env, args);
  const [action, , ...command] = args;
  if (action === 'down') return down();
  if (action === 'exec' && env.GITHUB_EVENT_NAME === 'schedule') {
    requireValid(
      pathToFileURL(command[1]).href === new URL('./zerops-main-publish.mjs', import.meta.url).href,
      'Run scheduled refresh from app/',
    );
  }
  phase = 'PROD project and service check';
  const inventory = await services();
  if (action === 'up') return up();
  phase = 'private PostgreSQL route';
  requireValid(existsSync(keyFile) && sudo('wg', 'show', device, 'public-key') === readFileSync(keyFile, 'utf8'));
  const address = await databaseAddress();
  const settings = await migrationEnv(inventory, address, env.GITHUB_EVENT_NAME === 'schedule');
  phase = 'native command';
  // Native subprocess errors can include SQL with literal passwords. Do not forward either stream.
  const assets =
    command.length === 3 &&
    command[0] === 'node' &&
    command[1] === '../.github/scripts/zerops-main-build.mjs' &&
    command[2] === 'assets' &&
    pathToFileURL(command[1]).href === new URL('./zerops-main-build.mjs', import.meta.url).href;
  const installer =
    command.length === 3 &&
    command[0] === 'node' &&
    command[1] === '../.github/scripts/zerops-main-install.mjs' &&
    ['migrate', 'services'].includes(command[2]) &&
    pathToFileURL(command[1]).href === new URL('./zerops-main-install.mjs', import.meta.url).href;
  const child = spawn(assets || installer ? process.execPath : command[0], command.slice(1), {
    env: {
      ...env,
      ...settings,
      PATH: `${bin}:${env.PATH}`,
      ONTOS_MAIN_ASSET_REPORT: assets ? '1' : '0',
      ONTOS_MAIN_INSTALL_REPORT: installer ? '1' : '0',
    },
    stdio: assets || installer ? ['ignore', 'ignore', 'ignore', 'pipe'] : 'ignore',
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
  process.exitCode = await nativeResult(child);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    let reason = 'Operation failed; raw output withheld';
    if (error instanceof SafeError) reason = error.message;
    else if (Number.isInteger(error?.status)) reason = `Command exited ${error.status}; raw output withheld`;
    else if (['ENOTFOUND', 'EAI_AGAIN', 'ENOENT', 'ECONNREFUSED', 'ETIMEDOUT'].includes(error?.code))
      reason = error.code;
    console.error(`::error::MAIN VPN failed during ${phase}: ${reason}.`);
    process.exitCode = 1;
  }
}
