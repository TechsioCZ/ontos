import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ActionRequestHashConflict } from '../../src/actions/errors.ts';
import {
  MediaAssetNotFound,
  MediaContentConflict,
  MediaContentErased,
  MediaDisposalBlocked,
  MediaFailureSchema,
  MediaForbidden,
  MediaIngestUncertain,
  MediaIntegrityFailed,
  MediaLengthRequired,
  MediaNotReady,
  MediaTooLarge,
  MediaUnavailable,
  isMediaFailure,
  mediaAssetNotFound,
  mediaFailureStatus,
} from '../../src/media/errors.ts';
import type { MediaFailure } from '../../src/media/errors.ts';

const reason = 'safe reason';

const everyFailure = {
  ActionRequestHashConflict: new ActionRequestHashConflict({ code: 'action_request_hash_conflict', reason }),
  MediaAssetNotFound: new MediaAssetNotFound({ code: 'media_asset_not_found', reason }),
  MediaContentConflict: new MediaContentConflict({ code: 'media_content_conflict', reason }),
  MediaContentErased: new MediaContentErased({ code: 'media_content_erased', reason }),
  MediaDisposalBlocked: new MediaDisposalBlocked({ code: 'media_disposal_blocked', reason }),
  MediaForbidden: new MediaForbidden({ code: 'media_forbidden', reason }),
  MediaIngestUncertain: new MediaIngestUncertain({ code: 'media_ingest_uncertain', reason }),
  MediaIntegrityFailed: new MediaIntegrityFailed({ code: 'media_integrity_failed', reason }),
  MediaLengthRequired: new MediaLengthRequired({ code: 'media_length_required', reason }),
  MediaNotReady: new MediaNotReady({ code: 'media_not_ready', reason }),
  MediaTooLarge: new MediaTooLarge({ code: 'media_too_large', reason }),
  MediaUnavailable: new MediaUnavailable({ code: 'media_unavailable', reason }),
} satisfies Record<MediaFailure['_tag'], MediaFailure>;

it('maps every media failure to exactly one declared HTTP status, exhaustively', () => {
  expect(
    Object.fromEntries(Object.entries(everyFailure).map(([tag, failure]) => [tag, mediaFailureStatus(failure)])),
  ).toEqual({
    ActionRequestHashConflict: 409,
    MediaAssetNotFound: 404,
    MediaContentConflict: 409,
    MediaContentErased: 410,
    MediaDisposalBlocked: 409,
    MediaForbidden: 403,
    MediaIngestUncertain: 503,
    MediaIntegrityFailed: 422,
    MediaLengthRequired: 411,
    MediaNotReady: 409,
    MediaTooLarge: 422,
    MediaUnavailable: 503,
  });
});

it('decodes every failure through the closed union and rejects an unknown tag', () => {
  for (const failure of Object.values(everyFailure)) {
    expect(Schema.is(MediaFailureSchema)(failure)).toBe(true);
    expect(isMediaFailure(failure)).toBe(true);
  }
  expect(isMediaFailure({ _tag: 'SomethingElse', code: 'x', reason })).toBe(false);
});

it('does not disclose tenant or authorization details in the not-found reason', () => {
  expect(mediaAssetNotFound().reason).not.toMatch(/tenant|forbidden|exists/iu);
});
