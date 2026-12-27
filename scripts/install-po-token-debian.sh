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

# BEGIN check_capabilities_po
# Capabilities llega a un mktemp SIN extensión .json: require() lo
# ejecutaría como JavaScript (SyntaxError sobre el JSON real). Leer el
# archivo (o stdin con "-") y JSON.parse, nunca eval/require.
check_capabilities_po() {
  node -e '
const fs = require("node:fs");
const readInput = () => {
  const target = process.argv[1];
  return fs.readFileSync(!target || target === "-" ? 0 : target, "utf8");
};
try {
  const caps = JSON.parse(readInput().replace(/^\uFEFF/, "").trim());
  const po = caps?.youtube?.poToken;
  if (!po?.available || po.providerHealthy === false || po.pluginAvailable === false) {
    console.error(`capabilities: PO token no activo (${po?.reasonCode || "sin datos"})`);
    process.exit(1);
  }
  console.log(`capabilities OK: PO token activo provider ${po.providerVersion} / plugin ${po.pluginVersion}, botCheck retryAfterSec=${caps.youtube?.botCheck?.retryAfterSec ?? "?"}`);
} catch (error) {
  console.error(`capabilities: no se pudo leer JSON (${error.message})`);
  process.exit(1);
}
' "$@"
}
# END check_capabilities_po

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
systemctl enable --now bgutil-pot-provider.service >/dev/null 2>&1 || true
systemctl restart bgutil-pot-provider.service || true
PROVIDER_OK=0
PROVIDER_PING=""
for _ in $(seq 1 30); do
  if PROVIDER_PING="$(curl -fs --max-time 2 "http://127.0.0.1:$PORT/ping" 2>/dev/null)"; then
    PROVIDER_OK=1
    break
  fi
  sleep 1
done
if [ "$PROVIDER_OK" = "1" ]; then
  echo "$PROVIDER_PING"
  if command -v ss >/dev/null && ! ss -ltn 2>/dev/null | grep -E "127\\.0\\.0\\.1:$PORT\\b" >/dev/null; then
    echo "El provider respondió pero no se confirmó escucha solo en 127.0.0.1:$PORT." >&2
    PROVIDER_OK=0
  fi
else
  echo "El provider no respondió en http://127.0.0.1:$PORT/ping tras 30 s." >&2
fi

# --- Autodetección del entorno real de spo/yt-dlp -------------------
# Caso real Debian: yt-dlp/spotdl viven en el site-packages del usuario
# del servicio (~/.local). Probar /usr/bin/python3 como root da
# "No module named yt_dlp" aunque spo, como ese usuario, sí lo ve.
# Por eso TODO candidato se valida como SPO_USER y con HOME/PATH del
# servicio, nunca como root a secas.
SERVICE_EXISTS=0
if systemctl cat "$SPO_SERVICE" >/dev/null 2>&1; then SERVICE_EXISTS=1; fi
if [ -z "$SPO_DIR" ] && [ "$SERVICE_EXISTS" = "1" ]; then
  SPO_DIR="$(systemctl show -p WorkingDirectory --value "$SPO_SERVICE" 2>/dev/null || true)"
fi
if [ -n "$SPO_DIR" ]; then
  SPO_DIR="$(cd "$SPO_DIR" 2>/dev/null && pwd || printf '%s' "$SPO_DIR")"
fi
SPO_USER=""
SPO_EXEC_START=""
SPO_UNIT_ENV=""
SPO_MAIN_PID=0
if [ "$SERVICE_EXISTS" = "1" ]; then
  SPO_USER="$(systemctl show -p User --value "$SPO_SERVICE" 2>/dev/null || true)"
  SPO_EXEC_START="$(systemctl show -p ExecStart --value "$SPO_SERVICE" 2>/dev/null || true)"
  SPO_UNIT_ENV="$(systemctl show -p Environment --value "$SPO_SERVICE" 2>/dev/null || true)"
  SPO_MAIN_PID="$(systemctl show -p MainPID --value "$SPO_SERVICE" 2>/dev/null || echo 0)"
