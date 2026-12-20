#!/usr/bin/env node
// STABLE's emergency tool for dead Outbox deliveries (zerops-stage.yml mode outbox-dead-delivery, over the project VPN):
//
//   ZEROPS_TOKEN=… ZEROPS_PROJECT_ID=… ZEROPS_APP_SERVICE_ID=… node ops/zerops-stable/outbox-dead-delivery.mjs \
//     --action list|release --operator WHO [--tenant-id UUID --message-id UUID --worker-key KEY --reason WHY]
//
// It runs the serving release's audited tool on the app container (`node scripts/outbox-dead-delivery.mts`, what
// `pnpm outbox:dead-delivery` runs) with the container's own database identity: `list` (read only), or `release` for
// exactly one delivery (ends it without delivery; the tool records the operator, the reason, the database session user
// and the time). `redrive` is not offered: the dead delivery this is for belongs to a worker the serving release
// cannot run, so a redriven one only dies again.
//
// The repository and its logs are public, and the serving release's tool may be older than this file, so nothing the
// tool prints reaches the log as it is. Its output is read here, and only what this file writes is printed: per dead
// delivery its delivery id, Tenant, message, worker key, attempts and the time it died, and the total; for a release the
// ids of the tool's outcome line; for a failure the tool's code and code-written reason. Anything else is withheld.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  DeadDeliveryInputError,
  deadDeliveryRequest,
  deadDeliveryScript,
} from '../zerops-dev/outbox-dead-delivery.mjs';
import { REMOTE_APP_ROOT, runRemote } from './gha-bootstrap.mjs';
import { assertProjectServices, createZeropsClient } from './maintenance.mjs';
import { STABLE_PORTAL_TARGET } from './stage-commerce-portal.mjs';

export { DeadDeliveryInputError };

/** The preserved STABLE project and its app service: the only target, whatever the inputs say. */
export const STABLE_TARGET = STABLE_PORTAL_TARGET;
export const ACTIONS = ['list', 'release'];
/** The tool's own bound for `list --limit`; a list this long may have been cut short. */
export const LIST_LIMIT = 500;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const KEY = '[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*\\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*';
const TIME = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z';
/** One `list` line up to its last error, which is never read. A release older than the delivery id prints no `delivery=`. */
const LISTED = new RegExp(
  `^--tenant-id (${UUID}) --message-id (${UUID}) --worker-key (${KEY}) \\(attempts (\\d+)\\)(?: delivery=(${UUID}))? ` +
    `consumer=\\S+ trackedRevision=\\S+ deadSince=(${TIME}) lastError=`,
  'u',
);
const NONE_LISTED = 'No dead Outbox deliveries match.';
/** The outcome line, as the tool prints it now and as releases before 1757f0141b began it (they go on to a role name). */
const RELEASED = new RegExp(
  `^Released delivery (${UUID})(?:: | \\()--tenant-id (${UUID}) --message-id (${UUID}) --worker-key (${KEY})(?:$| \\()`,
  'u',
);
/** The tool's failure line carries its code-authored reason: a code and a code-written reason, or a class. */
const FAILED =
  /OutboxDeadDeliveryCommandError: ((?:The (?:release|list) did not (?:take effect|complete) \(|Expected ).*)$/mu;
const OPERATOR = /^[^\p{Cc}]{1,200}$/u;

const refuse = (reason) => {
  throw new DeadDeliveryInputError(reason);
};

/** The request, checked before anything connects: `list` takes no delivery and no reason, `release` one exact delivery. */
export const operatorRequest = ({ action, messageId, operator, reason, tenantId, workerKey }) => {
  if (!ACTIONS.includes(action)) refuse(`--action must be one of ${ACTIONS.join(', ')}`);
  if (action === 'release') return deadDeliveryRequest({ action, messageId, operator, reason, tenantId, workerKey });
  if ([messageId, reason, tenantId, workerKey].some((value) => (value ?? '') !== '')) {
    refuse('list takes no tenant-id, message-id, worker-key or reason');
  }
  if (!OPERATOR.test(operator ?? '')) refuse('--operator must be one line of 1 to 200 characters');
  return { action, operator };
};

/** The POSIX sh script for the app container: the tool's read-only list, and nothing else. */
export const listScript = () =>
  [
    'set -eu',
    'umask 077',
    `cd ${REMOTE_APP_ROOT}`,
    'export NODE_ENV=production ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage',
    'export ONTOS_DATABASE_POOL_SHARED=false',
    `node scripts/outbox-dead-delivery.mts list --limit ${String(LIST_LIMIT)}`,
  ].join('\n');

/** The script for a request: the list, or the release of the one delivery (zerops-dev's script, quoted the same way). */
export const operatorScript = (request) => (request.action === 'list' ? listScript() : deadDeliveryScript(request));

const lines = (text) =>
  String(text)
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '');

