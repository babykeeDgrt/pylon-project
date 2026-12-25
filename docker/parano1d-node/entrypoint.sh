#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${PARANO1D_DATA_DIR:-/data}"
P2P_LISTEN="${PARANO1D_P2P_LISTEN:-0.0.0.0:9600}"
RPC_LOOPBACK="${PARANO1D_RPC_LOOPBACK:-127.0.0.1:9601}"
RPC_LISTEN="${PARANO1D_RPC_LISTEN:-0.0.0.0:9602}"

# Validate RPC loopback address stays strictly on loopback so parano1d keeps local owner access
# and never accepts unauthenticated non-loopback binds.
case "${RPC_LOOPBACK}" in
  127.0.0.1:*|localhost:*|\[::1\]:*)
    ;;
  *)
    echo "ERROR: PARANO1D_RPC_LOOPBACK must bind strictly to loopback (got '${RPC_LOOPBACK}')" >&2
    exit 1
    ;;
esac

# Split RPC_LISTEN into host and port for socat.
if [[ "${RPC_LISTEN}" == \[*\]*:* ]]; then
  LISTEN_HOST="${RPC_LISTEN%%]:*}"
  LISTEN_HOST="${LISTEN_HOST#[}"
  LISTEN_PORT="${RPC_LISTEN##*]:}"
else
  LISTEN_HOST="${RPC_LISTEN%:*}"
  LISTEN_PORT="${RPC_LISTEN##*:}"
fi

if [[ -z "${LISTEN_HOST}" || -z "${LISTEN_PORT}" || ! "${LISTEN_PORT}" =~ ^[0-9]+$ ]]; then
  echo "ERROR: Invalid PARANO1D_RPC_LISTEN '${RPC_LISTEN}' (expected host:port)" >&2
  exit 1
fi

# parano1d v2.1.0 ships mainnet as default and does not expose a --network CLI flag.
if [[ -n "${PARANO1D_NETWORK:-}" ]]; then
  case "${PARANO1D_NETWORK}" in
    mainnet)
      echo "[entrypoint] PARANO1D_NETWORK=mainnet (default)" >&2
      ;;
    *)
      echo "ERROR: Unsupported PARANO1D_NETWORK='${PARANO1D_NETWORK}'. parano1d v2.1.0 only supports mainnet (no --network flag)." >&2
      exit 1
      ;;
  esac
fi

# Ensure data directory exists and is writable by the non-root parano1d user.
mkdir -p "${DATA_DIR}"
if [[ ! -w "${DATA_DIR}" ]]; then
  echo "ERROR: Data directory '${DATA_DIR}' is not writable by $(id -un)" >&2
  exit 1
fi

# Hardware gate: must report NODE READY before starting the node.
echo "[entrypoint] Running hardware check..." >&2
HW_OUTPUT=""
if ! HW_OUTPUT="$(parano1d --check-hardware 2>&1)"; then
  echo "ERROR: parano1d hardware check failed:" >&2
  echo "${HW_OUTPUT}" >&2
  exit 1
fi
echo "${HW_OUTPUT}"
if ! printf '%s\n' "${HW_OUTPUT}" | grep -q 'NODE READY'; then
  echo "ERROR: parano1d --check-hardware did not report 'NODE READY'" >&2
  exit 1
fi

# Build parano1d CLI arguments.
ARGS=(
  --data-dir "${DATA_DIR}"
  --p2p-listen "${P2P_LISTEN}"
  --rpc-listen "${RPC_LOOPBACK}"
)

if [[ -n "${PARANO1D_CONFIG:-}" ]]; then
  if [[ ! -r "${PARANO1D_CONFIG}" ]]; then
    echo "ERROR: PARANO1D_CONFIG='${PARANO1D_CONFIG}' is not readable" >&2
    exit 1
  fi
  ARGS+=(--config "${PARANO1D_CONFIG}")
fi

if [[ -n "${PARANO1D_SEEDS:-}" ]]; then
  IFS=',' read -r -a SEEDS <<< "${PARANO1D_SEEDS}"
  for raw_seed in "${SEEDS[@]}"; do
    seed="${raw_seed#"${raw_seed%%[![:space:]]*}"}"
    seed="${seed%"${seed##*[![:space:]]}"}"
    if [[ -n "${seed}" ]]; then
      ARGS+=(--seed "${seed}")
    fi
  done
fi

if [[ -n "${PARANO1D_LOG:-}" ]]; then
  ARGS+=(--log "${PARANO1D_LOG}")
fi

NODE_PID=""
SOCAT_PID=""
SHUTTING_DOWN=0

shutdown() {
  local sig="${1:-TERM}"
  if [[ "${SHUTTING_DOWN}" -eq 1 ]]; then
    return
  fi
  SHUTTING_DOWN=1
  echo "[entrypoint] Caught ${sig}; stopping socat and parano1d..." >&2

  if [[ -n "${SOCAT_PID}" ]] && kill -0 "${SOCAT_PID}" 2>/dev/null; then
    kill -TERM "${SOCAT_PID}" 2>/dev/null || true
  fi
  if [[ -n "${NODE_PID}" ]] && kill -0 "${NODE_PID}" 2>/dev/null; then
    kill -TERM "${NODE_PID}" 2>/dev/null || true
  fi

  if [[ -n "${SOCAT_PID}" ]]; then
    wait "${SOCAT_PID}" 2>/dev/null || true
  fi
  if [[ -n "${NODE_PID}" ]]; then
    wait "${NODE_PID}" 2>/dev/null || true
  fi
}

trap 'shutdown SIGTERM' SIGTERM
trap 'shutdown SIGINT' SIGINT

echo "[entrypoint] Starting parano1d on RPC ${RPC_LOOPBACK} (P2P ${P2P_LISTEN}, data ${DATA_DIR})..." >&2
parano1d "${ARGS[@]}" &
NODE_PID=$!

echo "[entrypoint] Starting socat forwarder ${LISTEN_HOST}:${LISTEN_PORT} -> ${RPC_LOOPBACK}..." >&2
socat "TCP-LISTEN:${LISTEN_PORT},bind=${LISTEN_HOST},fork,reuseaddr" "TCP:${RPC_LOOPBACK}" &
SOCAT_PID=$!

# Monitor both child processes; exit as soon as either terminates.
EXIT_CODE=0
set +e
wait -n "${NODE_PID}" "${SOCAT_PID}"
EXIT_CODE=$?
set -e

if [[ "${SHUTTING_DOWN}" -eq 0 ]]; then
  echo "[entrypoint] Child process exited unexpectedly with code ${EXIT_CODE}; shutting down peer..." >&2
  shutdown EXIT
fi

exit "${EXIT_CODE}"
