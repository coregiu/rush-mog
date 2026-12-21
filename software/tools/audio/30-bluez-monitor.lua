-- RUSH-MOG: 无头机器人上让 BlueZ 音频监控始终激活，不依赖 SSH/logind 会话。
--
-- 背景：Ubuntu 22.04 自带的 WirePlumber 0.4.8 会在 bluez_monitor.enable() 里
-- 加载 logind 插件；scripts/monitors/bluez.lua 只有在 logind seat 状态为
-- "active" 时才创建 BlueZ monitor、向 bluetoothd 注册 A2DP MediaEndpoint。
-- 树莓派没有图形会话，平时没有 active session，于是：
--   - A2DP endpoint 未注册，bluetoothctl connect 报
--     br-connection-profile-unavailable，dashboard 永远连不上音箱；
--   - 一旦 SSH 登录，logind 变为 active，endpoint 注册、音箱立刻连上；
--   - 退出 SSH，logind 变回 inactive，endpoint 被注销，音箱又断开。
--
-- 修复：用同名文件覆盖 /usr/share/wireplumber/bluetooth.lua.d/30-bluez-monitor.lua，
-- 保留 monitor 但不再加载 logind 插件，BlueZ 音频监控在无登录会话时也常驻。
-- 安装到 ~/.config/wireplumber/bluetooth.lua.d/30-bluez-monitor.lua 后重启
-- 用户级 wireplumber 生效。
bluez_monitor = {}
bluez_monitor.properties = {}
bluez_monitor.rules = {}

function bluez_monitor.enable()
  load_monitor("bluez", {
    properties = bluez_monitor.properties,
    rules = bluez_monitor.rules,
  })
end
