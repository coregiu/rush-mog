# 机械臂 ESP32 控制器（众灵科技 3D 打印 6 自由度机械臂）

`software/arm_esp32` 是车载机械臂的**独立 ESP32 控制器固件**，不接入 STM32
`body_control`。ESP32 通过 I2C 驱动 PCA9685，再驱动 6 路 PWM 舵机
（j1~j5 关节 + 1 夹爪），并与树莓派 Edge Server 使用 **HTTP 长连接**通信。

```text
手机/PC ──HTTP──► 树莓派 Edge Server（:80）
                    │  /api/command -> arm.*、/arm/trajectory
                    │  互锁：STM32 轮速/运动状态 + ESP32 机械臂遥测
                    │
                    ├── HTTP 长连接（ESP32 主动 GET /api/arm/stream，NDJSON 命令流）
                    └── HTTP keep-alive（ESP32 POST /api/arm/telemetry 上报状态）
                              │
                        独立 ESP32 ──I2C──► PCA9685 ──PWM──► 6×舵机
```

## 1. 硬件接线

| 模块 | 引脚 | 接到 ESP32 | 说明 |
|---|---|---|---|
| ESP32-S3 DevKitC | 3V3 / GND | PCA9685 VCC / GND | 逻辑供电；也可用 5V（按模块规格） |
| ESP32-S3 DevKitC | GPIO8 | PCA9685 SDA | I2C 默认；经典 ESP32 用 GPIO21 |
| ESP32-S3 DevKitC | GPIO9 | PCA9685 SCL | I2C 默认；经典 ESP32 用 GPIO22 |
| PCA9685 | V+ | 6V/5A 独立 BEC + | **舵机电源，不要从 ESP32 3V3/5V 取大电流** |
| PCA9685 | 通道 0/3/4/7/8/11 | 舵机 1~6 | 依次对应 j1、j2、j3、j4、j5、夹爪 |
| 共地 | GND | ESP32 / PCA9685 / BEC / 树莓派 | 必须共地 |

- PCA9685 I2C 7 位地址 `0x40`（`ADDR` 全低）；模块自带上拉时可直接连线，
  线较长时在 SDA/SCL 到 3.3V 各加 4.7kΩ 上拉；
- 舵机供电 `V+` 与控制逻辑 `VCC` 分开走线，舵机地、ESP32 地、树莓派地单点汇合；
- 接线/改限位前先拆下舵盘或让机械臂空载，避免上电顶到结构件。

## 2. 配置与烧录（PlatformIO）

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
2. 选择开发板环境并编译烧录：

   ```bash
   cd software/arm_esp32
   pio run -e esp32-s3-devkitc-1 -t upload     # ESP32-S3 DevKitC（默认）
   pio run -e esp32dev -t upload               # 经典 ESP32 DevKit
   pio device monitor
   ```

3. 串口日志会打印 ESP32 获取的 IP、WiFi 连接、`/api/arm/stream` 连接状态和机械臂命令执行结果。

## 3. 与树莓派的 HTTP 长连接协议

### 3.1 命令长连接（ESP32 -> Edge，`GET /api/arm/stream`）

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
- 命令帧：
  - `Q` 回零（j1~j5=90°，夹爪=179° 闭合）
  - `R` 卸力（关闭 6 路 PWM，Edge 会锁定底盘）
  - `S` 保持当前位置并重新上力
  - `T` 夹爪张开（舵机 6 -> 120°）
  - `U` 夹爪闭合（舵机 6 -> 179°）
  - `W<j>,<angle>` 设置舵机 j=1..6（j1~j5 + 夹爪）角度 0~180（按限位钳位），例如 `W1,90`

### 3.2 遥测上报（ESP32 -> Edge，`POST /api/arm/telemetry`）

ESP32 约每 200ms 通过 HTTP keep-alive 连接向 Edge 上报：

```json
{"seq":12,"uptime_ms":54321,"ready":true,"busy":false,"relaxed":false,
 "rejected":0,"angles":[90,90,90,90,90,179],"cmd_rx":456,"firmware":"arm_esp32-1.0.0"}
```

- `ready`：PCA9685 已探测并初始化成功（未接线/掉线为 `false`）；
- `busy`：最近一次机械臂动作仍在 settle 窗口（按角度差 ×4ms/°估算，200~800ms）；
- `relaxed`：已卸力；Edge 在 `relaxed=true` 时禁止底盘行驶，直到收到 `S/Q/W` 等重新上力后的遥测；
- `angles`：6 路舵机目标角（度）；
- Edge 收到后更新 `/api/arm`、`/api/body` 的 `arm` 字段和 dashboard 机械臂面板，并以 10Hz 发布
  ROS `/arm/joint_states`（j1~j5 弧度、gripper 0~1）。

> 机械臂与小车互锁在 Edge 完成：Edge 读取 STM32 `$B` 轮速遥测与运动状态，小车行驶/车轮未停稳时
> 不会向命令流写 `cmd`，并拒绝 `arm.*` 请求；机械臂 `busy`/`relaxed` 时拒绝底盘运动。
> ESP32 自身不读取 STM32 串口，因此不要绕过 Edge 直接向 ESP32 注入命令流。

## 4. 上电与安全行为

- 上电后 ESP32 探测 PCA9685；未检测到时 `ready=false`，每 2s 自动重试，不阻塞联网；
- 检测成功后按初始角输出 PWM（j1~j5=90°，夹爪=179°闭合）；
- `W` 命令角度按 `ARM_*_MIN/MAX` 钳位；非法帧计入 `rejected`；
- 卸力后收到 `W/T/U/S/Q` 会先恢复全部通道 PWM 再动作/保持；
- 建议在 6V 舵机电源前加总开关/保险；机械臂调试时保持手边可断电。

## 5. 联调

```bash
# 树莓派 Edge Server 运行后，在 ESP32 串口看到：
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
