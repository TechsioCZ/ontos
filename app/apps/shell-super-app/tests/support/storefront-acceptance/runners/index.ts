import type { AcceptanceRunner } from './context.ts';
import { dsRunners } from './ds.ts';
import { e1AddressRunners } from './e1-addresses.ts';
import { e1BrowserRunners } from './e1-browser.ts';
import { e1ChangeRunners } from './e1-changes.ts';
import { e1ConsumerRunners } from './e1-consumer.ts';
import { e1ContentRunners } from './e1-content.ts';
import { e1DeploymentRunners } from './e1-deployment.ts';
import { e1FaultRunners } from './e1-faults.ts';
import { e1LanguageRunners } from './e1-language.ts';
import { e1ListingRunners } from './e1-listing.ts';
import { e1PageRunners } from './e1-pages.ts';
import { e1PathRunners } from './e1-paths.ts';
import { e1RecoveryRunners } from './e1-recovery.ts';
import { e1RevocationRunners } from './e1-revocation.ts';
import { e1SignedInRunners } from './e1-signed-in.ts';
import { harnessRunners } from './harness.ts';
import { e1StructuredRunners } from './structured-facts.ts';
import { qd1Runners } from './qd1.ts';
import { qd3Runners } from './qd3.ts';
import { qdRunners } from './qd.ts';
import { qd4Runners } from './qd4.ts';

/**
 * Every runner of the acceptance, by the id of its registry row. A lane that builds a feature adds its runner file here
 * and its row in `scenarios.ts`; a row without a runner is reported NOT_RUN, naming this directory.
 */
export const acceptanceRunners: readonly AcceptanceRunner[] = [
  ...e1DeploymentRunners,
  ...e1PageRunners,
  ...e1PathRunners,
  ...e1LanguageRunners,
  ...e1ContentRunners,
  ...e1ListingRunners,
  ...e1BrowserRunners,
  ...e1AddressRunners,
  ...e1ChangeRunners,
  ...e1RecoveryRunners,
  ...e1ConsumerRunners,
  ...e1FaultRunners,
  ...e1RevocationRunners,
  ...e1SignedInRunners,
  ...e1StructuredRunners,
  ...qdRunners,
  ...qd1Runners,
  ...qd3Runners,
  ...qd4Runners,
  ...dsRunners,
  // H-04 scans every exchange recorded before it, so the harness's own proofs run last.
  ...harnessRunners,
];
export type { AcceptanceRunner } from './context.ts';