fi
if [ -z "$SPO_USER" ] && [ -n "${SPO_MAIN_PID:-}" ] && [ "$SPO_MAIN_PID" != "0" ] && [ -r "/proc/$SPO_MAIN_PID/status" ]; then
  SPO_UID="$(awk '/^Uid:/{print $2}' "/proc/$SPO_MAIN_PID/status")"
  [ -n "$SPO_UID" ] && SPO_USER="$(getent passwd "$SPO_UID" | cut -d: -f1)"
fi
[ -n "$SPO_USER" ] || SPO_USER="${SUDO_USER:-root}"
id "$SPO_USER" >/dev/null 2>&1 || SPO_USER="root"
SPO_GROUP="$(id -gn "$SPO_USER" 2>/dev/null || echo "$SPO_USER")"
SPO_HOME="$(getent passwd "$SPO_USER" 2>/dev/null | cut -d: -f6)"
[ -n "$SPO_HOME" ] || SPO_HOME="/home/$SPO_USER"
[ "$SPO_USER" != "root" ] || SPO_HOME="/root"

parse_unit_env() {
  # Environment de systemd: asignaciones separadas por espacios, con
  # comillas posibles. Node tokeniza sin ejecutar nada.
  UNIT_ENV_RAW="$SPO_UNIT_ENV" UNIT_ENV_KEY="$1" node <<'NODE'
const raw = process.env.UNIT_ENV_RAW || "";
const key = process.env.UNIT_ENV_KEY;
const tokens = [];
let current = "";
let quote = "";
for (const ch of raw) {
  if (quote) {
    if (ch === quote) quote = "";
    else current += ch;
  } else if (ch === '"' || ch === "'") quote = ch;
  else if (/\s/.test(ch)) {
    if (current) tokens.push(current);
    current = "";
  } else current += ch;
}
if (current) tokens.push(current);
const hit = tokens.find((token) => token.startsWith(`${key}=`));
if (hit) process.stdout.write(hit.slice(key.length + 1));
NODE
}
proc_env_value() {
  if [ -n "${SPO_MAIN_PID:-}" ] && [ "$SPO_MAIN_PID" != "0" ] && [ -r "/proc/$SPO_MAIN_PID/environ" ]; then
    tr '\0' '\n' < "/proc/$SPO_MAIN_PID/environ" | sed -n "s/^$1=//p" | head -n1
  fi
}
SERVICE_PATH="$(proc_env_value PATH)"
[ -n "$SERVICE_PATH" ] || SERVICE_PATH="$(parse_unit_env PATH)"
[ -n "$SERVICE_PATH" ] || SERVICE_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
PROC_HOME="$(proc_env_value HOME)"
[ -n "$PROC_HOME" ] && SPO_HOME="$PROC_HOME"
SERVICE_VIRTUAL_ENV="$(proc_env_value VIRTUAL_ENV)"
[ -n "$SERVICE_VIRTUAL_ENV" ] || SERVICE_VIRTUAL_ENV="$(parse_unit_env VIRTUAL_ENV)"
SERVICE_PYTHONPATH="$(proc_env_value PYTHONPATH)"
[ -n "$SERVICE_PYTHONPATH" ] || SERVICE_PYTHONPATH="$(parse_unit_env PYTHONPATH)"
SERVICE_XDG_CONFIG_HOME="$(proc_env_value XDG_CONFIG_HOME)"
[ -n "$SERVICE_XDG_CONFIG_HOME" ] || SERVICE_XDG_CONFIG_HOME="$(parse_unit_env XDG_CONFIG_HOME)"
AUGMENTED_PATH="$SPO_HOME/.local/bin"
[ -n "$SPO_DIR" ] && AUGMENTED_PATH="$AUGMENTED_PATH:$SPO_DIR/.venv/bin:$SPO_DIR/venv/bin"
AUGMENTED_PATH="$AUGMENTED_PATH:$SERVICE_PATH:/usr/local/bin:/usr/bin:/bin"

