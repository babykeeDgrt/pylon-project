#!/usr/bin/env bash
set -euo pipefail

# Idempotent Ubuntu VM setup script for Pylon on Google Cloud Compute Engine.
#
# Example GCP provisioning (run from your workstation with gcloud):
#   export GCP_PROJECT="your-gcp-project-id"
#   export GCP_ZONE="us-central1-a"
#   gcloud compute instances create noid-cloud-vm \
#     --project="${GCP_PROJECT}" \
#     --zone="${GCP_ZONE}" \
#     --machine-type="n2-standard-4" \
#     --image-family="ubuntu-2404-lts-amd64" \
#     --image-project="ubuntu-os-cloud" \
#     --boot-disk-size="100GB" \
#     --tags="noid-cloud-http"
#   gcloud compute firewall-rules create noid-cloud-allow-web \
#     --project="${GCP_PROJECT}" \
#     --allow="tcp:80,tcp:443,udp:443" \
#     --target-tags="noid-cloud-http" \
#     --description="Allow HTTP/HTTPS/HTTP3 to Caddy only (never 8080, 9601, or 9602)"
#
# Note: Choose an x86-64 machine family with SSE4.1 + PCLMULQDQ (e.g. N2/C3/E2).
# Tenant RPC ports (9601/9602) and control-plane port (8080) must stay private.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_EXAMPLE="${SCRIPT_DIR}/.env.example"
ENV_FILE="${SCRIPT_DIR}/.env"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.prod.yml"
PARANO1D_VERSION="${PARANO1D_VERSION:-v2.1.0}"

if [[ "${EUID}" -eq 0 ]]; then
  SUDO=""
else
  SUDO="sudo"
fi

log() {
  printf '[setup] %s\n' "$*"
}

err() {
  printf '[setup] ERROR: %s\n' "$*" >&2
}

