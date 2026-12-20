import { describe, expect, it } from 'effect-rstest';

import { communicationsManifest } from '../../vertical.manifest.ts';
import { outboxWorkers } from '../../src/workers/index.ts';

describe('No automatic destructive mechanism (#1410 AC-05 AC-12, PRIV-COM-05/06/16, E)', () => {
  it('exposes no Action whose key or verb can dispose of data: the only Actions are the existing template, language and intake ones', () => {
    const keys = communicationsManifest.publicSurface.actions.map((action) => action.descriptor.actionKey);
    expect(
      keys.filter((key) => /(?:delete|purge|anonymi[sz]e|erase|shred|wipe|cleanup|dispos|retention|dsr)/iu.test(key)),
    ).toEqual([]);
  });

  it('registers exactly five workers, the pre-handoff worker, the Privacy handoff recorder, the reconciliation worker, the outcome reporter and the handoff relay: no expiry, retention, cleanup or disposition worker exists', () => {
    expect(outboxWorkers.map((worker) => worker.descriptor.workerKey)).toEqual([
      'communications.core.prepare-message-handoff',
      'communications.core.receive-privacy-measure',
      'communications.core.reconcile-provider-evidence',
      'communications.core.report-privacy-owner-outcome',
      'communications.core.request-message-handoff',
    ]);
  });
});