run_as_spo() {
  local env_args=(HOME="$SPO_HOME" PATH="$AUGMENTED_PATH")
  [ -n "$SERVICE_VIRTUAL_ENV" ] && env_args+=(VIRTUAL_ENV="$SERVICE_VIRTUAL_ENV")
  [ -n "$SERVICE_PYTHONPATH" ] && env_args+=(PYTHONPATH="$SERVICE_PYTHONPATH")
  [ -n "$SERVICE_XDG_CONFIG_HOME" ] && env_args+=(XDG_CONFIG_HOME="$SERVICE_XDG_CONFIG_HOME")
  if [ "$SPO_USER" = "root" ]; then
    env "${env_args[@]}" "$@"
  else
    sudo -u "$SPO_USER" env "${env_args[@]}" "$@"
  fi
}
lookup_command() {
  # $1=nombre $2=PATH a usar. Lookup como usuario del servicio.
  run_as_spo env PATH="$2" sh -c 'command -v "$1" 2>/dev/null || true' sh "$1"
}

PYTHON_CANDIDATES=()
PYTHON_SOURCES=()
STANDALONE_CANDIDATES=()
STANDALONE_SOURCES=()
add_python_candidate() {
  local value="$1" source="$2" resolved=""
  [ -n "$value" ] || return 0
  case "$value" in
    /*) resolved="$value" ;;
    */*) [ -n "$SPO_DIR" ] && resolved="$SPO_DIR/${value#./}" ;;
    *) resolved="$(lookup_command "$value" "$AUGMENTED_PATH")" ;;
  esac
  [ -n "$resolved" ] && [ -x "$resolved" ] || return 0
  local existing
  for existing in "${PYTHON_CANDIDATES[@]:-}"; do
    [ "$existing" = "$resolved" ] && return 0
  done
  PYTHON_CANDIDATES+=("$resolved")
  PYTHON_SOURCES+=("$source")
}
add_standalone_candidate() {
  local value="$1" source="$2" existing
  [ -n "$value" ] && [ -x "$value" ] || return 0
  for existing in "${STANDALONE_CANDIDATES[@]:-}"; do
    [ "$existing" = "$value" ] && return 0
  done
  STANDALONE_CANDIDATES+=("$value")
  STANDALONE_SOURCES+=("$source")
}
add_script_candidate() {
  # Script yt-dlp/spotdl: su shebang nombra el Python real (pip --user,
  # pipx, venv, apt). Sin shebang Python = binario standalone/zipapp.
  local script="$1" source="$2" first_line="" shebang="" command_name=""
  [ -n "$script" ] && [ -x "$script" ] || return 0
  first_line="$(head -n1 "$script" 2>/dev/null || true)"
  case "$first_line" in
    '#!'*)
      shebang="${first_line#\#!}"
      # shellcheck disable=SC2206
      local parts=($shebang)
      command_name="${parts[0]:-}"
      if [ "$(basename "$command_name")" = "env" ]; then
        local part
        command_name=""
        for part in "${parts[@]:1}"; do
          case "$part" in -*) continue ;; *=*) continue ;; *) command_name="$part"; break ;; esac
        done
      fi
      case "$(basename "$command_name")" in
        python|python3|python3.*|py) add_python_candidate "$command_name" "$source (shebang de $script)" ;;
      esac
      ;;
  esac
  if [ "$(basename "$script")" = "yt-dlp" ]; then
    add_standalone_candidate "$script" "$source"
  fi
}

CONFIG_PYTHON=""
CONFIG_YTDLP=""
if [ -n "$SPO_DIR" ] && [ -f "$SPO_DIR/config.json" ]; then
  CONFIG_PYTHON="$(node -e 'try{const c=require(process.argv[1]);process.stdout.write(c.spotify?.python_executable||"")}catch{}' "$SPO_DIR/config.json")"
  CONFIG_YTDLP="$(node -e 'try{const c=require(process.argv[1]);process.stdout.write(c.spotify?.yt_dlp_executable||"")}catch{}' "$SPO_DIR/config.json")"
fi

