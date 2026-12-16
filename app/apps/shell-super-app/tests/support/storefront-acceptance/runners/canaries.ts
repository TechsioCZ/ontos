import type { Canary } from '../scanners.ts';
import type { RunContext } from './context.ts';

/* What a visitor, a browser or a log could learn of the run must never hold any of these. */

export const named = (label: string, value: string): Canary => ({ label, value });

/** Every credential, token and id of the run so far; a token obtained after this call is not in it. */
export const runCanaries = ({ acceptance, recorder }: RunContext): Canary[] => [
  ...acceptance.clients.flatMap((client) => [
    named(`the client secret of ${client.deployment}`, client.secret),
    named(`the client id of ${client.deployment}`, client.principalId),
    named(
      `the Basic credential of ${client.deployment}`,
      Buffer.from(`${client.principalId}:${client.secret}`).toString('base64'),
    ),
    named(`the application id of ${client.deployment}`, client.applicationUuid),
    named(`the Tenant id of ${client.deployment}`, client.tenantId),
  ]),
  named('the staff API key of Tenant A', acceptance.staffSecret),
  ...recorder.secrets
    .filter(
      (secret) => !acceptance.clients.some((client) => client.secret === secret) && secret !== acceptance.staffSecret,
    )
    .map((secret) => named('another secret of the run (an access token or an address database setting)', secret)),
];
