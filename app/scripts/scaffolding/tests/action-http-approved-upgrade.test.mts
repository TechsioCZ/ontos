/**
 * The approved-execution upgrade adds one operation to an endpoint that already exists. These cases pin
 * that its body is only the mandate handle, that it reuses the owner's own failure wiring, that it is
 * never part of the default scaffold, and that a second run changes nothing.
 */
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  upgradeActionHttpApprovedClient,
  upgradeActionHttpApprovedContract,
  upgradeActionHttpApprovedServer,
} from '../action-http/approved-execution.mts';
import { renderActionHttpArtifacts } from '../action-http/scaffold.mts';
import type { OntosVerticalMetadata } from '../shared.mts';

const ACTION = 'create-brand';
const APP_ID = 'catalog';
const MODULE_ID = 'commerce.catalog';

const vertical: OntosVerticalMetadata = {
  appId: APP_ID,
  directory: '/workspace/verticals/catalog',
  manifestContent: '',
  manifestPath: '/workspace/verticals/catalog/vertical.manifest.ts',
  moduleId: MODULE_ID,
  packageContent: '{}',
  packageJson: {},
  packageName: '@app/catalog',
  packagePath: '/workspace/verticals/catalog/package.json',
  registrationContent: '',
  registrationPath: '/workspace/verticals/catalog/vertical.registration.ts',
  slug: 'catalog',
  topologyEntry: {},
};

const artifacts = renderActionHttpArtifacts({
  action: ACTION,
  declaration: { modes: ['run', 'propose', 'approve'] },
  errors: [],
  idempotency: 'required',
  payloadSchema: Schema.Struct({ name: Schema.String }),
  vertical,
});

const owner = { action: ACTION, moduleId: MODULE_ID };
const occurrences = (content: string, text: string): number => content.split(text).length - 1;

it('never offers approved execution from the default scaffold', () => {
  for (const content of [artifacts.contract, artifacts.server, artifacts.client]) {
    expect(content).not.toContain('execute-approved');
    expect(content).not.toContain('executeApproved');
    expect(content).not.toContain('mandate');
  }
});

it('adds one operation whose whole body is the mandate handle, and changes nothing on a second run', () => {
  const contract = upgradeActionHttpApprovedContract({ ...owner, appId: APP_ID, content: artifacts.contract });
  const server = upgradeActionHttpApprovedServer({ ...owner, content: artifacts.server });
  const client = upgradeActionHttpApprovedClient({ ...owner, content: artifacts.client });

  expect(occurrences(contract, "'/catalog/actions/create-brand/execute-approved'")).toBe(1);
  expect(contract).toContain('payload: ActionMandateExecutionPayloadSchema,');
  expect(contract).toContain('success: CreateBrandResultSchema,');
  expect(server).toContain('mandateId: payload.mandateId,');
  expect(server).toContain('mapError: mapCreateBrandActionProblem,');
  expect(server).toContain("handle('executeApproved'");
  expect(client).toContain('client.createBrandAction.executeApproved({ payload: { mandateId } })');
  expect(client.startsWith(artifacts.client.trimEnd())).toBe(true);

  expect(upgradeActionHttpApprovedContract({ ...owner, appId: APP_ID, content: contract })).toBe(contract);
  expect(upgradeActionHttpApprovedServer({ ...owner, content: server })).toBe(server);
  expect(upgradeActionHttpApprovedClient({ ...owner, content: client })).toBe(client);
});

it('fails closed on a server that does not bind the governed runner', () => {
  expect(() =>
    upgradeActionHttpApprovedServer({
      ...owner,
      content: artifacts.server.replaceAll('bindActionHttpRunner', 'ownerRunner'),
    }),
  ).toThrow(/bindActionHttpRunner/u);
});
