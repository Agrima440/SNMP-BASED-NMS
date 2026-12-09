#!/usr/bin/env bash
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
RUNTIME="$ROOT/.runtime"
LOGDIR="$ROOT/logs"
ENVFILE="$ROOT/.env"
mkdir -p "$RUNTIME" "$LOGDIR"
if [[ -f "$ENVFILE" ]]; then set -a; source "$ENVFILE"; set +a; fi
OS_URL="${OPENSEARCH_URL:-http://127.0.0.1:9200}"
API_URL="http://${HOST:-127.0.0.1}:${PORT:-5001}"
WEB_URL="${LOCAL_WEB_URL:-http://127.0.0.1:5173}"
PYTHON="${SNMP_PYTHON:-$ROOT/collector/.venv/bin/python}"
NODE="${NODE_BIN:-node}"
NPM="${NPM_BIN:-npm}"
services=(api frontend collector traps)

pidfile() { printf '%s/%s.pid' "$RUNTIME" "$1"; }
find_process() {
  local name="$1" pattern p cmd cwd
  case "$name" in
    api) pattern="server.js" ;;
    frontend) pattern="vite" ;;
    collector) pattern="collector.py" ;;
    traps) pattern="trap_receiver.py" ;;
  esac
  for proc in /proc/[0-9]*/cmdline; do
    p="${proc#/proc/}"; p="${p%/cmdline}"
    [[ "$p" == "$$" || "$p" == "$PPID" ]] && continue
    [[ -r "$proc" ]] || continue
    cmd="$(tr '\0' ' ' 2>/dev/null < "$proc" || true)"
    cwd="$(readlink "/proc/$p/cwd" 2>/dev/null || true)"
    if [[ "$cmd" == *"$pattern"* && "$cwd" == "$ROOT"/* ]]; then printf '%s' "$p"; return 0; fi
  done
  return 1
}
alive() {
  local name="$1" p
  if [[ -f "$(pidfile "$name")" ]]; then
    read -r p < "$(pidfile "$name")" || return 1
    [[ "$p" =~ ^[0-9]+$ ]] && kill -0 "$p" 2>/dev/null && tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -Fq "$ROOT" && return 0
  fi
  find_process "$name" >/dev/null
}
healthy() {
  curl --silent --show-error --max-time 2 "$1" >/dev/null 2>&1
}
os_healthy() {
  "$PYTHON" -c 'import base64,json,os,ssl,urllib.request; u=os.getenv("OPENSEARCH_URL","http://127.0.0.1:9200").rstrip("/")+"/_cluster/health"; h={}; a=os.getenv("OPENSEARCH_USERNAME"); p=os.getenv("OPENSEARCH_PASSWORD"); h["Authorization"]="Basic "+base64.b64encode((a+":"+p).encode()).decode() if a and p else ""; h={k:v for k,v in h.items() if v}; c=ssl.create_default_context(cafile=os.getenv("OPENSEARCH_CA_CERT") or None) if u.startswith("https://") else None; r=urllib.request.urlopen(urllib.request.Request(u,headers=h),timeout=3,context=c); raise SystemExit(0 if json.load(r).get("status") in ("green","yellow") else 1)' >/dev/null 2>&1
}
wait_url() {
  local url="$1" seconds="${2:-40}"
  for ((i=0; i<seconds; i++)); do healthy "$url" && return 0; sleep 1; done
  return 1
}
start_service() {
  local name="$1"; shift
  if alive "$name"; then echo "$name already running (PID $(cat "$(pidfile "$name")" 2>/dev/null || find_process "$name" || echo external))"; return 0; fi
  rm -f "$(pidfile "$name")"
  # Do not let a long-lived service inherit the startup flock descriptor;
  # otherwise future start/restart commands remain locked for its lifetime.
  setsid "$@" >>"$LOGDIR/$name.log" 2>&1 < /dev/null 9>&- &
  local p=$!
  printf '%s\n' "$p" > "$(pidfile "$name")"
  sleep 0.4
  if ! kill -0 "$p" 2>/dev/null; then rm -f "$(pidfile "$name")"; echo "$name failed to start; see logs/$name.log" >&2; return 1; fi
  echo "$name started (PID $p)"
}
stop_service() {
  local name="$1" p
  if ! alive "$name"; then rm -f "$(pidfile "$name")"; return 0; fi
  if [[ ! -f "$(pidfile "$name")" ]]; then echo "$name is managed externally (PID $(find_process "$name" || echo unknown)); left running"; return 0; fi
  p="$(cat "$(pidfile "$name")")"
  kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null || true
  for ((i=0; i<15; i++)); do kill -0 "$p" 2>/dev/null || break; sleep 1; done
  if kill -0 "$p" 2>/dev/null; then kill -KILL -- "-$p" 2>/dev/null || true; fi
  rm -f "$(pidfile "$name")"
  echo "$name stopped"
}
status() {
  for name in "${services[@]}"; do
    if alive "$name"; then printf '%-10s running PID %s\n' "$name" "$(cat "$(pidfile "$name")" 2>/dev/null || find_process "$name" || echo external)"
    elif [[ "$name" == api ]] && healthy "$API_URL/health/ready"; then printf '%-10s healthy (externally managed)\n' "$name"
    else printf '%-10s stopped\n' "$name"; fi
  done
  os_healthy && echo "OpenSearch reachable: $OS_URL" || echo "OpenSearch unavailable: $OS_URL"
  healthy "$API_URL/health/ready" && echo "API ready: $API_URL" || echo "API not ready: $API_URL"
}
doctor() {
  local failed=0 engine worker
  for bin in curl setsid flock "$NODE" "$NPM"; do command -v "$bin" >/dev/null || { echo "Missing dependency: $bin"; failed=1; }; done
  [[ -x "$PYTHON" ]] || { echo "Missing collector Python: $PYTHON (create collector/.venv and install collector/requirements.txt)"; failed=1; }
  [[ -d "$ROOT/backend/node_modules" ]] || { echo "Missing backend dependencies (run npm ci in backend)"; failed=1; }
  [[ -d "$ROOT/frontend/node_modules" ]] || { echo "Missing frontend dependencies (run npm ci in frontend)"; failed=1; }
  engine="${SNMP_ENGINE:-pysnmp}"
  worker="${NETSNMP_WORKER:-$ROOT/collector/netsnmp-worker}"
  case "$engine" in
    pysnmp) ;;
    netsnmp)
      if [[ ! -x "$worker" ]]; then echo "Net-SNMP was requested but helper is missing/not executable: $worker (run ./collector/build_netsnmp_worker.sh)"; failed=1; fi
      ;;
    auto)
      if [[ -x "$worker" ]]; then echo "SNMP engine auto mode: native Net-SNMP helper is available"
      else echo "SNMP engine auto mode: Net-SNMP helper is unavailable; collector will use PySNMP"; fi
      ;;
    *) echo "Invalid SNMP_ENGINE='$engine' (expected pysnmp, netsnmp or auto)"; failed=1 ;;
  esac
  os_healthy || { echo "OpenSearch is not reachable/healthy at $OS_URL; start the already configured instance first."; failed=1; }
  if (( ${TRAP_LISTEN_PORT:-1162} < 1024 )); then echo "Trap port ${TRAP_LISTEN_PORT} needs elevated bind capability. nms.sh will not use sudo; use a user-owned port or configure OS port forwarding."; fi
  (( failed == 0 )) && echo "Local dependencies look ready."
  return "$failed"
}
start_all() {
  exec 9>"$RUNTIME/start.lock"
  flock -n 9 || { echo "Another nms.sh start operation is in progress." >&2; return 1; }
  doctor || return 1
  if wait_url "$API_URL/health/ready" 1; then echo "API already healthy; skip launching duplicate API"; else
    start_service api bash -lc "cd '$ROOT/backend' && '$NPM' run dev" || return 1
  fi
  if ! wait_url "$API_URL/health/ready" 45; then echo "API/OpenSearch readiness timed out" >&2; stop_service api; return 1; fi
  start_service frontend bash -lc "cd '$ROOT/frontend' && '$NPM' run dev -- --host 0.0.0.0" || { stop_service api; return 1; }
  start_service collector "$PYTHON" "$ROOT/collector/collector.py" || { stop_service frontend; stop_service api; return 1; }
  start_service traps "$PYTHON" "$ROOT/collector/trap_receiver.py" || { stop_service collector; stop_service frontend; stop_service api; return 1; }
  if ! wait_url "$WEB_URL" 30; then echo "Frontend did not become ready; see logs/frontend.log" >&2; stop_service traps; stop_service collector; stop_service frontend; stop_service api; return 1; fi
  echo "SNMP-NMS ready: frontend $WEB_URL | backend $API_URL | traps UDP ${TRAP_LISTEN_ADDRESS:-0.0.0.0}:${TRAP_LISTEN_PORT:-1162}"
}
case "${1:-}" in
  start) start_all ;;
  stop) for name in traps collector frontend api; do stop_service "$name"; done ;;
  restart) for name in traps collector frontend api; do stop_service "$name"; done; start_all ;;
  status) status ;;
  logs) shift || true; name="${1:-}"; if [[ -n "$name" ]]; then tail -n 100 -F "$LOGDIR/$name.log"; else tail -n 80 -F "$LOGDIR"/*.log; fi ;;
  doctor) doctor ;;
  *) echo "Usage: ./nms.sh {start|stop|restart|status|logs [api|frontend|collector|traps]|doctor}"; exit 2 ;;
esac