# Orden: explícito, config, VIRTUAL_ENV, venvs, pipx, shebangs de
# yt-dlp/spotdl (PATH servicio y ~/.local/bin), ExecStart/proceso,
# python3/python/py del PATH del servicio y rutas comunes.
add_python_candidate "$PYTHON_BIN" "--python/SPO_PYTHON"
add_python_candidate "$CONFIG_PYTHON" "config spotify.python_executable"
if [ -n "$CONFIG_YTDLP" ]; then
  case "$CONFIG_YTDLP" in
    /*) add_script_candidate "$CONFIG_YTDLP" "config spotify.yt_dlp_executable" ;;
    */*) [ -n "$SPO_DIR" ] && add_script_candidate "$SPO_DIR/${CONFIG_YTDLP#./}" "config spotify.yt_dlp_executable" ;;
    *) add_script_candidate "$(lookup_command "$CONFIG_YTDLP" "$AUGMENTED_PATH")" "config spotify.yt_dlp_executable" ;;
  esac
fi
[ -n "$SERVICE_VIRTUAL_ENV" ] && add_python_candidate "$SERVICE_VIRTUAL_ENV/bin/python" "VIRTUAL_ENV del servicio"
for venv in \
  ${SPO_DIR:+"$SPO_DIR/.venv" "$SPO_DIR/venv" "$SPO_DIR/env"} \
  "$SPO_HOME/.venv" "$SPO_HOME/venv" \
  "$SPO_HOME/.local/pipx/venvs/yt-dlp" "$SPO_HOME/.local/pipx/venvs/spotdl" \
  "$SPO_HOME/.local/share/pipx/venvs/yt-dlp" "$SPO_HOME/.local/share/pipx/venvs/spotdl"; do
  add_python_candidate "$venv/bin/python" "venv/pipx $venv"
done
for name in yt-dlp spotdl; do
  add_script_candidate "$(lookup_command "$name" "$SERVICE_PATH")" "PATH del servicio"
  add_script_candidate "$(lookup_command "$name" "$AUGMENTED_PATH")" "PATH ampliado"
  add_script_candidate "$SPO_HOME/.local/bin/$name" "~/.local/bin"
  add_script_candidate "/usr/local/bin/$name" "/usr/local/bin"
  add_script_candidate "/usr/bin/$name" "/usr/bin"
done
# ExecStart y argv de hijos del proceso: rutas python/venv que el
# servicio ya usa, aunque no estén en PATH.
EXEC_TOKENS="$(printf '%s\n' "$SPO_EXEC_START" | tr ' ;' '\n\n')"
if [ -n "${SPO_MAIN_PID:-}" ] && [ "$SPO_MAIN_PID" != "0" ]; then
  for child_pid in $(pgrep -P "$SPO_MAIN_PID" 2>/dev/null || true); do
    if [ -r "/proc/$child_pid/cmdline" ]; then
      EXEC_TOKENS="$EXEC_TOKENS
$(tr '\0' '\n' < "/proc/$child_pid/cmdline")"
    fi
  done
fi
while IFS= read -r token; do
  case "$token" in
    */.venv/bin/python*|*/venv/bin/python*|*/bin/python|*/bin/python3|*/bin/python3.*)
      add_python_candidate "$token" "ExecStart/proceso spo" ;;
    */yt-dlp|*/spotdl)
      add_script_candidate "$token" "ExecStart/proceso spo" ;;
  esac
done <<EOF
$EXEC_TOKENS
EOF
for name in python3 python py; do
  add_python_candidate "$(lookup_command "$name" "$SERVICE_PATH")" "PATH del servicio"
  add_python_candidate "$(lookup_command "$name" "$AUGMENTED_PATH")" "PATH ampliado"
done
add_python_candidate "/usr/bin/python3" "/usr/bin/python3"
add_python_candidate "/usr/local/bin/python3" "/usr/local/bin/python3"

validate_python_candidate() {
  # Imprime "version_yt_dlp spotdl=0|1" si importa yt_dlp COMO SPO_USER.
  run_as_spo "$1" -c '
import importlib.metadata as m
import yt_dlp
try:
    m.version("spotdl")
    spotdl = 1
except Exception:
    spotdl = 0
print(m.version("yt-dlp"), f"spotdl={spotdl}")
' 2>/dev/null
}

