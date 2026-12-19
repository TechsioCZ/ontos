import { describe, expect, it } from 'effect-rstest';

import { underPublicPrefix } from '../../api/public-documents-server.ts';

/* The public key stands in the path, so only requests to such a path are kept out of the log and the trace (#1736). */

describe('the requests kept out of the log and the trace', () => {
  it('are the ones whose path lies under the public prefix, never one whose query only quotes it', () => {
    for (const url of [
      '/channel-publication/public/key',
      '/channel-publication-api/channel-publication/public/key/part?x=1',
    ]) {
      expect(underPublicPrefix({ url })).toBe(true);
    }
    for (const url of [
      '/channel-publication-api/targets?next=/channel-publication/public/key',
      '/channel-publication-api/targets?/channel-publication/public/',
    ]) {
      expect(underPublicPrefix({ url })).toBe(false);
    }
  });
});
