import { readFileSync } from 'node:fs';

import { Result, Schema } from 'effect';

import { BROWSER_INPUT_VARIABLE, BrowserInputJson } from '../support/storefront-acceptance/browser-input.ts';

const nodeProcess = process.getBuiltinModule('node:process');

export const input = Result.getOrThrow(
  Schema.decodeUnknownResult(BrowserInputJson)(readFileSync(nodeProcess.env[BROWSER_INPUT_VARIABLE] ?? '', 'utf-8')),
);

const originOf = (deploymentId: string, host: string): string => {
  const deployment = input.deployments.find(({ id }) => id === deploymentId);
  return deployment?.hosts.includes(host) === true ? `http://${host}` : 'about:blank';
};

/** The URL of a published Product address of a deployment, in the language asked or the first that has it. */
export const productUrl = (deploymentId: string, state = 'SHOWN', language?: string) => {
  const page = input.pages.find(
    (entry) =>
      entry.deployment === deploymentId &&
      entry.state === state &&
      (language === undefined || entry.language === language),
  );
  return `${originOf(deploymentId, page?.host ?? '')}${page?.path ?? '/not-published'}`;
};

/** The URL of a published Content or homepage address. */
export const textUrl = (key: string, language = 'cs') => {
  const page = input.textPages.find((entry) => entry.key === key && entry.language === language);
  return `${originOf(page?.deployment ?? '', page?.host ?? '')}${page?.path ?? '/not-published'}`;
};
