#!/usr/bin/env node
// One dead Outbox delivery on DEV, resolved through the audited tool on the app container (zerops-dev.yml mode
// outbox-dead-delivery, over the project VPN):
//
//   ZEROPS_TOKEN=… node ops/zerops-dev/outbox-dead-delivery.mjs --config DEV.json --action redrive|release \
//     --tenant-id UUID --message-id UUID --worker-key KEY --operator WHO --reason WHY
//
// It runs exactly `pnpm outbox:dead-delivery <action> …` as the app container runs it (`node
// scripts/outbox-dead-delivery.mts`: the release ships no pnpm), with the container's own DATABASE_URL and
// DATABASE_ADMIN_URL, for this one delivery and nothing else. `redrive` returns it to pending with a fresh attempt
// budget for the release that serves; `release` ends it without delivery. The tool records the operator, the reason,
// the database session user and the time (core.outbox_delivery_resolutions). The log shows the ids, the action and the
// tool's own outcome line; the reason travels only inside the script on ssh's stdin.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { loadStableConfig } from '../zerops-stable/config.mjs';
import { REMOTE_APP_ROOT, runRemote } from '../zerops-stable/gha-bootstrap.mjs';
import { assertProjectServices, createZeropsClient } from '../zerops-stable/maintenance.mjs';

export class DeadDeliveryInputError extends Error {}

/** The tool's two resolving actions (app/scripts/outbox-dead-delivery.mts); `list` is not offered here. */
export const ACTIONS = ['redrive', 'release'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** The tool's own worker key pattern (`WORKER_KEY_PATTERN`). */
const WORKER_KEY = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
/** One line of printable text: no control character at all (the tool refuses CR, LF and TAB). */
const ONE_LINE = /^[^\p{Cc}]+$/u;
export const MAX_OPERATOR_LENGTH = 200;
export const MAX_REASON_LENGTH = 500;

const refuse = (reason) => {
  throw new DeadDeliveryInputError(reason);
};

/** The delivery to resolve, checked as the tool checks it, before any connection is opened. */
export const deadDeliveryRequest = ({ action, messageId, operator, reason, tenantId, workerKey }) => {
  if (!ACTIONS.includes(action)) refuse(`--action must be one of ${ACTIONS.join(', ')}`);
  if (!UUID.test(tenantId ?? '')) refuse('--tenant-id must be a lowercase UUID');
  if (!UUID.test(messageId ?? '')) refuse('--message-id must be a lowercase UUID');
  if (!WORKER_KEY.test(workerKey ?? '')) refuse('--worker-key must be an owned worker key');
  const text = (value, name, maximum) => {
    const trimmed = String(value ?? '').trim();
    if (trimmed.length === 0 || trimmed.length > maximum || !ONE_LINE.test(trimmed)) {
      refuse(`--${name} must be one line of 1 to ${String(maximum)} characters`);
    }
    return trimmed;
  };
  return {
    action,
    messageId,
    operator: text(operator, 'operator', MAX_OPERATOR_LENGTH),
    reason: text(reason, 'reason', MAX_REASON_LENGTH),
    tenantId,
    workerKey,
  };
};

const quoted = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

/** The POSIX sh script for the app container: the tool for this one delivery, and nothing else. */
export const deadDeliveryScript = (request) =>
  [
    'set -eu',
    'umask 077',
    `cd ${REMOTE_APP_ROOT}`,
    'export NODE_ENV=production ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage',
    // A finite command owns its pools, as the app host runs its one-shot children (finiteProcessEnvironment).
    'export ONTOS_DATABASE_POOL_SHARED=false',
    [
      'node scripts/outbox-dead-delivery.mts',
      request.action,
      `--tenant-id ${quoted(request.tenantId)}`,
      `--message-id ${quoted(request.messageId)}`,
      `--worker-key ${quoted(request.workerKey)}`,
      `--operator ${quoted(request.operator)}`,
      `--reason ${quoted(request.reason)}`,
    ].join(' '),
  ].join('\n');

/** Resolves the delivery on the DEV app container; the app must be ACTIVE in the configured project. */
export const resolveDeadDelivery = async ({ config, deps, log, request }) => {
  const services = await deps.assertServices(config);
  if (services.app.status !== 'ACTIVE') refuse('the app must be active before a dead delivery is resolved on it');
  log(
    `outbox dead delivery: ${request.action} --tenant-id ${request.tenantId} --message-id ${request.messageId} --worker-key ${request.workerKey}`,
  );
  deps.remote(deadDeliveryScript(request));
};

const OPTIONS = {
  action: { type: 'string' },
  config: { type: 'string' },
  'message-id': { type: 'string' },
  operator: { type: 'string' },
  reason: { type: 'string' },
  'tenant-id': { type: 'string' },
  'worker-key': { type: 'string' },
};

export const main = async (argv, { env = process.env, log = (line) => process.stderr.write(`${line}\n`) } = {}) => {
  const { values } = parseArgs({ args: argv, options: OPTIONS, strict: true });
  if (!values.config) refuse('--config is required');
  const request = deadDeliveryRequest({
    action: values.action,
    messageId: values['message-id'],
    operator: values.operator,
    reason: values.reason,
    tenantId: values['tenant-id'],
    workerKey: values['worker-key'],
  });
  if (!env.ZEROPS_TOKEN) refuse('ZEROPS_TOKEN is required');
  const config = await loadStableConfig(values.config);
  const client = createZeropsClient({ token: env.ZEROPS_TOKEN });
  return resolveDeadDelivery({
    config,
    deps: { assertServices: (stable) => assertProjectServices(stable, { client }), remote: (script) => runRemote(script) },
    log,
    request,
  });
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    // The modules this calls fail with their own code-authored messages; the inputs were checked before any of them.
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
