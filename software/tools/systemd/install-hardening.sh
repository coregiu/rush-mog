#!/usr/bin/env bash
# RUSH-MOG 开机/供电加固一键安装（在目标 Pi 上以 sudo 运行，可重复执行）
#
# 做四件事：
#   1. 装 edge_server.service（network.target + Restart=always）
#   2. 装 edge_server_watchdog（HTTP 探活，卡死自动 restart）
#   3. 装 power_monitor（欠压/掉电留痕，复位后还能查到上一次的现场）
#   4. 去掉开机 2 分钟的空等：systemd-networkd-wait-online + apt-daily 定时器
#
# 用法：
#   sudo bash install-hardening.sh              # 安装 + 启用
#   sudo bash install-hardening.sh --restart    # 安装后顺便重启 edge_server
#   sudo bash install-hardening.sh --rollback   # 撤销第 4 步（恢复开机等待）
#
# 安全：所有被覆盖的单元先备份为 *.bak.YYYYmmdd-HHMMSS。

set -euo pipefail

SRC_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RUN_USER=${RUN_USER:-ubuntu}
TOOLS_DIR=/opt/edge_server/tools
UNIT_DIR=/etc/systemd/system
STAMP=$(date +%Y%m%d-%H%M%S)
RESTART=0
ROLLBACK=0

for arg in "$@"; do
    case "$arg" in
        --restart) RESTART=1 ;;
        --rollback) ROLLBACK=1 ;;
        -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
        *) echo "unknown arg: $arg" >&2; exit 2 ;;
    esac
done

if [ "$(id -u)" -ne 0 ]; then
    echo "请用 sudo 运行：sudo bash $0" >&2
    exit 1
fi

if [ "$ROLLBACK" -eq 1 ]; then
    echo "== 恢复开机等待（撤销加固第 4 步）=="
    systemctl unmask apt-daily.service apt-daily-upgrade.service 2>/dev/null || true
    systemctl enable --now systemd-networkd-wait-online.service 2>/dev/null || true
    systemctl enable --now apt-daily.timer apt-daily-upgrade.timer 2>/dev/null || true
    echo "已恢复；重启后生效。"
    exit 0
fi

# 安装前先确认拓扑环境变量已配置：IP 只在 /etc/rush-mog-center/rush-mog.env 里分配。
ENV_FILE=/etc/rush-mog-center/rush-mog.env
if [ ! -f "$ENV_FILE" ]; then
    cat >&2 <<EOF
== 缺少环境变量文件: $ENV_FILE ==
请先分配现场 IP 并写入环境变量，再安装：
  sudo install -D -m 600 "$SRC_DIR/../rush-mog.env.example" "$ENV_FILE"
  sudoedit "$ENV_FILE"   # 至少填写 EDGE_SERVER_IP / CENTER_SERVER_IP
EOF
    exit 1
fi
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
if [ -z "${EDGE_SERVER_IP:-}" ] || [ -z "${CENTER_SERVER_IP:-}" ]; then
    echo "== $ENV_FILE 缺少 EDGE_SERVER_IP 或 CENTER_SERVER_IP，拒绝安装 ==" >&2
    exit 1
fi
echo "== 拓扑: Edge=${EDGE_SERVER_IP}:${EDGE_SERVER_HTTP_PORT:-80}, Center=${CENTER_SERVER_IP}:${CENTER_SERVER_PORT:-8000} =="

echo "== 1/4 运行目录 =="
install -d -o "$RUN_USER" -g "$RUN_USER" -m 755 \
    /var/lib/edge_server /var/lib/edge_server/ros /var/lib/edge_server/audio \
    /var/log/edge_server /var/log/edge_server/ros
install -d -o "$RUN_USER" -g "$RUN_USER" -m 755 "$TOOLS_DIR"