DETECTED_PYTHON=""
DETECTED_PYTHON_SOURCE=""
YTDLP_VERSION=""
DETECTED_HAS_SPOTDL=0
FIRST_YTDLP_PYTHON=""
FIRST_YTDLP_SOURCE=""
FIRST_YTDLP_VERSION=""
TRIED_CANDIDATES=""
candidate_index=0
for candidate in "${PYTHON_CANDIDATES[@]:-}"; do
  [ -n "$candidate" ] || continue
  source="${PYTHON_SOURCES[$candidate_index]}"
  candidate_index=$((candidate_index + 1))
  TRIED_CANDIDATES="$TRIED_CANDIDATES
  - $candidate ($source)"
  validation="$(validate_python_candidate "$candidate" || true)"
  [ -n "$validation" ] || continue
  version="${validation%% *}"
  has_spotdl=0
  case "$validation" in *spotdl=1*) has_spotdl=1 ;; esac
  if [ -z "$FIRST_YTDLP_PYTHON" ]; then
    FIRST_YTDLP_PYTHON="$candidate"
    FIRST_YTDLP_SOURCE="$source"
    FIRST_YTDLP_VERSION="$version"
  fi
  # Explícito/config/venv con yt_dlp+spotdl manda; si solo trae yt_dlp
  # se sigue buscando uno completo para no romper spotdl al alinear
  # config. El explícito se respeta aunque no traiga spotdl.
  if [ "$has_spotdl" = "1" ] || [ "$source" = "--python/SPO_PYTHON" ]; then
    DETECTED_PYTHON="$candidate"
    DETECTED_PYTHON_SOURCE="$source"
    YTDLP_VERSION="$version"
    DETECTED_HAS_SPOTDL="$has_spotdl"
    break
  fi
done
if [ -z "$DETECTED_PYTHON" ] && [ -n "$FIRST_YTDLP_PYTHON" ]; then
  DETECTED_PYTHON="$FIRST_YTDLP_PYTHON"
  DETECTED_PYTHON_SOURCE="$FIRST_YTDLP_SOURCE"
  YTDLP_VERSION="$FIRST_YTDLP_VERSION"
  DETECTED_HAS_SPOTDL=0
fi

STANDALONE_YTDLP=""
STANDALONE_SOURCE=""
STANDALONE_VERSION=""
if [ -z "$DETECTED_PYTHON" ]; then
  standalone_index=0
  for candidate in "${STANDALONE_CANDIDATES[@]:-}"; do
    [ -n "$candidate" ] || continue
    source="${STANDALONE_SOURCES[$standalone_index]}"
    standalone_index=$((standalone_index + 1))
    version="$(run_as_spo "$candidate" --version 2>/dev/null | head -n1 | awk '{print $1}')"
    case "$version" in
      20[0-9][0-9].[0-9][0-9].[0-9][0-9]*)
        STANDALONE_YTDLP="$candidate"
        STANDALONE_SOURCE="$source"
        STANDALONE_VERSION="$version"
        YTDLP_VERSION="$version"
        break
        ;;
    esac
  done
fi

PLUGIN_OK=0
PLUGIN_VERSION=""
PLUGIN_ERROR=""
if [ -n "$YTDLP_VERSION" ] && [ "$YTDLP_VERSION" \< "2025.05.22" ]; then
  PLUGIN_ERROR="yt-dlp $YTDLP_VERSION es viejo; se requiere >=2025.05.22."
