# syntax=docker/dockerfile:1

FROM debian:bookworm-slim AS fetcher

ARG PARANO1D_VERSION=v2.1.0
ARG PARANO1D_SHA256=f7c0ca22899e6a157fd61d0e140ba67b8c69c5a60d5bad19c6d2269adc6973fa
ARG PARANO1D_TARBALL=parano1d-core-${PARANO1D_VERSION}-linux-x86_64.tar.gz
ARG PARANO1D_BASE_URL=https://github.com/ignotusnemo/parano1d/releases/download/${PARANO1D_VERSION}

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl tar \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /tmp/fetch

RUN set -eux; \
  arch="$(uname -m)"; \
  if [ "${arch}" != "x86_64" ]; then \
    echo "ERROR: ${PARANO1D_TARBALL} targets x86_64, but build architecture is ${arch}" >&2; \
    exit 1; \
  fi; \
  curl -fsSL -o "${PARANO1D_TARBALL}" "${PARANO1D_BASE_URL}/${PARANO1D_TARBALL}"; \
  curl -fsSL -o SHA256SUMS "${PARANO1D_BASE_URL}/SHA256SUMS"; \
  checksum_line="$(grep -E "[[:space:]]\\*?${PARANO1D_TARBALL}$" SHA256SUMS || true)"; \
  if [ -z "${checksum_line}" ]; then \
    echo "ERROR: ${PARANO1D_TARBALL} not found in SHA256SUMS" >&2; \
    exit 1; \
  fi; \
  echo "${checksum_line}" | sha256sum -c -; \
  if [ -n "${PARANO1D_SHA256}" ]; then \
    echo "${PARANO1D_SHA256}  ${PARANO1D_TARBALL}" | sha256sum -c -; \
  fi; \
  mkdir -p /tmp/extract /out; \
  tar -xzf "${PARANO1D_TARBALL}" -C /tmp/extract; \
  tar -tzf "${PARANO1D_TARBALL}" | head -n 50; \
  parano1d_bin="$(find /tmp/extract -type f -name parano1d | head -n 1)"; \
  cli_bin="$(find /tmp/extract -type f -name parano1d-cli | head -n 1)"; \
  if [ -z "${parano1d_bin}" ] || [ -z "${cli_bin}" ]; then \
    echo "ERROR: expected parano1d and parano1d-cli inside ${PARANO1D_TARBALL}" >&2; \
    find /tmp/extract -maxdepth 4 >&2; \
    exit 1; \
  fi; \
  install -m 0755 "${parano1d_bin}" /out/parano1d; \
  install -m 0755 "${cli_bin}" /out/parano1d-cli; \
  rm -rf /tmp/fetch /tmp/extract

FROM debian:bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates socat \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --system --gid 10001 parano1d \
  && useradd --system --uid 10001 --gid parano1d --create-home --home-dir /home/parano1d --shell /usr/sbin/nologin parano1d \
  && mkdir -p /data \
  && chown parano1d:parano1d /data \
  && chmod 0700 /data

COPY --from=fetcher /out/parano1d /usr/local/bin/parano1d
COPY --from=fetcher /out/parano1d-cli /usr/local/bin/parano1d-cli
COPY --chmod=0755 entrypoint.sh /usr/local/bin/entrypoint.sh

USER parano1d

ENV HOME=/home/parano1d \
    PARANO1D_DATA_DIR=/data \
    PARANO1D_P2P_LISTEN=0.0.0.0:9600 \
    PARANO1D_RPC_LOOPBACK=127.0.0.1:9601 \
    PARANO1D_RPC_LISTEN=0.0.0.0:9602

VOLUME ["/data"]

# Internal Docker bridge port forwarded by socat -> 127.0.0.1:9601 (never publish to host)
EXPOSE 9602

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
