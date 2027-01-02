# 机械臂 ESP32 控制器（ 3D 打印 6 自由度机械臂 · 总线舵机）

`software/arm_esp32` 是车载机械臂的**独立 ESP32 控制器固件**，不接入 STM32
`body_control`。ESP32 通过 **UART 直接控制 ASCII 总线舵机**（不用 PCA9685），
驱动 6 个关节（j1~j5 + 1 夹爪），并与树莓派 Edge Server 使用 **HTTP 长连接**通信。

```text
手机/PC ──HTTP──► 树莓派 Edge Server（:80）
                    │  /api/command -> arm.*、/arm/trajectory
                    │  互锁：STM32 轮速/运动状态 + ESP32 机械臂遥测
                    │
                    ├── HTTP 长连接（ESP32 主动 GET /api/arm/stream，NDJSON 命令流）
                    └── HTTP keep-alive（ESP32 POST /api/arm/telemetry 上报状态）
                              │
                        独立 ESP32 ──UART 115200──► 总线舵机转接板（如 ZL-IS2）
                                                        │ 单线半双工总线
                                                  6×总线舵机（ID 0..5）
```

## 1. 硬件接线

总线舵机使用 **ASCII 串口协议（115200 8N1）**，舵机之间通过三线总线串接。
ESP32 的 UART 不能直接驱动单线半双工舵机总线，中间需要一块总线舵机转接板
（如 **ZL-IS2 24 路舵机控制器**，或支持 UART ↔ 单线总线转换的 TTL 总线板）。

| 模块 | 引脚 | 接到 ESP32 / 说明 |
|---|---|---|
| ESP32-S3 DevKitC | GPIO17 | 总线转接板 **RX**（UART TX）；经典 ESP32 同 GPIO17 |
| ESP32-S3 DevKitC | GPIO18 | 总线转接板 **TX**（UART RX）；经典 ESP32 用 GPIO16 |
| 共地 | GND | ESP32 / 总线转接板 / 舵机电源 / 树莓派必须共地 |
| 总线转接板 | 总线 S / + / − | 依次接 6 个总线舵机（ID 0~5，串接） |
| 舵机电源 | 独立 6~8.4V / 8A~10A | **不要从 ESP32 3V3/5V 取舵机大电流**；按舵机额定电压供电 |

- 转接板 TX 若为 5V TTL，进入 ESP32 RX 前必须加电平转换或分压到 3.3V；
- UART2 默认参数：`115200 8N1`，可修改 `include/config.h` 的
  `ARM_BUS_UART_TX` / `ARM_BUS_UART_RX` / `ARM_BUS_UART_PORT`；
- 舵机 ID 默认 **0~5 = j1~j5 + 夹爪**（与 `robot.yaml` 的 `servo: 1..6` 对应）；
  不同批次可通过调试软件修改 ID 后，在 `config.h` 修改 `ARM_SERVO_ID_*`；
- 首次上电/改限位前先**空载**调试，拆下舵盘或让机械臂离开结构件，确认方向后再装配；
- 舵机方向与逻辑角度相反时，修改 `ARM_BUS_INVERT_J1..J5 / ARM_BUS_INVERT_GRIPPER`。

## 2. 总线舵机协议（固件内部）

| 用途 | ESP32 -> 总线舵机 | 说明 |
|---|---|---|
| 定位 | `#<ID:3位>P<脉宽:4位>T<时间ms:4位>!` | 例：`#000P1500T0800!`；P=500~2500，T=0~9999 |
| 读取位置 | `#<ID>PRAD!` | 回包 `#<ID>P<脉宽:4位>!`，如 `#000P1500!` |
| 停止 | `#<ID>PDST!` | 停止当前定位动作，不自动重启 |
| 卸力 | `#<ID>PULK!` | 关闭该舵机扭力 |
| 恢复扭力 | `#<ID>PULR!` | 重新上力 |
| 设置模式 | `#<ID>PMOD<1..8>!` | M1/M2=270°定位，M3/M4=180°定位，依次顺时针/逆时针 |

