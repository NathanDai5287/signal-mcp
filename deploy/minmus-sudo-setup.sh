#!/usr/bin/env bash
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
  echo "Run this script with sudo: sudo bash deploy/minmus-sudo-setup.sh <hostname> [static|oidc] [keep|rotate]" >&2
  exit 1
fi

HOSTNAME=${1:-}
AUTH_MODE=${2:-static}
TOKEN_ACTION=${3:-keep}
APP_USER=natha
APP_HOME=/home/natha
APP_DIR=${SIGNAL_MCP_APP_DIR:-/home/natha/Programming/signal-mcp}
ENV_FILE=/etc/signal-mcp.env
CLIENT_TOKEN_FILE=${APP_HOME}/.config/signal-mcp/client-token
SERVICE_FILE=/etc/systemd/system/signal-mcp.service
CLOUDFLARED_CONFIG=/etc/cloudflared/config.yml
PORT=8788

if [[ ! "${HOSTNAME}" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$ ]]; then
  echo "First argument must be a DNS hostname without a scheme or path." >&2
  exit 1
fi
if [[ "${AUTH_MODE}" != static && "${AUTH_MODE}" != oidc ]]; then
  echo "Authentication mode must be static or oidc." >&2
  exit 1
fi
if [[ "${TOKEN_ACTION}" != keep && "${TOKEN_ACTION}" != rotate ]]; then
  echo "Token action must be keep or rotate." >&2
  exit 1
fi
if [[ ! -f "${APP_DIR}/dist/src/index.js" ]]; then
  echo "Build is missing at ${APP_DIR}/dist/src/index.js. Run npm ci && npm run build as ${APP_USER} first." >&2
  exit 1
fi
if [[ ! -r "${CLOUDFLARED_CONFIG}" ]]; then
  echo "Cannot read ${CLOUDFLARED_CONFIG}." >&2
  exit 1
fi
for SIGNAL_PATH in "${APP_HOME}/.config/Signal/config.json" "${APP_HOME}/.config/Signal/sql/db.sqlite"; do
  if [[ ! -f "${SIGNAL_PATH}" || $(stat -c '%U' "${SIGNAL_PATH}") != "${APP_USER}" ]]; then
    echo "Expected ${SIGNAL_PATH} to exist and be owned by ${APP_USER}." >&2
    exit 1
  fi
done

umask 077
ENV_TMP=$(mktemp)
ROUTE_TMP=$(mktemp)
TOKEN_TMP=$(mktemp)
trap 'rm -f "${ENV_TMP}" "${ROUTE_TMP}" "${TOKEN_TMP}"' EXIT

{
  echo 'SIGNAL_MCP_TRANSPORT="http"'
  echo 'SIGNAL_MCP_HOST="127.0.0.1"'
  echo "SIGNAL_MCP_PORT=\"${PORT}\""
  echo "SIGNAL_MCP_PUBLIC_URL=\"https://${HOSTNAME}/mcp\""
  echo "SIGNAL_MCP_AUTH_MODE=\"${AUTH_MODE}\""
  echo 'SIGNAL_MCP_REQUIRED_SCOPES="signal:read"'
  echo 'SIGNAL_MCP_MAX_BODY_BYTES="1048576"'
  echo 'SIGNAL_MCP_RATE_LIMIT_PER_MINUTE="120"'
} > "${ENV_TMP}"

STATIC_TOKEN=''
if [[ "${AUTH_MODE}" == static ]]; then
  EXISTING_TOKEN=''
  if [[ -f "${ENV_FILE}" ]]; then
    EXISTING_TOKEN=$(sed -n 's/^SIGNAL_MCP_BEARER_TOKEN="\([A-Za-z0-9._~-]*\)"$/\1/p' "${ENV_FILE}" | head -1)
  fi
  if [[ "${TOKEN_ACTION}" == rotate ]]; then
    STATIC_TOKEN=$(openssl rand -hex 32)
  else
    read -r -s -p 'Bearer token (leave blank to reuse the current token or generate one): ' STATIC_TOKEN
    echo
    if [[ -z "${STATIC_TOKEN}" ]]; then
      STATIC_TOKEN=${EXISTING_TOKEN:-$(openssl rand -hex 32)}
    fi
  fi
  if [[ ! "${STATIC_TOKEN}" =~ ^[A-Za-z0-9._~-]{32,}$ ]]; then
    echo "Bearer token must contain at least 32 URL-safe characters." >&2
    exit 1
  fi
  printf 'SIGNAL_MCP_BEARER_TOKEN="%s"\n' "${STATIC_TOKEN}" >> "${ENV_TMP}"
