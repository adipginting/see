# syntax=docker/dockerfile:1

# ---- build ------------------------------------------------------------------
FROM rust:1.92-bookworm AS build
WORKDIR /app

# Migrations are embedded into the binary by sqlx::migrate!, so they must be
# present at compile time.
COPY Cargo.toml Cargo.lock ./
COPY migrations ./migrations
COPY src ./src

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/app/target \
    cargo build --release --bin see \
 && cp target/release/see /usr/local/bin/see

# ---- runtime ----------------------------------------------------------------
# Pure Rust, no system image libraries needed. debian-slim (not distroless) so
# we can create uid 10001 to match the k8s securityContext exactly.
FROM debian:bookworm-slim AS runtime

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --user-group --no-create-home --shell /usr/sbin/nologin see \
 && mkdir -p /data/media \
 && chown -R 10001:10001 /data

# Outbound TLS (Postgres verify-full, R2) uses the system trust store.
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    BIND=0.0.0.0:8080 \
    MEDIA_ROOT=/data/media

COPY --from=build /usr/local/bin/see /usr/local/bin/see

USER 10001:10001
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/see"]
CMD ["api"]
