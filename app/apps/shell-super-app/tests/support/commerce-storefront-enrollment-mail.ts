import { Buffer } from 'node:buffer';

import { NodeSocketServer } from '@effect/platform-node';
import { Effect } from 'effect';
import { NetAddress } from 'effect/net';
import { Socket } from 'effect/socket';

interface CapturedMail {
  readonly body: string;
  readonly to: string;
}

export interface MailSink {
  readonly mails: () => readonly CapturedMail[];
  readonly port: number;
}

/** The platform SMTP transport sends multipart/alternative with wrapped base64 text and HTML parts. */
const bodyOf = (message: string) =>
  [...message.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n(?<encoded>[\s\S]*?)\r\n--/gu)]
    .map(({ groups }) => Buffer.from(groups?.['encoded'] ?? '', 'base64').toString('utf-8'))
    .join('\n');

/** One submission per connection, as in email-dispatch's SMTP transport proof. */
const receive = (socket: Socket.Socket, captured: CapturedMail[]) =>
  Effect.gen(function* receiveMail() {
    const pull = yield* Socket.readerString(socket, 'utf-8');
    const { write } = yield* socket.writer;
    yield* write('220 localhost ESMTP\r\n');
    let buffer = '';
    let to = '';
    let inData = false;
    while (true) {
      const separator = inData ? '\r\n.\r\n' : '\r\n';
      const end = buffer.indexOf(separator);
      if (end === -1) {
        buffer += (yield* pull).join('');
        continue;
      }
      const unit = buffer.slice(0, end);
      buffer = buffer.slice(end + separator.length);
      if (inData) {
        captured.push({ body: bodyOf(unit), to });
        inData = false;
      } else if (unit.startsWith('RCPT TO:<')) {
        to = unit.slice('RCPT TO:<'.length, -1);
      } else if (unit === 'DATA' && to !== '') {
        inData = true;
      } else if (unit === 'QUIT') {
        return yield* write('221 Bye\r\n');
      } else if (!(unit.startsWith('EHLO ') || unit.startsWith('MAIL FROM:'))) {
        return yield* write('500 Unexpected command\r\n');
      }
      yield* write(inData ? '354 Send message\r\n' : '250 OK\r\n');
    }
  });

/** Substitute only the reserved-domain SMTP receiver, scoped to this world's lifetime. */
export const startMailSink = Effect.fn('EnrollmentMail.start')(function* startMailSink() {
  const captured: CapturedMail[] = [];
  const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 });
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* Effect.die('Enrollment SMTP capture requires an IP socket');
  }
  yield* server.run((socket) => receive(socket, captured).pipe(Effect.scoped)).pipe(Effect.forkScoped);
  return { mails: () => captured, port: server.address.port } satisfies MailSink;
});

/** The first link of a captured mail that carries the realm's one-time token. */
export const verificationLinkOf = (mail: CapturedMail): string | undefined => {
  const links = [...mail.body.matchAll(/https?:\/\/[^\s"'<>]+/gu)].map(([link]) => link.replaceAll('&amp;', '&'));
  return links.find((link) => /[?&]token=/u.test(link));
};