/** The dead deliveries as the public log may carry them, their total, and how many other lines were withheld. */
export const publicList = (stdout) => {
  const printed = [];
  let none = false;
  let withheld = 0;
  for (const line of lines(stdout)) {
    const match = LISTED.exec(line);
    if (match) {
      const [, tenantId, messageId, workerKey, attempts, deliveryId, deadSince] = match;
      printed.push(
        `delivery ${deliveryId ?? '(not printed by the serving release)'} --tenant-id ${tenantId} ` +
          `--message-id ${messageId} --worker-key ${workerKey} attempts ${attempts} deadSince ${deadSince}`,
      );
    } else if (line === NONE_LISTED) {
      none = true;
    } else {
      withheld += 1;
    }
  }
  if (printed.length === 0 && !none) refuse('the tool printed no list this mode can read; its output is withheld');
  const total = `total: ${String(printed.length)} dead Outbox ${printed.length === 1 ? 'delivery' : 'deliveries'}`;
  return [
    ...printed,
    printed.length >= LIST_LIMIT ? `${total} (the tool lists at most ${String(LIST_LIMIT)}; more may be dead)` : total,
    ...(withheld > 0 ? [`${String(withheld)} other line(s) of the tool's output withheld`] : []),
  ];
};

/** The released delivery as the public log may carry it: the ids of the tool's outcome line for this delivery. */
export const publicOutcome = (stdout, request) => {
  for (const line of lines(stdout)) {
    const match = RELEASED.exec(line);
    if (!match) continue;
    const [, deliveryId, tenantId, messageId, workerKey] = match;
    if (tenantId !== request.tenantId || messageId !== request.messageId || workerKey !== request.workerKey) continue;
    return [
      `Released delivery ${deliveryId}: --tenant-id ${tenantId} --message-id ${messageId} --worker-key ${workerKey}`,
    ];
  }
  return ['the tool succeeded, but printed no outcome line this mode can read; its output is withheld'];
};

/** A failed run as the public log may carry it: the tool's code-authored reason, or the exit status alone. */
export const publicFailure = ({ status, stderr, stdout }) => {
  const reason = FAILED.exec(`${String(stdout)}\n${String(stderr)}`)?.[1];
  if (reason !== undefined) return `the tool refused: ${reason}`;
  if (status === 255) return 'ssh could not reach the app container (exit 255); its output is withheld';
  return `the tool failed (exit ${String(status)}) without a reason this mode can print; its output is withheld`;
};

export class DeadDeliveryToolError extends Error {
  name = 'DeadDeliveryToolError';
}

/** Runs the request on STABLE's app container; the project and the app must be STABLE's, and the app active. */
export const runOperatorRequest = async ({ deps, log, request }) => {
  const services = await deps.assertServices(STABLE_TARGET);
  if (services.app.status !== 'ACTIVE') refuse('the app must be active before the tool runs on it');
  log(
    request.action === 'list'
      ? `outbox dead delivery on STABLE: list, by ${request.operator}`
      : `outbox dead delivery on STABLE: release --tenant-id ${request.tenantId} --message-id ${request.messageId} ` +
          `--worker-key ${request.workerKey}, by ${request.operator}`,
  );
  const result = deps.remote(operatorScript(request));
  if (result.status !== 0) throw new DeadDeliveryToolError(publicFailure(result));
  for (const line of request.action === 'list' ? publicList(result.stdout) : publicOutcome(result.stdout, request)) {
    log(line);
  }
};

const OPTIONS = {
  action: { type: 'string' },
  'message-id': { type: 'string' },
  operator: { type: 'string' },
  reason: { type: 'string' },
  'tenant-id': { type: 'string' },
  'worker-key': { type: 'string' },
};

export const main = async (argv, { env = process.env, log = (line) => process.stderr.write(`${line}\n`) } = {}) => {
  const { values } = parseArgs({ args: argv, options: OPTIONS, strict: true });
  const request = operatorRequest({
    action: values.action,
    messageId: values['message-id'],
    operator: values.operator,
    reason: values.reason,
    tenantId: values['tenant-id'],
    workerKey: values['worker-key'],
  });
  if (env.ZEROPS_PROJECT_ID !== STABLE_TARGET.projectId || env.ZEROPS_APP_SERVICE_ID !== STABLE_TARGET.services.app) {
    refuse('Unexpected STABLE target');
  }
  if (!env.ZEROPS_TOKEN) refuse('ZEROPS_TOKEN is required');
  const client = createZeropsClient({ token: env.ZEROPS_TOKEN });
  return runOperatorRequest({
    deps: {
      assertServices: (target) => assertProjectServices(target, { client }),
      remote: (script) => runRemote(script, { withhold: true }),
    },
    log,
    request,
  });
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    // Every message that reaches here is written by this file or the modules it calls, never read from the tool.
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
