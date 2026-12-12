#!/usr/bin/env bash
# RUSH-MOG Edge Server HTTP 看门狗
#
# 由 edge_server_watchdog.timer 每 30 s 调用一次（Type=oneshot），只做一件事：
# 用本地 HTTP 探活判断 edge_server 的 Web 线程是否还活着，连续失败就重启服务。
#
# 为什么需要它：`Restart=always` 只能覆盖"进程退出"，覆盖不了"进程还在、
# Web 线程卡死/端口不再应答"这种半死状态；那种情况下 SSH 能进、systemd 显示
# active，但 dashboard 打不开。
#
# 环境变量（一般不用改）：
#   EDGE_WATCHDOG_URL       探活 URL，默认 http://127.0.0.1:<EDGE_SERVER_HTTP_PORT>/api/power
#   EDGE_WATCHDOG_TIMEOUT   单次 curl 超时秒数，默认 5
#   EDGE_WATCHDOG_FAIL_MAX  连续失败多少次触发重启，默认 3（约 90 s）
#   EDGE_WATCHDOG_GRACE     服务启动后的宽限秒数，默认 90（避开 launch 启动期）
#
# 退出码恒为 0：看门狗自身失败不应该污染 systemd 状态。
set -u

EDGE_PORT=${EDGE_SERVER_HTTP_PORT:-80}
URL=${EDGE_WATCHDOG_URL:-http://127.0.0.1:${EDGE_PORT}/api/power}
TIMEOUT=${EDGE_WATCHDOG_TIMEOUT:-5}
FAIL_MAX=${EDGE_WATCHDOG_FAIL_MAX:-3}
GRACE=${EDGE_WATCHDOG_GRACE:-90}
UNIT=edge_server
STATE=/run/edge_server_watchdog.fails

log() { logger -t edge-watchdog -- "$*" 2>/dev/null || true; }

# 服务没在跑（用户主动 stop、正在 restart）→ 不归看门狗管，交给 systemd
if ! systemctl is-active --quiet "$UNIT"; then
    rm -f "$STATE"
    exit 0
fi

# 启动宽限期：launch 起来到 HTTP 绑 80 需要几秒，刚重启完别误判
started=$(systemctl show -p ActiveEnterTimestamp --value "$UNIT" 2>/dev/null || true)
if [ -n "${started:-}" ]; then
    started_epoch=$(date -d "$started" +%s 2>/dev/null || echo 0)
    if [ "$started_epoch" -gt 0 ] && [ $(( $(date +%s) - started_epoch )) -lt "$GRACE" ]; then
        exit 0
    fi
fi

if curl -fsS --max-time "$TIMEOUT" -o /dev/null "$URL" 2>/dev/null; then
    rm -f "$STATE"
    exit 0
fi

fails=$(( $(cat "$STATE" 2>/dev/null || echo 0) + 1 ))
echo "$fails" > "$STATE"
log "probe failed ${fails}/${FAIL_MAX}: ${URL}"

if [ "$fails" -ge "$FAIL_MAX" ]; then
    log "edge_server HTTP unresponsive ${fails}x, restarting"
    rm -f "$STATE"
    systemctl restart "$UNIT"
fi

exit 0
