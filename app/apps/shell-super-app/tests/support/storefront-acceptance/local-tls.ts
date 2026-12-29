import { Effect, FileSystem, Option, Path, Schema, Scope } from 'effect';

import { DeploymentStartupFailure, runToEnd } from './deployments.ts';

/*
 * Local TLS of the browser world (E29 #1906, S4): the reference Storefront is served by `modern serve`, which speaks plain
 * http, and a deployment profile admits an `http` origin only for `localhost` and `127.0.0.1`, so the origin a browser sends
 * (`https://localhost`, `https://b2b.localhost`) is what the profile approves and what the BFF's origin check compares.
 * Between the browser and the process sits one TLS terminator of the harness: a transparent TCP relay behind a TLS server
 * socket. It reads no request and changes none, so the `Host` header, cookies and `Origin` reach the application as the
 * browser sent them.
 *
 * The certificate is made for the run, in the run's own directory, and never committed or installed: no sudo, no
 * keychain, no certificate authority of the machine. Chromium is told to trust exactly this certificate's public key
 * (`--ignore-certificate-errors-spki-list`), so it trusts nothing else it would otherwise refuse.
 *
 * Real: TLS 1.3 handshake, `https` origin, `Secure` cookies stored and sent as for any https site. Not real: the
 * certificate is self-signed and trusted by key fingerprint, and the hop from the terminator to the process is loopback
 * http (no hop of a real deployment is plain).
 */

const crypto = process.getBuiltinModule('node:crypto');
const net = process.getBuiltinModule('node:net');
const tls = process.getBuiltinModule('node:tls');

const BoundAddressSchema = Schema.Struct({ port: Schema.Number });
const ignoreHandshakeFailure = (): undefined => undefined;

const VALIDITY_DAYS = 2;
/** Named curve parameters: LibreSSL otherwise writes explicit ones that some TLS stacks reject. */
const EC_KEY_ARGS = [
  '-newkey',
  'ec',
  '-pkeyopt',
  'ec_paramgen_curve:prime256v1',
  '-pkeyopt',
  'ec_param_enc:named_curve',
];

export interface LocalTls {
  readonly certificate: string;
  readonly key: string;
  /** The base64 SHA-256 of the certificate's public key, as Chromium's `--ignore-certificate-errors-spki-list` names it. */
  readonly spkiFingerprint: string;
}

/** A self-signed server certificate for `localhost`, every `*.localhost` and every `*.ontos.test`, made into `directory` and read back. */
export const localTlsMaterial = Effect.fn('LocalTls.material')(function* localTlsMaterial() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: 'ontos-local-tls-' });
  const keyFile = path.join(directory, 'key.pem');
  const certificateFile = path.join(directory, 'certificate.pem');
  yield* runToEnd({
    args: [
      'req',
      '-x509',
      ...EC_KEY_ARGS,
      '-nodes',
      '-days',
      String(VALIDITY_DAYS),
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,DNS:*.localhost,DNS:*.ontos.test',
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-keyout',
      keyFile,
      '-out',
      certificateFile,
    ],
    directory,
    environment: {},
    executable: 'openssl',
    what: 'The local TLS certificate',
  });
  const key = yield* fileSystem.readFileString(keyFile).pipe(Effect.orDie);
  const certificate = yield* fileSystem.readFileString(certificateFile).pipe(Effect.orDie);
  const spki = new crypto.X509Certificate(certificate).publicKey.export({ format: 'der', type: 'spki' });
  return {
    certificate,
    key,
    spkiFingerprint: crypto.createHash('sha256').update(spki).digest('base64'),
  } satisfies LocalTls;
});

/**
 * Listens on a loopback port with the certificate and relays every connection byte for byte to `targetPort`. Ends with
 * the scope, and drops the connections it still holds. Returns the TLS port.
 */
export const terminateTls = Effect.fn('LocalTls.terminate')(function* terminateTls(
  material: LocalTls,
  targetPort: number,
) {
  const scope = yield* Effect.scope;
  const open = new Set<InstanceType<typeof net.Socket> | InstanceType<typeof tls.TLSSocket>>();
  const server = tls.createServer(
    { cert: material.certificate, key: material.key, minVersion: 'TLSv1.2' },
    (client) => {
      const upstream = net.connect(targetPort, '127.0.0.1');
      open.add(client);
      open.add(upstream);
      const end = () => {
        client.destroy();
        upstream.destroy();
        open.delete(client);
        open.delete(upstream);
      };
      client.on('error', end);
      upstream.on('error', end);
      client.on('close', end);
      upstream.on('close', end);
      client.pipe(upstream);
      upstream.pipe(client);
    },
  );
  server.on('tlsClientError', ignoreHandshakeFailure);
  const port = yield* Effect.callback<number, DeploymentStartupFailure>((resume) => {
    server.once('error', (cause) => {
      resume(
        Effect.fail(new DeploymentStartupFailure({ reason: `The TLS terminator did not start: ${cause.message}` })),
      );
    });
    server.listen(0, '127.0.0.1', () => {
      const bound = Schema.decodeUnknownOption(BoundAddressSchema)(server.address());
      resume(
        Option.match(bound, {
          onNone: () => Effect.fail(new DeploymentStartupFailure({ reason: 'The TLS terminator has no port' })),
          onSome: ({ port: found }) => Effect.succeed(found),
        }),
      );
    });
  });
  yield* Scope.addFinalizer(
    scope,
    Effect.callback<null>((resume) => {
      for (const socket of open) {
        socket.destroy();
      }
      server.close(() => {
        resume(Effect.succeed(null));
      });
    }),
  );
  return port;
});