固件默认行为：

- 上电后逐台 `#IDPRAD!` 探测（80ms 超时）；**6 台都回包才置 `ready=true`**，
  否则每 2s 自动重试；
- 探测成功后发送 `#IDPMOD3!` 切到 **M3（180° 定位）**，再将 6 个关节按初始角
  以 800ms 缓动到回零位置；逻辑角度 `0~180°` 线性映射到脉宽 `500~2500µs`：
  `pulse = 500 + angle * 2000 / 180`；
- 空闲时每 5s 轮流探测一台舵机，任一台无回包则 `ready=false` 并重新探测；
- 位置指令的 `T` 按角度差估算（`4ms/°`，钳位 `200~800ms`）；
- `W/T/U/Q` 下发定位指令；`R` 发送 `PDST` + `PULK` 并置 `relaxed=true`；
  `S` 发送 `PDST` + `PULR` 并回读实际位置后保持，`relaxed=false`；
- 如果舵机此前已在其他模式或需要 270° 行程，可改 `ARM_BUS_INIT_MODE`
  （0=不改模式）并同步调整 `config.h` / `robot.yaml` 的角度限位与映射说明。

## 3. 配置与烧录（PlatformIO）

1. 编辑 `include/config.h`（至少改以下三项）：

   ```cpp
   #define ARM_WIFI_SSID "你的WiFi名称"
   #define ARM_WIFI_PASSWORD "你的WiFi密码"
   #define ARM_PI_HOST "树莓派EdgeServer的IP"   // 例如 192.168.1.50
   ```

   - 树莓派和 ESP32 必须在同一局域网/热点；
   - 端口默认 `80`（`ARM_PI_PORT`），与 Edge Server 网页/API 共用；
   - 机械臂限位/初始角也在 `include/config.h`（`ARM_J*_MIN/MAX/INIT`、`ARM_GRIPPER_*`），
     需与 `software/edge_server/edge_server/config/robot.yaml` 的 `arm.joints` 保持一致；
   - 总线 UART 引脚、舵机 ID、方向、模式见 `config.h` 的 `ARM_BUS_*` / `ARM_SERVO_ID_*`；
2. 选择开发板环境并编译烧录：

   ```bash
   cd software/arm_esp32
   pio run -e esp32-s3-devkitc-1 -t upload     # ESP32-S3 DevKitC（默认）
   pio run -e esp32dev -t upload               # 经典 ESP32 DevKit
   pio device monitor
   ```

3. 串口日志会打印 ESP32 IP、WiFi 连接、总线 UART/舵机 ID、`/api/arm/stream`
   连接状态、舵机探测/就绪和机械臂命令执行结果。

## 4. 与树莓派的 HTTP 长连接协议

### 4.1 命令长连接（ESP32 -> Edge，`GET /api/arm/stream`）

ESP32 作为 HTTP 客户端主动连接 Edge Server，响应为 `application/x-ndjson`
长连接（无 `Content-Length`，由连接关闭界定），每行一个 JSON：

```json
{"type": "hello", "protocol": 1, "controller": "esp32", "heartbeat_ms": 2000, "telemetry_interval_ms": 200, ...}
{"type": "cmd", "seq": 1, "cmd": "W1,90", "ts_ms": 1770000000000}
{"type": "ping", "ts_ms": 1770000002000}
```

