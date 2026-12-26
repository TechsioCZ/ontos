#!/usr/bin/env bash
# Run from app/ before dependencies are available. Match generateGrpcMaterial in ops/spicedb-tls.mts.
set -euo pipefail

mkdir -p -m 0755 .spicedb-tls
scratch="$(mktemp -d .spicedb-tls/.tmp.XXXXXXXX)"
trap 'rm -rf "$scratch"' EXIT
openssl req -x509 -newkey ec \
  -pkeyopt ec_paramgen_curve:prime256v1 -pkeyopt ec_param_enc:named_curve -nodes \
  -days 3650 -subj /CN=spicedb \
  -addext 'subjectAltName=DNS:spicedb,DNS:localhost,IP:127.0.0.1' \
  -addext 'basicConstraints=critical,CA:FALSE' -addext 'extendedKeyUsage=serverAuth' \
  -keyout "$scratch/key.pem" -out "$scratch/cert.pem"

# The SpiceDB container reads both files through a read-only bind mount.
chmod 0644 "$scratch/key.pem" "$scratch/cert.pem"
mv "$scratch/key.pem" "$scratch/cert.pem" .spicedb-tls/
