#!/usr/bin/env bash
# Instala bgutil PO Token provider 2.0.2 en Debian sin Docker.
# Idempotente: re-ejecutarlo actualiza al tag fijado, reinstala el
# plugin Python de la misma versión y reinicia provider + spo.
# El provider escucha SOLO en 127.0.0.1:4416 (sin auth: nunca LAN).
set -Eeuo pipefail

VERSION="2.0.2"
REPO_URL="https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git"
INSTALL_DIR="${SPO_POT_INSTALL_DIR:-/opt/bgutil-ytdlp-pot-provider}"
PORT="${SPO_POT_PORT:-4416}"
PROVIDER_USER="${SPO_POT_USER:-bgutil-pot}"
SPO_SERVICE="${SPO_SERVICE:-spo}"
SPO_DIR="${SPO_DIR:-}"
PYTHON_BIN="${SPO_PYTHON:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --spo-dir) SPO_DIR="$2"; shift 2 ;;
    --python) PYTHON_BIN="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    *) echo "Uso: sudo $0 [--spo-dir ~/spo] [--python /ruta/python] [--port 4416]" >&2; exit 2 ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "Ejecútalo con sudo: sudo $0" >&2
  exit 1
fi
case "$PORT" in (*[!0-9]*|'') echo "Puerto inválido: $PORT" >&2; exit 2;; esac

export DEBIAN_FRONTEND=noninteractive
APT_PACKAGES=(ca-certificates curl git ffmpeg python3 python3-pip python3-venv
  build-essential pkg-config libcairo2-dev libpango1.0-dev
  libjpeg-dev libgif-dev librsvg2-dev)
MISSING_PACKAGES=()
for package in "${APT_PACKAGES[@]}"; do
  dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed' || MISSING_PACKAGES+=("$package")
done
if [ "${#MISSING_PACKAGES[@]}" -gt 0 ]; then
  apt-get update
  apt-get install -y --no-install-recommends "${MISSING_PACKAGES[@]}"
else
  echo "Dependencias apt ya instaladas; se omite apt-get."
fi

command -v node >/dev/null || { echo "Falta Node.js >=22 (spo ya lo requiere)." >&2; exit 1; }
command -v npm >/dev/null || { echo "Falta npm junto a Node.js." >&2; exit 1; }
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Node $(node --version) es viejo; bgutil $VERSION requiere Node >=22." >&2
  exit 1
fi
NODE_BIN="$(command -v node)"

# Usuario dedicado sin shell: el provider no necesita tocar spo ni home.
if ! id "$PROVIDER_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$INSTALL_DIR" --shell /usr/sbin/nologin "$PROVIDER_USER"
fi
install -d -o "$PROVIDER_USER" -g "$PROVIDER_USER" "$INSTALL_DIR"
# El clon puede venir de una corrida anterior con otro dueño. Normalizar
# antes de cualquier git y usar safe.directory SOLO en cada comando:
# nunca se escribe una excepción global para root ni para el usuario.
if [ -e "$INSTALL_DIR/.git" ]; then
  chown -R "$PROVIDER_USER:$PROVIDER_USER" "$INSTALL_DIR"
fi
provider_git() {
  sudo -u "$PROVIDER_USER" git -c "safe.directory=$INSTALL_DIR" -C "$INSTALL_DIR" "$@"
}