elif [ -n "$DETECTED_PYTHON" ]; then
  echo "Python real de yt-dlp: $DETECTED_PYTHON ($DETECTED_PYTHON_SOURCE), yt-dlp $YTDLP_VERSION, spotdl=$DETECTED_HAS_SPOTDL, usuario $SPO_USER."
  PLUGIN_VERSION="$(run_as_spo "$DETECTED_PYTHON" -c 'import importlib.metadata as m; print(m.version("bgutil-ytdlp-pot-provider"))' 2>/dev/null || true)"
  if [ "$PLUGIN_VERSION" = "$VERSION" ]; then
    PLUGIN_OK=1
    echo "Plugin Python $VERSION ya instalado; se omite pip."
  else
    if ! run_as_spo "$DETECTED_PYTHON" -m pip --version >/dev/null 2>&1; then
      run_as_spo "$DETECTED_PYTHON" -m ensurepip --upgrade >/dev/null 2>&1 || true
    fi
    IS_VENV="$(run_as_spo "$DETECTED_PYTHON" -c 'import sys; print(1 if sys.prefix != sys.base_prefix else 0)' 2>/dev/null || echo 0)"
    if run_as_spo "$DETECTED_PYTHON" -m pip install --upgrade "bgutil-ytdlp-pot-provider==$VERSION"; then
      PLUGIN_OK=1
    elif [ "$IS_VENV" != "1" ] && run_as_spo "$DETECTED_PYTHON" -m pip install --user --upgrade --break-system-packages "bgutil-ytdlp-pot-provider==$VERSION"; then
      # Python del sistema + site-packages del usuario: --user escribe
      # solo en ~/.local del usuario del servicio, no en /usr.
      PLUGIN_OK=1
    else
      PLUGIN_ERROR="pip no pudo instalar bgutil-ytdlp-pot-provider==$VERSION en $DETECTED_PYTHON como $SPO_USER."
    fi
    if [ "$PLUGIN_OK" = "1" ]; then
      PLUGIN_VERSION="$(run_as_spo "$DETECTED_PYTHON" -c 'import importlib.metadata as m; print(m.version("bgutil-ytdlp-pot-provider"))' 2>/dev/null || true)"
      if [ "$PLUGIN_VERSION" != "$VERSION" ]; then
        PLUGIN_OK=0
        PLUGIN_ERROR="Plugin instalado $PLUGIN_VERSION != provider $VERSION en $DETECTED_PYTHON."
      fi
    fi
  fi
elif [ -n "$STANDALONE_YTDLP" ]; then
  echo "yt-dlp standalone: $STANDALONE_YTDLP ($STANDALONE_SOURCE), versión $STANDALONE_VERSION. Plugin como archivo en plugin-dir."
  PLUGIN_DIR="${SERVICE_XDG_CONFIG_HOME:-$SPO_HOME/.config}/yt-dlp/plugins"
  PLUGIN_ARCHIVE="$PLUGIN_DIR/bgutil-ytdlp-pot-provider-$VERSION.whl"
  if [ -f "$PLUGIN_ARCHIVE" ]; then
    PLUGIN_OK=1
    PLUGIN_VERSION="$VERSION"
    echo "Plugin archive $VERSION ya instalado en $PLUGIN_DIR; se omite descarga."
  else
    DOWNLOAD_TMP="$(mktemp -d)"
    chown "$SPO_USER:$SPO_GROUP" "$DOWNLOAD_TMP" || true
    DOWNLOAD_PYTHON=""
    for candidate in /usr/bin/python3 "$(lookup_command python3 "$AUGMENTED_PATH")" "$(lookup_command python "$AUGMENTED_PATH")"; do
      if [ -n "$candidate" ] && [ -x "$candidate" ] && run_as_spo "$candidate" -m pip --version >/dev/null 2>&1; then
        DOWNLOAD_PYTHON="$candidate"
        break
      fi
    done
    if [ -n "$DOWNLOAD_PYTHON" ] \
      && run_as_spo "$DOWNLOAD_PYTHON" -m pip download --no-deps --only-binary=:all: \
        --dest "$DOWNLOAD_TMP" "bgutil-ytdlp-pot-provider==$VERSION" >/dev/null \
      && WHEEL_FILE="$(find "$DOWNLOAD_TMP" -maxdepth 1 -name 'bgutil_ytdlp_pot_provider-*.whl' -print -quit)" \
      && [ -n "$WHEEL_FILE" ] \
      && run_as_spo "$DOWNLOAD_PYTHON" -c 'import sys,zipfile; names=zipfile.ZipFile(sys.argv[1]).namelist(); raise SystemExit(0 if any(name.startswith("yt_dlp_plugins/") for name in names) else 1)' "$WHEEL_FILE"; then
      install -d -o "$SPO_USER" -g "$SPO_GROUP" "$PLUGIN_DIR"
      install -o "$SPO_USER" -g "$SPO_GROUP" -m 0644 "$WHEEL_FILE" "$PLUGIN_ARCHIVE"
      PLUGIN_OK=1
      PLUGIN_VERSION="$VERSION"
    else
      PLUGIN_ERROR="No se pudo descargar/validar el wheel bgutil $VERSION para el plugin-dir $PLUGIN_DIR."
    fi
    rm -rf "$DOWNLOAD_TMP"
  fi