read_env_value() {
  local key="$1"
  local file="$2"
  local line value
  line="$(grep -E "^[[:space:]]*${key}=" "${file}" | tail -n 1 || true)"
  if [[ -z "${line}" ]]; then
    printf ''
    return 0
  fi
  value="${line#*=}"
  # Strip optional trailing CR and surrounding matching quotes.
  value="${value%$'\r'}"
  if [[ "${value}" =~ ^\"(.*)\"$ ]]; then
    value="${BASH_REMATCH[1]}"
  elif [[ "${value}" =~ ^\'(.*)\'$ ]]; then
    value="${BASH_REMATCH[1]}"
  fi
  printf '%s' "${value}"
}

is_placeholder_domain() {
  local val="${1,,}"
  [[ -z "${val}" || "${val}" == "nodes.example.com" || "${val}" == "example.com" || "${val}" == *.example.com || "${val}" == *"your-domain"* ]]
}

is_placeholder_email() {
  local val="${1,,}"
  [[ -z "${val}" || "${val}" == "ops@example.com" || "${val}" == *@example.com || "${val}" == *"your-email"* ]]
}

is_placeholder_supabase_url() {
  local val="${1,,}"
  [[ -z "${val}" || "${val}" == *"your-project-ref"* || "${val}" == *"example.supabase.co"* || "${val}" == *"example.com"* ]]
}

secret_status() {
  if [[ -n "$1" ]]; then
    printf 'set'
  else
    printf 'missing'
  fi
}

install_docker() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    log "Docker Engine and Docker Compose plugin already installed."
    return 0
  fi

  log "Installing Docker Engine and Docker Compose plugin..."
  ${SUDO} apt-get update
  ${SUDO} apt-get install -y --no-install-recommends ca-certificates curl gnupg

  ${SUDO} install -m 0755 -d /etc/apt/keyrings
  if [[ ! -f /etc/apt/keyrings/docker.asc ]]; then
    ${SUDO} curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    ${SUDO} chmod a+r /etc/apt/keyrings/docker.asc
  fi

  # shellcheck disable=SC1091
  . /etc/os-release
  local repo_line
  repo_line="deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable"
  printf '%s\n' "${repo_line}" | ${SUDO} tee /etc/apt/sources.list.d/docker.list >/dev/null

  ${SUDO} apt-get update
  ${SUDO} apt-get install -y --no-install-recommends \
    docker-ce \
    docker-ce-cli \
    containerd.io \
    docker-buildx-plugin \
    docker-compose-plugin

  if command -v systemctl >/dev/null 2>&1; then
    ${SUDO} systemctl enable --now docker
  fi
}

docker_cmd() {
  if [[ -n "${SUDO}" ]] && ! docker info >/dev/null 2>&1; then
    ${SUDO} docker "$@"
  else
    docker "$@"
  fi
}

configure_ufw() {
  if ! command -v ufw >/dev/null 2>&1; then
    log "Installing ufw..."
    ${SUDO} apt-get update
    ${SUDO} apt-get install -y --no-install-recommends ufw
  fi

  log "Configuring UFW firewall (allowing 22/tcp, 80/tcp, 443/tcp, 443/udp only)..."
  ${SUDO} ufw default deny incoming
  ${SUDO} ufw default allow outgoing
  ${SUDO} ufw allow 22/tcp comment 'SSH'
  ${SUDO} ufw allow 80/tcp comment 'Caddy HTTP'
  ${SUDO} ufw allow 443/tcp comment 'Caddy HTTPS'
  ${SUDO} ufw allow 443/udp comment 'Caddy HTTP3/QUIC'
  ${SUDO} ufw --force enable
}

main() {
  if [[ ! -f "${COMPOSE_FILE}" ]]; then
    err "Missing compose file: ${COMPOSE_FILE}"
    exit 1
  fi

  install_docker

  # Ensure deploy/.env exists before reading image tag or starting Compose.
  local env_created=0
  if [[ ! -f "${ENV_FILE}" ]]; then
    if [[ ! -f "${ENV_EXAMPLE}" ]]; then
      err "Missing env template: ${ENV_EXAMPLE}"
      exit 1
    fi
    cp "${ENV_EXAMPLE}" "${ENV_FILE}"
    chmod 0600 "${ENV_FILE}"
    env_created=1
    log "Created ${ENV_FILE} from ${ENV_EXAMPLE}."
  fi

  local parano1d_image
  parano1d_image="$(read_env_value PARANO1D_IMAGE "${ENV_FILE}")"
  parano1d_image="${parano1d_image:-noid-cloud/parano1d-node:${PARANO1D_VERSION}}"

  log "Building ${parano1d_image} (PARANO1D_VERSION=${PARANO1D_VERSION})..."
  docker_cmd build \
    --build-arg "PARANO1D_VERSION=${PARANO1D_VERSION}" \
    -t "${parano1d_image}" \
    "${REPO_ROOT}/docker/parano1d-node"

  log "Running CPU hardware gate (parano1d --check-hardware)..."
  local hw_output=""
  if ! hw_output="$(docker_cmd run --rm --entrypoint parano1d "${parano1d_image}" --check-hardware 2>&1)"; then
    err "parano1d hardware check failed on this VM."
    printf '%s\n' "${hw_output}" >&2
    err "Use an x86-64 instance supporting SSE4.1 + PCLMULQDQ (e.g., GCP N2/C3) or ARM64 with NEON + PMULL."
    exit 1
  fi
  printf '%s\n' "${hw_output}"
  if ! printf '%s\n' "${hw_output}" | grep -q 'NODE READY'; then
    err "parano1d --check-hardware did not print 'NODE READY'. Aborting setup."
    exit 1
  fi
  log "Hardware check passed (NODE READY)."

  configure_ufw

  local domain tls_email auth_mode supabase_url supabase_anon_key supabase_service_role_key encryption_master_key allowed_origins admin_api_key
  domain="$(read_env_value DOMAIN "${ENV_FILE}")"
  tls_email="$(read_env_value TLS_EMAIL "${ENV_FILE}")"
  auth_mode="$(read_env_value AUTH_MODE "${ENV_FILE}")"
  auth_mode="${auth_mode:-supabase}"
  supabase_url="$(read_env_value SUPABASE_URL "${ENV_FILE}")"
  supabase_anon_key="$(read_env_value SUPABASE_ANON_KEY "${ENV_FILE}")"
  supabase_service_role_key="$(read_env_value SUPABASE_SERVICE_ROLE_KEY "${ENV_FILE}")"
  encryption_master_key="$(read_env_value ENCRYPTION_MASTER_KEY "${ENV_FILE}")"
  allowed_origins="$(read_env_value ALLOWED_ORIGINS "${ENV_FILE}")"
  admin_api_key="$(read_env_value ADMIN_API_KEY "${ENV_FILE}")"

  local missing_required=0
  if [[ "${env_created}" -eq 1 ]] || is_placeholder_domain "${domain}" || is_placeholder_email "${tls_email}"; then
    missing_required=1
  fi
  if [[ -z "${encryption_master_key}" ]]; then
    missing_required=1
  fi
  if [[ "${auth_mode}" == "supabase" ]]; then
    if is_placeholder_supabase_url "${supabase_url}" || [[ -z "${supabase_anon_key}" ]] || [[ -z "${supabase_service_role_key}" ]]; then
      missing_required=1
    fi
  fi

  if [[ "${missing_required}" -eq 1 ]]; then
    err "Please edit ${ENV_FILE} and set valid values for:"
    err "  - DOMAIN (currently: '${domain}')"
    err "  - TLS_EMAIL (currently: '${tls_email}')"
    err "  - AUTH_MODE (currently: '${auth_mode}'; use 'supabase' for production)"
    if [[ "${auth_mode}" == "supabase" ]]; then
      err "  - SUPABASE_URL (currently: '${supabase_url}')"
      err "  - SUPABASE_ANON_KEY ($(secret_status "${supabase_anon_key}"))"
      err "  - SUPABASE_SERVICE_ROLE_KEY ($(secret_status "${supabase_service_role_key}"))"
    fi
    err "  - ENCRYPTION_MASTER_KEY ($(secret_status "${encryption_master_key}"); generate with: openssl rand -base64 32)"
    err "  - ALLOWED_ORIGINS (recommended: your hosted Clause IDE origin)"
    err "  - ADMIN_API_KEY (recommended for /api/admin/*: openssl rand -base64 32)"
    if [[ "${auth_mode}" == "supabase" ]]; then
      err "Before first boot, apply supabase/migrations/{001_init.sql,002_shared_api_keys.sql,003_rpc_allowed_origins.sql} to your Supabase Postgres project."
    fi
    err "Then re-run: ${SCRIPT_DIR}/gcp-vm-setup.sh"
    exit 1
  fi

  if [[ "${auth_mode}" == "local-test" ]]; then
    log "WARNING: AUTH_MODE=local-test is intended for CI/E2E only. Use AUTH_MODE=supabase in production."
  elif [[ "${auth_mode}" == "supabase" ]]; then
    log "Reminder: confirm supabase/migrations/{001_init.sql,002_shared_api_keys.sql,003_rpc_allowed_origins.sql} have been applied to ${supabase_url} before first boot."
  fi
  if [[ -z "${allowed_origins}" || "${allowed_origins}" == *"clause.example.com"* ]]; then
    log "WARNING: ALLOWED_ORIGINS is empty or still uses a placeholder ('${allowed_origins}'). Update ${ENV_FILE} before connecting Clause."
  fi
  if [[ -z "${admin_api_key}" ]]; then
    log "WARNING: ADMIN_API_KEY is unset. /api/admin/nodes/:id/{extend,suspend} will return HTTP 503 until configured."
  fi

  log "Starting Pylon stack via Docker Compose..."
  docker_cmd compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" up -d --build

  log "Stack status:"
  docker_cmd compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" ps
  log "Done. Verify health at: https://${domain}/health"
}

main "$@"
