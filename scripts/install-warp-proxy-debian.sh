#!/usr/bin/env bash
# WARP SOLO como proxy local para yt-dlp. Nunca túnel completo:
# mode proxy + puerto se fijan ANTES de connect y se verifica que
# ruta por defecto y DNS no cambiaron. Rollback: disconnect +
# restaurar config.json de spo.
set -Eeuo pipefail
SPO_DIR="${SPO_DIR:-}"; SPO_SERVICE="${SPO_SERVICE:-spo}"; PORT="${SPO_WARP_PORT:-40000}"; SPO_PORT="${SPO_PORT:-3001}"
while [ "$#" -gt 0 ]; do case "$1" in
  --spo-dir) SPO_DIR="$2"; shift 2;;
  --port) PORT="$2"; shift 2;;
  --spo-port) SPO_PORT="$2"; shift 2;;
  *) echo "Uso: sudo $0 --spo-dir ~/spo [--port 40000]" >&2; exit 2;;
esac; done
[ "$(id -u)" -eq 0 ] || { echo "Ejecútalo con sudo." >&2; exit 1; }
[ -n "$SPO_DIR" ] && [ -d "$SPO_DIR" ] || { echo "Falta --spo-dir válido." >&2; exit 2; }
case "$PORT" in (*[!0-9]*|'') echo "Puerto inválido" >&2; exit 2;; esac
export DEBIAN_FRONTEND=noninteractive
ROUTE_BEFORE="$(ip route show default 2>/dev/null || true)"
DNS_BEFORE="$(cat /etc/resolv.conf 2>/dev/null || true)"
CONFIG="$SPO_DIR/config.json"; BACKUP=""
rollback() {
  echo "Rollback WARP: disconnect y restaurar config de spo." >&2
  warp-cli --accept-tos disconnect >/dev/null 2>&1 || true
  if [ -n "$BACKUP" ] && [ -f "$BACKUP" ]; then cp -a "$BACKUP" "$CONFIG"; systemctl restart "$SPO_SERVICE" || true; fi
}
trap 'rollback' ERR

if ! command -v warp-cli >/dev/null; then
  apt-get update
  apt-get install -y --no-install-recommends ca-certificates curl gpg lsb-release
  curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg | gpg --yes --dearmor --output /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
  CODENAME="$(lsb_release -cs)"
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ $CODENAME main" > /etc/apt/sources.list.d/cloudflare-client.list
  apt-get update
  apt-get install -y --no-install-recommends cloudflare-warp
fi
systemctl enable --now warp-svc.service
# Registro gratuito sin cuenta; si ya existe, no se reemplaza.
warp-cli --accept-tos registration show >/dev/null 2>&1 || warp-cli --accept-tos registration new
warp-cli --accept-tos disconnect >/dev/null 2>&1 || true
warp-cli --accept-tos mode proxy
warp-cli --accept-tos proxy port "$PORT"
warp-cli --accept-tos connect
for _ in $(seq 1 30); do
  curl -fsS --max-time 5 -x "socks5h://127.0.0.1:$PORT" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | grep -q '^warp=on' && break
  sleep 1
done
curl -fsS --max-time 10 -x "socks5h://127.0.0.1:$PORT" https://www.cloudflare.com/cdn-cgi/trace | grep -q '^warp=on'
[ "$(ip route show default 2>/dev/null || true)" = "$ROUTE_BEFORE" ] || { echo "La ruta por defecto cambió; no era modo proxy." >&2; false; }
[ "$(cat /etc/resolv.conf 2>/dev/null || true)" = "$DNS_BEFORE" ] || { echo "DNS cambió; no era modo proxy." >&2; false; }

[ -f "$CONFIG" ] || echo '{}' > "$CONFIG"
BACKUP="$CONFIG.bak-warp-$(date +%Y%m%d%H%M%S)"; cp -a "$CONFIG" "$BACKUP"
SPO_CONFIG="$CONFIG" SPO_WARP_PORT="$PORT" node -e '
const fs=require("node:fs"); const p=process.env.SPO_CONFIG;
const c=JSON.parse(fs.readFileSync(p,"utf8")||"{}");
c.youtube=c.youtube||{}; c.youtube.proxy_url=`socks5h://127.0.0.1:${process.env.SPO_WARP_PORT}`;
fs.writeFileSync(p,JSON.stringify(c,null,2)+"\n");'
SPO_USER="$(systemctl show -p User --value "$SPO_SERVICE" 2>/dev/null || true)"; SPO_USER="${SPO_USER:-root}"
chown "$SPO_USER" "$CONFIG" || true
OLD_PID="$(systemctl show -p MainPID --value "$SPO_SERVICE" || echo 0)"
systemctl restart "$SPO_SERVICE"
NEW_PID=0; CAPS="$(mktemp)"
for _ in $(seq 1 30); do
  NEW_PID="$(systemctl show -p MainPID --value "$SPO_SERVICE" || echo 0)"
  if [ "$NEW_PID" != 0 ] && [ "$NEW_PID" != "$OLD_PID" ]; then
    CODE="$(tr '\0' '\n' < "/proc/$NEW_PID/environ" 2>/dev/null | sed -n 's/^SPO_ACCESS_CODE=//p' | head -n1 || true)"
    if [ -n "$CODE" ]; then
      printf 'header = "x-spo-access-code: %s"\n' "$CODE" | curl -fs --max-time 5 -K - "http://127.0.0.1:$SPO_PORT/api/capabilities" -o "$CAPS" 2>/dev/null && break
    else
      curl -fs --max-time 5 "http://127.0.0.1:$SPO_PORT/api/capabilities" -o "$CAPS" 2>/dev/null && break
    fi
  fi
  sleep 1
done
node -e '
const fs=require("node:fs"); const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
const p=c.youtube?.proxy;
if(!p?.configured||!p.available) { console.error("capabilities: proxy YouTube no disponible",p); process.exit(1); }
console.log(`capabilities OK: proxy YouTube ${p.scheme}://${p.host}:${p.port} disponible; PO=${c.youtube?.poToken?.available}`);' "$CAPS"
rm -f "$CAPS"
trap - ERR
echo "WARP proxy listo solo para yt-dlp en 127.0.0.1:$PORT; spo MainPID $OLD_PID -> $NEW_PID; respaldo config: $BACKUP"
echo "Rollback manual: sudo warp-cli disconnect; restaurar $BACKUP como $CONFIG; sudo systemctl restart $SPO_SERVICE"