else
  PLUGIN_ERROR="No se autodetectó Python con yt_dlp ni binario yt-dlp standalone como $SPO_USER."
fi

# Config spo alineada con lo detectado + PO auto/loopback, con respaldo.
# Sin esto capabilities probaría otro Python que el del plugin.
if [ -n "$SPO_DIR" ]; then
  if [ -f "$SPO_DIR/config.json" ]; then
    cp -a "$SPO_DIR/config.json" "$SPO_DIR/config.json.bak-po-token-$(date +%Y%m%d%H%M%S)"
  else
    echo '{}' > "$SPO_DIR/config.json"
  fi
  SPO_CONFIG="$SPO_DIR/config.json" SPO_POT_PORT="$PORT" \
  DETECTED_PYTHON="$DETECTED_PYTHON" STANDALONE_YTDLP="$STANDALONE_YTDLP" node <<'NODE'
const fs = require("node:fs");
const file = process.env.SPO_CONFIG;
const config = JSON.parse(fs.readFileSync(file, "utf8"));
config.spotify = config.spotify && typeof config.spotify === "object" ? config.spotify : {};
if (process.env.DETECTED_PYTHON) {
  config.spotify.python_executable = process.env.DETECTED_PYTHON;
  config.spotify.yt_dlp_executable = "";
} else if (process.env.STANDALONE_YTDLP) {
  config.spotify.yt_dlp_executable = process.env.STANDALONE_YTDLP;
}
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
  chown "$SPO_USER:$SPO_GROUP" "$SPO_DIR/config.json" || true
fi

# Reinicio SIEMPRE (también si plugin/provider fallaron): spo debe
# recargar config/código y el diagnóstico sale de capabilities reales.
RESTART_OK=0
CAPS_OK=0
CAPS_PO_OK=0
NEW_PID=0
if [ "$SERVICE_EXISTS" = "1" ]; then
  OLD_PID="$(systemctl show -p MainPID --value "$SPO_SERVICE" 2>/dev/null || echo 0)"
  systemctl restart "$SPO_SERVICE" || true
  for _ in $(seq 1 60); do
    NEW_PID="$(systemctl show -p MainPID --value "$SPO_SERVICE" 2>/dev/null || echo 0)"
    if systemctl is-active --quiet "$SPO_SERVICE" && [ "$NEW_PID" != "0" ] \
      && { [ "$OLD_PID" = "0" ] || [ "$NEW_PID" != "$OLD_PID" ]; }; then
      RESTART_OK=1
      break
    fi
    sleep 1
  done
  systemctl is-active "$SPO_SERVICE" || true
  if [ "$RESTART_OK" = "1" ]; then
    echo "spo reiniciado: MainPID $OLD_PID -> $NEW_PID"
    SPO_PORT=""
    if [ -r "/proc/$NEW_PID/environ" ]; then
      SPO_PORT="$(tr '\0' '\n' < "/proc/$NEW_PID/environ" | sed -n 's/^PORT=//p' | head -n1)"
    fi
    [ -n "$SPO_PORT" ] || SPO_PORT=3000
    CAPS_FILE="$(mktemp)"
    for _ in $(seq 1 60); do
      if command -v ss >/dev/null && ss -ltn 2>/dev/null | grep -E "[:.]$SPO_PORT[[:space:]]" >/dev/null; then
        SPO_CODE=""
        if [ -r "/proc/$NEW_PID/environ" ]; then
          SPO_CODE="$(tr '\0' '\n' < "/proc/$NEW_PID/environ" | sed -n 's/^SPO_ACCESS_CODE=//p' | head -n1)"
        fi
        if [ -n "$SPO_CODE" ]; then
          if printf 'header = "x-spo-access-code: %s"\n' "$SPO_CODE" \
            | curl -fs --max-time 5 -K - "http://127.0.0.1:$SPO_PORT/api/capabilities" -o "$CAPS_FILE" 2>/dev/null; then
            CAPS_OK=1
            break
          fi
        elif curl -fs --max-time 5 "http://127.0.0.1:$SPO_PORT/api/capabilities" -o "$CAPS_FILE" 2>/dev/null; then
          CAPS_OK=1
          break
        fi
      fi
      sleep 1
    done
    unset SPO_CODE
    if [ "$CAPS_OK" = "1" ]; then
      if check_capabilities_po "$CAPS_FILE"; then
        CAPS_PO_OK=1
      fi
    else
      echo "spo activo (PID $NEW_PID) pero /api/capabilities no respondió en 127.0.0.1:$SPO_PORT" >&2
    fi
    rm -f "$CAPS_FILE"
  else
    echo "spo no reinició de verdad: MainPID viejo=$OLD_PID nuevo=$NEW_PID" >&2
  fi
