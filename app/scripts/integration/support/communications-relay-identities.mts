import { registeredWorkloadCallReceiverIssue } from '@app/core-runtime';
import type { OntosModuleDeploymentContract } from '@app/core-runtime';
import { expect } from 'effect-rstest';

/** A relay job can continue through another owner. Check each published hop against its receiver before seeding. */
export const relayJobIdentity = (contracts: readonly OntosModuleDeploymentContract[], jobKey: string) => {
  const bindable = new Set<string>();
  const pending = new Set<string>();
  for (const { manifest } of contracts) {
    for (const call of manifest.registeredWorkloadCalls ?? []) {
      if (call.jobKey !== jobKey) {
        continue;
      }
      const receiver = contracts.find(({ deployment }) => deployment.appId === call.audience);
      if (receiver === undefined) {
        pending.add(call.workloadKey);
      } else {
        expect(registeredWorkloadCallReceiverIssue(call, receiver)).toBeUndefined();
        bindable.add(call.workloadKey);
      }
    }
  }
  return { bindable: [...bindable].toSorted(), pending: [...pending].toSorted() };
};
