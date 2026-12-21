-- RUSH-MOG: keep the Bluetooth A2DP sink alive so the first TTS word
-- is not lost while the codec/amp wakes up.
if bluez_monitor and bluez_monitor.rules then
  table.insert(bluez_monitor.rules, {
    matches = {
      { { "node.name", "matches", "bluez_output.*" } },
    },
    apply_properties = {
      ["session.suspend-timeout-seconds"] = 0,
      ["node.pause-on-idle"] = false,
    },
  })
end