else
  read -r -p 'OAuth issuer URL (https://...): ' OAUTH_ISSUER
  read -r -p 'OAuth audience/resource identifier: ' OAUTH_AUDIENCE
  if [[ ! "${OAUTH_ISSUER}" =~ ^https://[^[:space:]\"]+$ || ! "${OAUTH_AUDIENCE}" =~ ^[^[:space:]\"]+$ ]]; then
    echo "OIDC mode requires an HTTPS issuer and a non-empty audience." >&2
    exit 1
  fi
  printf 'SIGNAL_MCP_OAUTH_ISSUER="%s"\n' "${OAUTH_ISSUER}" >> "${ENV_TMP}"
  printf 'SIGNAL_MCP_OAUTH_AUDIENCE="%s"\n' "${OAUTH_AUDIENCE}" >> "${ENV_TMP}"
fi

SETUP_TIMESTAMP=$(date +%Y%m%d%H%M%S)
[[ -f "${ENV_FILE}" ]] && cp -a "${ENV_FILE}" "${ENV_FILE}.backup.${SETUP_TIMESTAMP}"
[[ -f "${SERVICE_FILE}" ]] && cp -a "${SERVICE_FILE}" "${SERVICE_FILE}.backup.${SETUP_TIMESTAMP}"
install -o root -g root -m 600 "${ENV_TMP}" "${ENV_FILE}"
if [[ "${AUTH_MODE}" == static ]]; then
  printf '%s\n' "${STATIC_TOKEN}" > "${TOKEN_TMP}"
  install -d -o "${APP_USER}" -g "${APP_USER}" -m 700 "$(dirname "${CLIENT_TOKEN_FILE}")"
  install -o "${APP_USER}" -g "${APP_USER}" -m 600 "${TOKEN_TMP}" "${CLIENT_TOKEN_FILE}"
fi

cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=Read-only Signal MCP server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${APP_DIR}
Environment=HOME=${APP_HOME}
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/bin/node ${APP_DIR}/dist/src/index.js
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=read-only
ReadOnlyPaths=-${APP_HOME}/.config/Signal
ReadWritePaths=-${APP_HOME}/.config/Signal/sql
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
RestrictSUIDSGID=true
RestrictRealtime=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
SystemCallArchitectures=native
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF
chmod 644 "${SERVICE_FILE}"

systemctl daemon-reload
systemctl enable signal-mcp.service
systemctl restart signal-mcp.service
HEALTHY=0
for _ in {1..20}; do
  if curl --fail --silent --show-error --max-time 2 "http://127.0.0.1:${PORT}/healthz" >/dev/null; then
    HEALTHY=1
    break
  fi
  sleep 1
done
if [[ "${HEALTHY}" -ne 1 ]]; then
  systemctl status signal-mcp.service --no-pager >&2 || true
  exit 1
fi

TUNNEL_ID=$(sed -n -E 's/^[[:space:]]*tunnel:[[:space:]]*["'\'']?([^"'\''[:space:]]+)["'\'']?[[:space:]]*$/\1/p' "${CLOUDFLARED_CONFIG}" | head -1)
if [[ -n "${TUNNEL_ID}" ]] && ! getent ahosts "${HOSTNAME}" >/dev/null 2>&1; then
  if ! cloudflared tunnel route dns "${TUNNEL_ID}" "${HOSTNAME}"; then
    echo "Cloudflare DNS was not created automatically." >&2
    echo "Create a proxied CNAME for ${HOSTNAME} pointing to ${TUNNEL_ID}.cfargotunnel.com." >&2
  fi
fi

HOST_PATTERN=${HOSTNAME//./\\.}
if ! grep -Eq "^[[:space:]]*-[[:space:]]*hostname:[[:space:]]*['\"]?${HOST_PATTERN}['\"]?[[:space:]]*(#.*)?$" "${CLOUDFLARED_CONFIG}"; then
  awk -v hostname="${HOSTNAME}" -v port="${PORT}" '
    /^[[:space:]]*-[[:space:]]*service:[[:space:]]*http_status:404[[:space:]]*$/ && !inserted {
      match($0, /^[[:space:]]*/)
      indent = substr($0, 1, RLENGTH)
      print indent "- hostname: " hostname
      print indent "  service: http://127.0.0.1:" port
      inserted = 1
    }
    { print }
    END { if (!inserted) exit 42 }
  ' "${CLOUDFLARED_CONFIG}" > "${ROUTE_TMP}" || {
    echo "Could not find the final '- service: http_status:404' Cloudflare ingress rule; config was not changed." >&2
    exit 1
  }
  cloudflared tunnel --config "${ROUTE_TMP}" ingress validate
  BACKUP="${CLOUDFLARED_CONFIG}.backup.${SETUP_TIMESTAMP}"
  cp -a "${CLOUDFLARED_CONFIG}" "${BACKUP}"
  cat "${ROUTE_TMP}" > "${CLOUDFLARED_CONFIG}"
  if ! systemctl restart cloudflared.service; then
    cat "${BACKUP}" > "${CLOUDFLARED_CONFIG}"
    systemctl restart cloudflared.service || true
    echo "Cloudflare restart failed; restored ${BACKUP}." >&2
    exit 1
  fi
fi

echo "Signal MCP is running locally and Cloudflare ingress is configured for https://${HOSTNAME}/mcp"
if [[ "${AUTH_MODE}" == static ]]; then
  echo "Bearer token stored with mode 600 at ${CLIENT_TOKEN_FILE}; it is not printed by this script."
else
  echo "OIDC resource-server mode is enabled. Confirm the issuer permits the ChatGPT and Claude callback/client configuration."
fi