PROVIDER_READY=0
if [ -d "$INSTALL_DIR/.git" ]; then
  REMOTE="$(provider_git remote get-url origin)"
  if [ "$REMOTE" != "$REPO_URL" ]; then
    echo "$INSTALL_DIR ya existe pero origin es $REMOTE; no lo toco." >&2
    exit 1
  fi
  CURRENT_VERSION="$(node -p 'try{require(process.argv[1]).version||""}catch{""}' "$INSTALL_DIR/server/package.json" 2>/dev/null || true)"
  CURRENT_HEAD="$(provider_git rev-parse HEAD 2>/dev/null || true)"
  TAG_HEAD="$(provider_git rev-parse "$VERSION^{commit}" 2>/dev/null || true)"
  if [ "$CURRENT_VERSION" = "$VERSION" ] && [ -n "$CURRENT_HEAD" ] && [ "$CURRENT_HEAD" = "$TAG_HEAD" ] \
    && [ -f "$INSTALL_DIR/server/build/main.js" ] && [ -d "$INSTALL_DIR/server/node_modules" ]; then
    PROVIDER_READY=1
    echo "Provider $VERSION ya instalado y compilado; se omite clone/fetch/npm ci."
  else
    provider_git fetch --depth 1 origin "refs/tags/$VERSION:refs/tags/$VERSION"
    provider_git checkout --detach "$VERSION"
    provider_git reset --hard "$VERSION"
  fi