echo "== 2/4 工具脚本 → $TOOLS_DIR =="
install -m 0755 "$SRC_DIR/edge_server_watchdog.sh" "$TOOLS_DIR/edge_server_watchdog.sh"
install -m 0755 "$SRC_DIR/power_monitor.py" "$TOOLS_DIR/power_monitor.py"
# 仓库在 Windows 上 checkout，单元/脚本可能是 CRLF；Linux 下必须转 LF
sed -i 's/\r$//' "$TOOLS_DIR/edge_server_watchdog.sh" "$TOOLS_DIR/power_monitor.py"

RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"
# 关掉 WirePlumber 的 v4l2 监控：相机只给 ROS 用，音频栈 probe /dev/video*
# 会挤掉 Astra 的帧（"音箱连上后图传变卡"）。
AUDIO_CFG_DIR="$RUN_HOME/.config/wireplumber/main.lua.d"
install -d -o "$RUN_USER" -g "$RUN_USER" -m 755 "$AUDIO_CFG_DIR"
install -m 0644 "$SRC_DIR/../audio/85-rush-mog-no-v4l2.lua" \
    "$AUDIO_CFG_DIR/85-rush-mog-no-v4l2.lua"
# 无头机器禁用 WirePlumber BlueZ monitor 的 logind 门控：
# 否则没有 SSH 会话时 A2DP MediaEndpoint 不注册，音箱连不上；SSH 一退出就断。
AUDIO_BT_CFG_DIR="$RUN_HOME/.config/wireplumber/bluetooth.lua.d"
install -d -o "$RUN_USER" -g "$RUN_USER" -m 755 "$AUDIO_BT_CFG_DIR"
install -m 0644 "$SRC_DIR/../audio/30-bluez-monitor.lua" \
    "$AUDIO_BT_CFG_DIR/30-bluez-monitor.lua"
install -m 0644 "$SRC_DIR/../audio/51-rush-mog.lua" \
    "$AUDIO_BT_CFG_DIR/51-rush-mog.lua"
RUN_UID="$(id -u "$RUN_USER")"
if [ -S "/run/user/$RUN_UID/bus" ]; then
    runuser -u "$RUN_USER" -- env \
        XDG_RUNTIME_DIR="/run/user/$RUN_UID" \
        DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$RUN_UID/bus" \
        systemctl --user try-restart wireplumber >/dev/null 2>&1 || true
fi

echo "== 3/4 systemd 单元 → $UNIT_DIR =="
for unit in edge_server.service power_monitor.service \
            edge_server_watchdog.service edge_server_watchdog.timer; do
    if [ -f "$UNIT_DIR/$unit" ]; then
        cp -a "$UNIT_DIR/$unit" "$UNIT_DIR/$unit.bak.$STAMP"
    fi
    install -m 0644 "$SRC_DIR/$unit" "$UNIT_DIR/$unit"
    sed -i 's/\r$//' "$UNIT_DIR/$unit"
done
systemctl daemon-reload

echo "== 4/4 去掉开机空等 =="
# 2 min 空等的元凶：cloud-init.service Before=sysinit.target 且
# After=systemd-networkd-wait-online，而 wpa_supplicant 排在 sysinit 之后，
# 只能靠 wait-online 超时打破环。禁掉 wait-online 后 sysinit 立刻完成。
systemctl disable --now systemd-networkd-wait-online.service 2>/dev/null || true
# 开机抢 CPU/IO 的每日升级
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer 2>/dev/null || true

systemctl enable --now power_monitor.service
systemctl enable --now edge_server_watchdog.timer
systemctl enable edge_server.service

if [ "$RESTART" -eq 1 ]; then
    systemctl restart edge_server.service
fi

cat <<EOF

完成。检查：
  systemctl list-timers edge_server_watchdog.timer      # 看门狗每 30s
  systemctl status power_monitor --no-pager             # 欠压记录器
  tail -n 20 /var/log/edge_server/power.log             # 欠压/掉电事件
  cat /var/lib/edge_server/power_state.json             # 最后心跳
  systemd-analyze critical-chain edge_server.service    # 开机链路

$( [ "$RESTART" -eq 1 ] || echo "提示：edge_server 正在用旧单元，执行 sudo systemctl restart edge_server 生效。" )
EOF
