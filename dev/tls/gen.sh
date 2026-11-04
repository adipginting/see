#!/usr/bin/env bash
# Generates a throwaway local CA + server cert so dev Postgres speaks TLS,
# mirroring production. DEV ONLY — never use these keys anywhere real.
set -euo pipefail
cd "$(dirname "$0")"

openssl req -x509 -newkey rsa:4096 -sha256 -days 3650 -nodes \
  -keyout ca.key -out ca.crt -subj "/CN=see-dev-ca" \
  -addext "basicConstraints=critical,CA:TRUE"

openssl req -newkey rsa:2048 -nodes \
  -keyout server.key -out server.csr -subj "/CN=localhost"

openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -out server.crt -days 825 -sha256 \
  -extfile <(printf "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth")

rm -f server.csr ca.srl

# Postgres refuses to load a key that is group/world readable; the container's
# postgres user is uid 999. Chown it from inside a container so no sudo is needed.
docker run --rm -u 0 -v "$PWD":/t postgres:18 \
  sh -c "chown 999:999 /t/server.key && chmod 600 /t/server.key"

echo "wrote ca.crt, server.crt, server.key (key owned by uid 999)"