else
  if [ -n "$(find "$INSTALL_DIR" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
    echo "$INSTALL_DIR no está vacío y no es un clon git; no lo toco." >&2
    exit 1
  fi
  sudo -u "$PROVIDER_USER" git -c "safe.directory=$INSTALL_DIR" clone --single-branch --branch "$VERSION" --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi
chown -R "$PROVIDER_USER:$PROVIDER_USER" "$INSTALL_DIR"
grep -q "\"version\": \"$VERSION\"" "$INSTALL_DIR/server/package.json" || {
  echo "La versión clonada no coincide con $VERSION." >&2; exit 1;
}

if [ "$PROVIDER_READY" != "1" ]; then
  # npm ci respeta package-lock del tag. Canvas puede usar prebuild o
  # compilar con las libs apt de arriba; en HDD viejo puede tardar.
  sudo -u "$PROVIDER_USER" env HOME="$INSTALL_DIR" npm --prefix "$INSTALL_DIR/server" ci
  sudo -u "$PROVIDER_USER" env HOME="$INSTALL_DIR" sh -c "cd '$INSTALL_DIR/server' && npx tsc"
fi
test -f "$INSTALL_DIR/server/build/main.js"

cat > /etc/systemd/system/bgutil-pot-provider.service <<EOF
[Unit]
Description=bgutil PO Token provider for yt-dlp (loopback only)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$PROVIDER_USER
Group=$PROVIDER_USER
WorkingDirectory=$INSTALL_DIR/server
ExecStart=$NODE_BIN build/main.js --host 127.0.0.1 --port $PORT
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=$INSTALL_DIR
MemoryMax=512M

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now bgutil-pot-provider.service
systemctl restart bgutil-pot-provider.service
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/ping" >/dev/null; then break; fi
  sleep 1
done
curl -fsS --max-time 5 "http://127.0.0.1:$PORT/ping"
echo
if command -v ss >/dev/null; then
  ss -ltnp | grep -E "127\\.0\\.0\\.1:$PORT\\b" >/dev/null || {
    echo "El provider no quedó escuchando solo en 127.0.0.1:$PORT." >&2; exit 1;
  }
fi

# Localizar spo/Python real del servicio para instalar el plugin en
# el MISMO entorno que ejecuta yt-dlp. Un plugin en otro Python no sirve.
if [ -z "$SPO_DIR" ] && systemctl cat "$SPO_SERVICE" >/dev/null 2>&1; then
  SPO_DIR="$(systemctl show -p WorkingDirectory --value "$SPO_SERVICE" || true)"
fi
SPO_USER=""
if systemctl cat "$SPO_SERVICE" >/dev/null 2>&1; then
  SPO_USER="$(systemctl show -p User --value "$SPO_SERVICE" || true)"
fi
[ -n "$SPO_USER" ] || SPO_USER="${SUDO_USER:-root}"

if [ -z "$PYTHON_BIN" ] && [ -n "$SPO_DIR" ] && [ -x "$SPO_DIR/.venv/bin/python" ]; then
  PYTHON_BIN="$SPO_DIR/.venv/bin/python"
fi
if [ -z "$PYTHON_BIN" ] && [ -n "$SPO_DIR" ] && [ -f "$SPO_DIR/config.json" ]; then
  CONFIG_PYTHON="$(node -e 'try{const c=require(process.argv[1]);process.stdout.write(c.spotify?.python_executable||"")}catch{}' "$SPO_DIR/config.json")"
  if [ -n "$CONFIG_PYTHON" ]; then
    case "$CONFIG_PYTHON" in
      /*) PYTHON_BIN="$CONFIG_PYTHON" ;;
      *) PYTHON_BIN="$(command -v "$CONFIG_PYTHON" || true)" ;;
    esac
  fi
fi
[ -n "$PYTHON_BIN" ] || PYTHON_BIN="$(command -v python3)"
[ -x "$PYTHON_BIN" ] || { echo "Python no ejecutable: $PYTHON_BIN" >&2; exit 1; }

"$PYTHON_BIN" -m yt_dlp --version >/dev/null || {
  echo "$PYTHON_BIN no tiene yt_dlp; pasa --python con el Python real de spo." >&2; exit 1;
}
YTDLP_VERSION="$("$PYTHON_BIN" -m yt_dlp --version | head -n1)"
# Versiones yt-dlp son fechas YYYY.MM.DD: comparación lexicográfica.
if [ "$YTDLP_VERSION" \< "2025.05.22" ]; then
  echo "yt-dlp $YTDLP_VERSION es viejo; se requiere >=2025.05.22. Actualízalo en $PYTHON_BIN y reintenta." >&2
  exit 1
fi

PLUGIN_VERSION="$(sudo -u "$SPO_USER" "$PYTHON_BIN" -c 'import importlib.metadata as m; print(m.version("bgutil-ytdlp-pot-provider"))' 2>/dev/null || true)"
if [ "$PLUGIN_VERSION" = "$VERSION" ]; then
  echo "Plugin Python $VERSION ya instalado; se omite pip."
else
  PIP_ARGS=(install --upgrade "bgutil-ytdlp-pot-provider==$VERSION")
  if ! sudo -u "$SPO_USER" "$PYTHON_BIN" -m pip "${PIP_ARGS[@]}"; then
    if [ "${SPO_POT_BREAK_SYSTEM_PACKAGES:-0}" = "1" ]; then
      sudo -u "$SPO_USER" "$PYTHON_BIN" -m pip "${PIP_ARGS[@]}" --break-system-packages
    else
      echo "pip rechazó instalar (¿Python del sistema protegido?). Usa el venv de spo con --python $SPO_DIR/.venv/bin/python, o reintenta con SPO_POT_BREAK_SYSTEM_PACKAGES=1 si ese es deliberadamente el Python de spo." >&2
      exit 1
    fi
  fi
  PLUGIN_VERSION="$(sudo -u "$SPO_USER" "$PYTHON_BIN" -c 'import importlib.metadata as m; print(m.version("bgutil-ytdlp-pot-provider"))')"
fi
[ "$PLUGIN_VERSION" = "$VERSION" ] || { echo "Plugin $PLUGIN_VERSION != provider $VERSION" >&2; exit 1; }

# Config spo: auto + URL loopback, preservando el resto y con respaldo.
# Si no existe config.json se crea mínima: el resto sale de defaults.
if [ -n "$SPO_DIR" ]; then
  if [ -f "$SPO_DIR/config.json" ]; then
    cp -a "$SPO_DIR/config.json" "$SPO_DIR/config.json.bak-po-token-$(date +%Y%m%d%H%M%S)"
  else
    echo '{}' > "$SPO_DIR/config.json"
  fi
  SPO_CONFIG="$SPO_DIR/config.json" SPO_POT_PORT="$PORT" node <<'NODE'
const fs = require("node:fs");
const file = process.env.SPO_CONFIG;
const config = JSON.parse(fs.readFileSync(file, "utf8"));
config.youtube = config.youtube && typeof config.youtube === "object" ? config.youtube : {};
config.youtube.po_token = {
  ...(config.youtube.po_token || {}),
  provider: "auto",
  url: `http://127.0.0.1:${process.env.SPO_POT_PORT}`,
};
const tmp = `${file}.tmp-po-token`;
fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
fs.renameSync(tmp, file);
NODE
  chown "$SPO_USER" "$SPO_DIR/config.json" || true
fi

if systemctl cat "$SPO_SERVICE" >/dev/null 2>&1; then
  OLD_PID="$(systemctl show -p MainPID --value "$SPO_SERVICE" || echo 0)"
  systemctl restart "$SPO_SERVICE"
  NEW_PID=0
  for _ in $(seq 1 60); do
    NEW_PID="$(systemctl show -p MainPID --value "$SPO_SERVICE" || echo 0)"
    if systemctl is-active --quiet "$SPO_SERVICE" && [ "$NEW_PID" != "0" ] && { [ "$OLD_PID" = "0" ] || [ "$NEW_PID" != "$OLD_PID" ]; }; then
      break
    fi
    sleep 1
  done
  systemctl is-active "$SPO_SERVICE"
  if [ "$NEW_PID" = "0" ] || { [ "$OLD_PID" != "0" ] && [ "$NEW_PID" = "$OLD_PID" ]; }; then
    echo "spo no reinició de verdad: MainPID viejo=$OLD_PID nuevo=$NEW_PID" >&2
    exit 1
  fi
  echo "spo reiniciado: MainPID $OLD_PID -> $NEW_PID"
  SPO_PORT="$(tr '\0' '\n' < "/proc/$NEW_PID/environ" | sed -n 's/^PORT=//p' | head -n1)"
  [ -n "$SPO_PORT" ] || SPO_PORT=3000
  CAPS_FILE="$(mktemp)"
  trap 'rm -f "$CAPS_FILE"' EXIT
  CAPS_OK=0
  for _ in $(seq 1 60); do
    if ss -ltn | grep -E "[:.]$SPO_PORT[[:space:]]" >/dev/null; then
      # Código desde environ del proceso, por stdin de curl: no se imprime.
      SPO_CODE="$(tr '\0' '\n' < "/proc/$NEW_PID/environ" | sed -n 's/^SPO_ACCESS_CODE=//p' | head -n1)"
      if [ -n "$SPO_CODE" ]; then
        printf 'header = "x-spo-access-code: %s"\n' "$SPO_CODE" | curl -fsS --max-time 5 -K - "http://127.0.0.1:$SPO_PORT/api/capabilities" -o "$CAPS_FILE" && CAPS_OK=1 && break
      else
        curl -fsS --max-time 5 "http://127.0.0.1:$SPO_PORT/api/capabilities" -o "$CAPS_FILE" && CAPS_OK=1 && break
      fi
    fi
    sleep 1
  done
  unset SPO_CODE
  if [ "$CAPS_OK" != "1" ]; then
    echo "spo activo (PID $NEW_PID) pero /api/capabilities no respondió en 127.0.0.1:$SPO_PORT" >&2
    exit 1
  fi
  node -e 'const c=require(process.argv[1]); const p=c.youtube?.poToken; if(!p?.available){console.error(`capabilities: PO token no activo (${p?.reasonCode||"sin datos"})`);process.exit(1)} console.log(`capabilities OK: PO token activo provider ${p.providerVersion} / plugin ${p.pluginVersion}, botCheck retryAfterSec=${c.youtube?.botCheck?.retryAfterSec ?? "?"}`)' "$CAPS_FILE"
else
  echo "No existe servicio systemd $SPO_SERVICE; provider instalado pero spo no reiniciado." >&2
  exit 1
fi

echo "OK: bgutil provider/plugin $VERSION, yt-dlp $YTDLP_VERSION, Python $PYTHON_BIN, http://127.0.0.1:$PORT/ping"
echo "Prueba una sola reparación en S!Play. Si YouTube sigue con bot-check pese a token generado, es bloqueo de IP/sesión y no se resuelve insistiendo."
