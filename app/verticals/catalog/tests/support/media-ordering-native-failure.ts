import { Effect, Result, Schema } from 'effect';
import type { ChildProcessSpawner } from 'effect/process';

/**
 * The one failure vocabulary of the native Catalog media-ordering proof. Each `stage` names the step
 * of the owner/receiver handshake that refused, so a failed proof reports where it stopped instead of
 * surfacing an opaque defect. It lives beside the proof rather than inside it because the proof file
 * owns the shared owner-build Context service.
 */
export class MediaOrderingNativeFailure extends Schema.TaggedError<MediaOrderingNativeFailure>()(
  'MediaOrderingNativeFailure',
  {
    exitCode: Schema.optionalKey(Schema.Number),
    signal: Schema.optionalKey(Schema.String),
    stage: Schema.String,
    stderr: Schema.optionalKey(Schema.String),
    stderrTruncated: Schema.optionalKey(Schema.Boolean),
  },
) {}

/** The failure for one refused `stage`, ready to offer to a queue or fail with. */
export const mediaOrderingFailure = (stage: string) => new MediaOrderingNativeFailure({ stage });

const redactedReceiverStderr = (text: string) =>
  text
    .replaceAll(/(?<scheme>\b[\w+.-]+:\/\/)[^\s/@]+@/gu, '$<scheme>[redacted]@')
    .replaceAll(/eyJ[\w-]+\.[\w-]+\.[\w-]+/gu, '[redacted]')
    .replaceAll(/(?<label>\bBearer\s+)[^\s"'`,;]+/giu, '$<label>[redacted]')
    .replaceAll(
      /(?<label>\b(?:password|client_secret|access_token|refresh_token|api_key)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      '$<label>[redacted]',
    );

export const mediaOrderingReceiverFailure = Effect.fn('MediaOrderingNativeFailure.receiver')(function* receiverFailure(
  stage: 'receiver-eof' | 'receiver-protocol',
  child: Pick<ChildProcessSpawner.ChildProcessHandle, 'exitCode' | 'isRunning'>,
  captured: Uint8Array,
  incomplete: boolean,
) {
  const running = yield* Effect.result(child.isRunning);
  const status = Result.isSuccess(running) && !running.success ? yield* Effect.result(child.exitCode) : undefined;
  const decoded = new TextDecoder().decode(captured);
  // On a live child or a full capture, omit the incomplete line before redacting credentials.
  const complete = incomplete ? decoded.slice(0, Math.max(0, decoded.lastIndexOf('\n') + 1)) : decoded;
  const redacted = redactedReceiverStderr(complete);
  const diagnostic = {
    stage,
    stderr: redacted.slice(0, 4096),
    stderrTruncated: incomplete || redacted.length > 4096,
  };
  if (status === undefined) {
    return new MediaOrderingNativeFailure(diagnostic);
  }
  if (Result.isSuccess(status)) {
    return new MediaOrderingNativeFailure({ ...diagnostic, exitCode: status.success });
  }
  const { cause } = status.failure.reason;
  const signal = Schema.is(Schema.Struct({ message: Schema.String }))(cause)
    ? /receipt of signal: '(?<signal>SIG[A-Z0-9]+)'/u.exec(cause.message)?.groups?.['signal']
    : undefined;
  return new MediaOrderingNativeFailure(signal === undefined ? diagnostic : { ...diagnostic, signal });
});

/** Continues when `condition` holds, and otherwise refuses naming `stage`. */
export const requireMediaOrderingCondition = (condition: boolean, stage: string) =>
  condition ? Effect.void : Effect.fail(mediaOrderingFailure(stage));