- Edge 只有在机械臂命令通过底盘互锁校验后才把 `cmd` 写入该连接；
- 无命令时 Edge 每 `arm.stream_heartbeat_sec`（默认 2s）发送 `ping`；
- ESP32 超过 `ARM_CMD_STREAM_TIMEOUT_MS`（8s）未收到任何数据，或 TCP 断开，会关闭并自动重连；
- 连接断开时 Edge 清空待发命令队列并拒绝新的机械臂操作，避免断线重连后执行旧命令；
- 命令帧（Edge 内部协议，保持不变，由 ESP32 翻译为总线 ASCII 指令）：
  - `Q` 回零（j1~j5=90°，夹爪=179° 闭合）
  - `R` 卸力（停止并 `PULK`，Edge 会锁定底盘）
  - `S` 停止/保持当前位置（`PDST` + `PULR`，回读位置）
  - `T` 夹爪张开（舵机 6 -> 120°）
  - `U` 夹爪闭合（舵机 6 -> 179°）
  - `W<j>,<angle>` 设置舵机 j=1..6（j1~j5 + 夹爪）角度 0~180（按限位钳位），例如 `W1,90`

### 4.2 遥测上报（ESP32 -> Edge，`POST /api/arm/telemetry`）

ESP32 约每 200ms 通过 HTTP keep-alive 连接向 Edge 上报：

```json
{"seq":12,"uptime_ms":54321,"ready":true,"busy":false,"relaxed":false,
 "rejected":0,"angles":[90,90,90,90,90,179],"cmd_rx":456,"firmware":"arm_esp32-1.1.0-bus"}
```

- `ready`：6 台总线舵机均已通过 `PRAD` 探测且总线初始化成功（任一未响应为 `false`）；
- `busy`：最近一次机械臂动作仍在缓动窗口（按角度差 ×4ms/°，200~800ms + 80ms 余量）；
- `relaxed`：已卸力；Edge 在 `relaxed=true` 时禁止底盘行驶，直到收到 `S/Q/W/T/U` 重新上力后的遥测；
- `angles`：6 个关节逻辑角度（度）；
- Edge 收到后更新 `/api/arm`、`/api/body` 的 `arm` 字段和 dashboard 机械臂面板，并以 10Hz 发布
  ROS `/arm/joint_states`（j1~j5 弧度、gripper 0~1）。

> 机械臂与小车互锁在 Edge 完成：Edge 读取 STM32 `$B` 轮速遥测与运动状态，小车行驶/车轮未停稳时
> 不会向命令流写 `cmd`，并拒绝 `arm.*` 请求；机械臂 `busy`/`relaxed` 时拒绝底盘运动。
> ESP32 自身不读取 STM32 串口，因此不要绕过 Edge 直接向 ESP32 注入命令流。

## 5. 上电与安全行为

- 上电后 ESP32 探测 6 台总线舵机；未全部响应时 `ready=false`，每 2s 重试，不阻塞联网；
- 检测成功后切 M3 模式并按初始角回零（j1~j5=90°，夹爪=179°闭合）；
- `W` 命令角度按 `ARM_*_MIN/MAX` 钳位；非法帧计入 `rejected`；
- 卸力后收到 `W/T/U/S/Q` 会先恢复全部舵机扭力再动作/保持；
- 总线转接板与舵机使用独立大电流电源，加总开关/保险；调试时保持手边可断电；
- 不要同时用电脑 USB 转总线工具和 ESP32 占用同一条舵机总线，避免总线冲突。

## 6. 联调

```bash
# 树莓派 Edge Server 运行后，在 ESP32 串口看到：
#   bus servo: UART2 TX=GPIO17 RX=GPIO18 baud=115200 ids=0..5
#   WiFi connected ... / arm stream connected: 192.168.x.x:80/api/arm/stream

# 查看机械臂状态（应在数秒内 online=true、transport_connected=true、ready=true）
curl -s http://<EdgeIP>/api/arm | python3 -m json.tool

# 手动操作（仅在小车停稳时允许）
curl -s -X POST http://<EdgeIP>/api/command -H 'Content-Type: application/json' \
  -d '{"command":"arm.joint","args":{"joint":"j1","angle":60}}'
curl -s -X POST http://<EdgeIP>/api/command -H 'Content-Type: application/json' \
  -d '{"command":"arm.gripper","args":{"action":"open"}}'
```

也可在 Edge dashboard 的「车载机械臂」面板直接拖动滑块/点击回零、夹爪、保持、卸力。
