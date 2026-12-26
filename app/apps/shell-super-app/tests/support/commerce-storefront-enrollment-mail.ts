import { Effect, FileSystem, Option, Path, Schema } from 'effect';

import { startNativeHttpServer } from './native-http-server.ts';
import { localTlsMaterial, terminateTls } from './storefront-acceptance/local-tls.ts';

/*
 * The capture of the mail transport of the composed enrollment proofs (E29 #1998). SUBSTITUTED: the mail provider. Customer
 * Context's portal realm delivers its mail through the email-delivery package, whose only transport port is the Resend HTTP
 * endpoint it reads from `RESEND_API_URL`; this server is that endpoint. It accepts every mail as the provider does
 * (`{ "id": ... }`) and keeps the message, so a proof reads the verification link the realm sent to the shopper. The
 * transport accepts an `https` endpoint only, so the sink is served over TLS with a certificate made for the run
 * (`local-tls.ts`); the realm's process trusts exactly that certificate through `NODE_EXTRA_CA_CERTS`.
 */

const MailSchema = Schema.Struct({
  html: Schema.optionalKey(Schema.String),
  subject: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  to: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
});

export interface CapturedMail {
  readonly body: string;
  readonly subject: string;
  readonly to: readonly string[];
}

export interface MailSink {
  /** The certificate file the realm's process trusts (`NODE_EXTRA_CA_CERTS`). */
  readonly certificateFile: string;
  /** The endpoint to name as `RESEND_API_URL`. */
  readonly endpoint: string;
  /** Every mail accepted so far, oldest first. */
  readonly mails: () => readonly CapturedMail[];
}

/** Starts the capture; it ends with the scope of the world. */
export const startMailSink = Effect.fn('EnrollmentMail.start')(function* startMailSink() {
  const captured: CapturedMail[] = [];
  const server = yield* startNativeHttpServer(async (request) => {
    const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(MailSchema))(await request.text());
    if (Option.isSome(parsed)) {
      const { html, subject, text, to } = parsed.value;
      captured.push({ body: `${html ?? ''}\n${text ?? ''}`, subject: subject ?? '', to: [to].flat() });
    }
    return Response.json({ id: `captured-${String(captured.length)}` });
  });
  const material = yield* localTlsMaterial();
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'ontos-enrollment-mail-' });
  const certificateFile = path.join(directory, 'certificate.pem');
  yield* fileSystem.writeFileString(certificateFile, material.certificate);
  const port = yield* terminateTls(material, Number(new URL(server.origin).port));
  return {
    certificateFile,
    endpoint: `https://localhost:${String(port)}/emails`,
    mails: () => captured,
  } satisfies MailSink;
});

/** The first link of a captured mail that carries the realm's one-time token. */
export const verificationLinkOf = (mail: CapturedMail): string | undefined => {
  const links = [...mail.body.matchAll(/https?:\/\/[^\s"'<>]+/gu)].map(([link]) => link.replaceAll('&amp;', '&'));
  return links.find((link) => /[?&]token=/u.test(link));
};
