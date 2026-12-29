# Deployment (k3s)

Target: a **single-node k3s** VPS (Traefik, `local-path`, no cert-manager) plus a
**separate VPS running Postgres 18**. Originals replicate to Cloudflare R2.

> **Nothing here has been applied yet.** It renders clean and passes
> `--dry-run=client`, but no cluster has been touched. See the blockers below.

## Layout

```
deploy/k3s/
  base/                     Kustomize base (namespace `see`)
    namespace.yaml          Namespace see
    configmap.yaml          MEDIA_ROOT, PUBLIC_BASE_URL, WEB_ORIGIN, LOG_LEVEL, TTLs, R2 endpoint/bucket
    media-pvc.yaml          local-path PVC `media` (200Gi)
    api-deployment.yaml     `see api`, mounts media, /healthz + /readyz
    worker-deployment.yaml  `see worker`, mounts media, higher memory limit
    web-deployment.yaml     TanStack Start Node server (image not built yet)
    services.yaml           api:8080, web:3000
    ingress.yaml            Traefik Ingress (+ ACME certresolver annotation)
    backup-cronjob.yaml     nightly pg_dump -> R2 (initContainer + rclone)
  overlays/prod/kustomization.yaml   image tags (git SHA) + host patch
  bootstrap/admin-job.yaml  one-shot first admin (NOT in the base)
  cluster/traefik-acme.yaml HelmChartConfig enabling Let's Encrypt
  secrets.example.yaml      keys only; never commit real values
```

## Ingress routing (single origin)

`/api`, `/media` and `/s` → `api`; everything else → `web`. Same origin keeps the
session cookie first-party and means no CORS. `/s` is for public share links.

## TLS for the database (the "CA / verify-full" part)

Between two VPSes the DB traffic crosses a network, so use TLS and verify the
server. `sslmode=require` **encrypts but does not verify** — it accepts any
certificate, so it is not protection against a man-in-the-middle. Use
**`sslmode=verify-full`**.

Because the DB VPS gets a real hostname + a **Let's Encrypt** cert (certbot), the
k3s pods already trust the CA — so the `DATABASE_URL` needs **no `sslrootcert`**:

```
postgres://see:PASS@db.<yourdomain>:5432/see?sslmode=verify-full
```

### DB VPS setup (certbot)

1. DNS `db.<yourdomain>` → DB VPS IP.
2. `sudo certbot certonly --standalone -d db.<yourdomain>` (needs port 80 briefly;
   use DNS-01 if 80 is blocked).
3. Postgres cannot read `/etc/letsencrypt` (root 0600), so copy on every renewal
   via `/etc/letsencrypt/renewal-hooks/deploy/postgres.sh`:
   ```sh
   #!/bin/sh
   set -e
   DOMAIN=db.<yourdomain>
   DEST=/etc/postgresql/ssl
   install -d -o postgres -g postgres -m 750 "$DEST"
   install -o postgres -g postgres -m 640 /etc/letsencrypt/live/$DOMAIN/fullchain.pem "$DEST/server.crt"
   install -o postgres -g postgres -m 600 /etc/letsencrypt/live/$DOMAIN/privkey.pem  "$DEST/server.key"
   systemctl reload postgresql
   ```
   `chmod +x` it and run it once.
4. `postgresql.conf`: `ssl=on`, `ssl_cert_file`/`ssl_key_file` as above,
   `ssl_min_protocol_version='TLSv1.2'`.
5. `pg_hba.conf`: `hostssl see see <k3s-node-IP>/32 scram-sha-256` plus
   `hostnossl all all 0.0.0.0/0 reject`.
6. Firewall 5432 to the k3s node IP only.
7. Verify: `select ssl from pg_stat_ssl where pid = pg_backend_pid();` → `t`.

## TLS for the site (Traefik ACME)

Apply `deploy/k3s/cluster/traefik-acme.yaml` (a `HelmChartConfig` in `kube-system`).
It enables the `le` certresolver and persists `acme.json` to a PVC. **This
restarts Traefik**, so do it once, before relying on certs. The Ingress carries
`traefik.ingress.kubernetes.io/router.tls.certresolver: le`.

(Alternative if you'd rather not touch Traefik: install cert-manager. Not needed.)

## Secrets (created out of band, never committed)

```bash
kubectl -n see create secret generic see-secrets \
  --from-literal=DATABASE_URL='postgres://see:PASS@db.<yourdomain>:5432/see?sslmode=verify-full' \
  --from-literal=R2_ACCESS_KEY_ID='…' \
  --from-literal=R2_SECRET_ACCESS_KEY='…'

kubectl -n see create secret generic see-bootstrap \
  --from-literal=email='you@example.com' --from-literal=handle='you' \
  --from-literal=password='<long random>'

kubectl -n see create secret docker-registry ghcr-cred \
  --docker-server=… --docker-username=… --docker-password=…
```

## Deploy order

1. Build & push the images; set `newTag` (git SHA) in `overlays/prod/kustomization.yaml`.
2. `kubectl apply -k deploy/k3s/overlays/prod`.
3. `kubectl -n see apply -f deploy/k3s/bootstrap/admin-job.yaml` — creates the first
   admin from `see-bootstrap`. Check `kubectl -n see logs job/see-bootstrap-admin`.
4. `kubectl apply -f deploy/k3s/cluster/traefik-acme.yaml` (once) and wait for the
   cert.
5. Warm up: create an invite (`see admin invite` via a Job, or `POST /api/admin/invites`).

## Gotchas learned the hard way

- **`local-path` + non-root + fsGroup:** the provisioner does **not** chown volumes
  for `fsGroup`, so a PVC dir owned by root and a pod running as uid 10001 can fail
  to write. If uploads fail with permission errors, add an initContainer that
  `chown`s `/data/media` (planned for a local overlay; verify on the VPS too).
- **RWO on a single node is fine** — access mode is per node, so api and worker
  share the `media` PVC. There is no RWX provisioner; don't look for one.
- **`ReclaimPolicy: Delete`** on the PVC: deleting it destroys originals. R2
  replication is the real durability.
- **Migrations run at startup** under `pg_advisory_lock`, so api and worker
  restarting together is safe.
- **Image decode memory** — `sharp`/libvips holds decoded bitmaps in native
  memory outside the V8 heap, so the worker's 1 Gi container limit is the real
  bound for a 25 MB / ~80 MP source. If you see OOMKills on large uploads, raise
  that limit (or lower the 80 MP cap in `src/photos/photos.service.ts`).
- **Single node = single failure domain.** k3s adds no availability here; the
  backups and R2 are the resilience.

## Blockers before a real deploy

- **Registry:** decide Docker Hub username (or keep GHCR) and replace
  `ghcr.io/CHANGE_ME` everywhere.
- **Hostname:** replace `see.example.com` in `base/configmap.yaml`,
  `base/ingress.yaml`, `overlays/prod/kustomization.yaml`.
- **DB hostname/credentials** for the secret.
- **`web` image does not exist** — the frontend has not been built. Deploy api +
  worker first, or drop the `web` Deployment until the frontend lands.