else
  echo "No existe servicio systemd $SPO_SERVICE; no se pudo reiniciar spo." >&2
fi

if [ "$PROVIDER_OK" = "1" ] && [ "$PLUGIN_OK" = "1" ] && [ "$RESTART_OK" = "1" ] && [ "$CAPS_PO_OK" = "1" ]; then
  if [ -n "$DETECTED_PYTHON" ]; then
    echo "OK: bgutil provider/plugin $VERSION, yt-dlp $YTDLP_VERSION, Python $DETECTED_PYTHON, http://127.0.0.1:$PORT/ping"
  else
    echo "OK: bgutil provider/plugin $VERSION, yt-dlp standalone $STANDALONE_YTDLP ($YTDLP_VERSION), plugin-dir ${SERVICE_XDG_CONFIG_HOME:-$SPO_HOME/.config}/yt-dlp/plugins, http://127.0.0.1:$PORT/ping"
  fi
  echo "Prueba una sola reparación en S!Play. Si YouTube sigue con bot-check pese a token generado, es bloqueo de IP/sesión y no se resuelve insistiendo."
  exit 0
fi

echo "Instalación PO incompleta: provider=$PROVIDER_OK plugin=$PLUGIN_OK reinicio_spo=$RESTART_OK capabilities_po=$CAPS_PO_OK" >&2
[ -n "$PLUGIN_ERROR" ] && echo "$PLUGIN_ERROR" >&2
cat >&2 <<EOF
Diagnóstico (sin secretos):
  servicio=$SPO_SERVICE existe=$SERVICE_EXISTS usuario=$SPO_USER home=$SPO_HOME dir=${SPO_DIR:-?}
  PATH servicio=$SERVICE_PATH
  config python_executable=${CONFIG_PYTHON:-} yt_dlp_executable=${CONFIG_YTDLP:-}
  candidatos Python probados como $SPO_USER:${TRIED_CANDIDATES:- ninguno}
  standalone yt-dlp=${STANDALONE_YTDLP:-ninguno}
  command -v yt-dlp (PATH servicio)=$(lookup_command yt-dlp "$SERVICE_PATH")
  command -v yt-dlp (PATH ampliado)=$(lookup_command yt-dlp "$AUGMENTED_PATH")
  command -v spotdl (PATH ampliado)=$(lookup_command spotdl "$AUGMENTED_PATH")
  ls ~/.local/bin: $(ls "$SPO_HOME/.local/bin" 2>/dev/null | tr '\n' ' ')
  ls pipx venvs: $(ls "$SPO_HOME/.local/pipx/venvs" "$SPO_HOME/.local/share/pipx/venvs" 2>/dev/null | tr '\n' ' ')
EOF
exit 1
