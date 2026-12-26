import { X509Certificate, createPrivateKey } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { Effect, FileSystem, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

import { LOCAL_SPICEDB_TLS_DIRECTORY, LocalSpicedbTlsLive } from '../local-spicedb-tls.mts';
import { OpsShell } from '../ops/ops-shell.mts';
import { generateGrpcMaterial } from '../ops/spicedb-tls.mts';

// DER of the prime256v1 OID (1.2.840.10045.3.1.7): present only when the key names its curve.
const PRIME256V1_OID = Buffer.from('06082a8648ce3d030107', 'hex');

it.effect('generates a gRPC server certificate for the SpiceDB names with a named curve SpiceDB accepts', () =>
  Effect.gen(function* generatesGrpcMaterial() {
    const material = yield* generateGrpcMaterial;
    const certificate = new X509Certificate(material.certificate);
    expect(certificate.checkHost('spicedb')).toBe('spicedb');
    expect(certificate.checkHost('localhost')).toBe('localhost');
    expect(certificate.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(certificate.ca).toBe(false);
    expect(certificate.checkPrivateKey(createPrivateKey(Redacted.value(material.privateKey)))).toBe(true);
    // Go's X.509 parser requires a named-curve OID instead of explicit EC field parameters.
    const publicKey = certificate.publicKey.export({ format: 'der', type: 'spki' });
    expect(certificate.publicKey.asymmetricKeyType).toBe('ec');
    expect(publicKey.includes(PRIME256V1_OID)).toBe(true);
  }).pipe(Effect.provide(LocalSpicedbTlsLive)),
);

const withoutPaths = (args: readonly string[]) =>
  args.filter((_, index) => args[index - 1] !== '-keyout' && args[index - 1] !== '-out');

it.effect('creates the pre-install worker pair with the local OpenSSL options and bind-mount permissions', () =>
  Effect.gen(function* workerTls() {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const shell = yield* OpsShell;
    const script = fileURLToPath(new URL('../ci/create-spicedb-tls.sh', import.meta.url));
    // Record the arguments while still generating real files. Only the two output paths differ.
    const options = yield* shell.run({
      args: ['-c', String.raw`openssl() { printf "%s\n" "$@"; command openssl "$@"; }; source "$1"`, 'bash', script],
      command: 'bash',
      cwd,
    });
    yield* generateGrpcMaterial.pipe(
      Effect.provideService(OpsShell, {
        run: (command) => {
          expect(command.command).toBe('openssl');
          expect(withoutPaths(options.trim().split('\n'))).toEqual(withoutPaths(command.args));
          return shell.run(command);
        },
      }),
    );
    const directory = `${cwd}/${LOCAL_SPICEDB_TLS_DIRECTORY}`;
    const cert = `${directory}/cert.pem`;
    const key = `${directory}/key.pem`;
    for (const file of [cert, key]) {
      expect((yield* fs.stat(file)).mode % 0o1000).toBe(0o644);
    }
    const certificate = new X509Certificate(yield* fs.readFileString(cert));
    expect(certificate.checkPrivateKey(createPrivateKey(yield* fs.readFileString(key)))).toBe(true);
  }).pipe(Effect.provide(LocalSpicedbTlsLive)),
);
