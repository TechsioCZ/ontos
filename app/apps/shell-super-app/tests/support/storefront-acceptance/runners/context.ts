import type { Effect } from 'effect';

import type { IngestedTest } from '../playwright.ts';
import type { Observation } from '../runner.ts';
import type { PublishedPage, PublishedTextPage } from '../addresses.ts';
import type { RelayedCall } from '../owner-relay.ts';
import type { StartedDeployment } from '../deployments.ts';
import type { Recorder } from '../recorder.ts';
import type { AcceptanceWorld } from '../world.ts';

/*
 * What a runner is given: the seeded world, the deployments that are up and the recorder every observed exchange goes
 * through. A runner returns an `Observation`: the artifacts it recorded and every check it made, those that held and
 * those that did not. It never decides PASS or FAIL itself; `runScenarios` does, from those two lists.
 */

export interface RunContext {
  readonly acceptance: AcceptanceWorld;
  readonly addressRevision: (deployment: string) => number;
  /** The tests of the Playwright result ingested for this run, each with the trace a row may cite; empty when none was. */
  readonly browser: readonly IngestedTest[];
  /** The calls the deployments made of the Storefront API while the browser project ran. */
  readonly browserCalls: () => readonly RelayedCall[];
  /** The path of every file of the application's client build, as a deployment serves it below `/static/`. */
  /** The SHA-256 of each built client file, by the path it is served under. */
  readonly clientDigests: ReadonlyMap<string, string>;
  readonly clientFiles: readonly string[];
  readonly deployments: readonly StartedDeployment[];
  /** Apply address changes through the deployment's authorized Registry Actions. */
  readonly operate: (
    deployment: string,
    commands: readonly object[],
  ) => Effect.Effect<{ readonly code: number; readonly output: string }, string>;
  /** Every call the deployments have made of the Storefront API so far, oldest first. */
  readonly ownerCalls: () => readonly RelayedCall[];
  /** The Product addresses each deployment was given before it started. */
  readonly pages: readonly (PublishedPage & { readonly deployment: string })[];
  readonly recorder: Recorder;
  readonly restart: (deployment: string) => Effect.Effect<void, string>;
  /** The Content and homepage addresses the run published. */
  readonly textPages: readonly (PublishedTextPage & { readonly deployment: string })[];
}

/** A runner is registered under the id of the registry row it answers. */
export interface AcceptanceRunner {
  readonly id: string;
  // The world and the deployments are the context; a runner needs no other requirement.
  readonly run: (context: RunContext) => Effect.Effect<Observation, string>;
}
