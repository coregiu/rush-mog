#ifndef ARM_ESP32_CONFIG_H
#define ARM_ESP32_CONFIG_H

#include <Arduino.h>

/* ======================= 网络配置（部署前必改） ======================= */
#ifndef ARM_WIFI_SSID
#define ARM_WIFI_SSID "YOUR_WIFI_SSID"
#endif
#ifndef ARM_WIFI_PASSWORD
#define ARM_WIFI_PASSWORD "YOUR_WIFI_PASSWORD"
#endif

/* 树莓派 Edge Server 地址（与 ESP32 在同一局域网/热点）。 */
#ifndef ARM_PI_HOST
#define ARM_PI_HOST "192.168.1.100"
#endif
#ifndef ARM_PI_PORT
#define ARM_PI_PORT 80
#endif

#define ARM_COMMAND_STREAM_PATH "/api/arm/stream"
#define ARM_TELEMETRY_PATH "/api/arm/telemetry"
#define ARM_PROTOCOL_VERSION 1
#define ARM_FIRMWARE_VERSION "arm_esp32-1.1.0-bus"

/* ======================= 时序参数 ======================= */
/* HTTP 长连接无命令时 Edge 每 2s 发 ping；超过该时间没收到任何数据则重连。 */
#define ARM_CMD_STREAM_TIMEOUT_MS 8000
#define ARM_RECONNECT_DELAY_MS 1000
#define ARM_HTTP_CONNECT_TIMEOUT_MS 3000
#define ARM_HTTP_RESPONSE_TIMEOUT_MS 2000
#define ARM_TELEMETRY_INTERVAL_MS 200

/* ======================= 总线舵机 / UART ======================= */
/*
 * 总线舵机使用 115200 8N1 ASCII 协议（#IDPxxxxTyyyy!）。
 * ESP32 通过 UART TX/RX 连接总线舵机转接板（如 ZL-IS2）的 RX/TX：
 *   ESP32 TX -> 转接板 RX；ESP32 RX <- 转接板 TX；GND 必须共地。
 * 转接板把 UART 转成舵机单线半双工总线；若转接板 TX 为 5V TTL，
 * 进入 ESP32 RX 前必须电平转换/分压到 3.3V。
 *
 * 默认引脚：ESP32-S3 GPIO17=TX / GPIO18=RX；经典 ESP32 GPIO17=TX / GPIO16=RX。
 * 可在 build_flags 中覆盖 ARM_BUS_UART_TX / ARM_BUS_UART_RX / ARM_BUS_UART_PORT。
 */
#if defined(CONFIG_IDF_TARGET_ESP32S3)
#ifndef ARM_BUS_UART_TX
#define ARM_BUS_UART_TX 17
#endif
#ifndef ARM_BUS_UART_RX
#define ARM_BUS_UART_RX 18
#endif
#else
#ifndef ARM_BUS_UART_TX
#define ARM_BUS_UART_TX 17
#endif
#ifndef ARM_BUS_UART_RX
#define ARM_BUS_UART_RX 16
#endif
#endif
#ifndef ARM_BUS_UART_PORT
#define ARM_BUS_UART_PORT 2
#endif
#define ARM_BUS_BAUD 115200
#define ARM_BUS_BOOT_DELAY_MS 30
#define ARM_BUS_CMD_GAP_MS 3
#define ARM_BUS_MODE_SETTLE_MS 25
#define ARM_BUS_PROBE_TIMEOUT_MS 80
#define ARM_BUS_PROBE_RETRY_MS 2000
#define ARM_BUS_HEALTH_INTERVAL_MS 5000
#define ARM_BUS_MAX_MOVE_TIME_MS 9999
#define ARM_BUS_MOVE_MARGIN_MS 80

/* 舵机 ID 默认按 6 自由度整机：0~4 = j1~j5，5 = 夹爪。
 * 若你的舵机 ID 不同，可在这里修改（顺序必须与关节顺序一致）。 */
#define ARM_SERVO_ID_J1 0
#define ARM_SERVO_ID_J2 1
#define ARM_SERVO_ID_J3 2
#define ARM_SERVO_ID_J4 3
#define ARM_SERVO_ID_J5 4
#define ARM_SERVO_ID_GRIPPER 5

/* P 脉宽范围与定位模式：M3=180° 定位（M1/M2 为 270°，M3/M4 为 180°）。
 * 若舵机已配置成其他模式，可把 ARM_BUS_INIT_MODE 改成对应模式（1~8），
 * 或设为 0 表示上电不改模式；此时请确保模式与 0~180°→500~2500 映射匹配。 */
#define ARM_BUS_PULSE_MIN 500
#define ARM_BUS_PULSE_MAX 2500
#define ARM_BUS_INIT_MODE 3

/* 单关节方向修正：0=逻辑角度增大时脉宽增大，1=反向；按实机装向调整。 */
#define ARM_BUS_INVERT_J1 0
#define ARM_BUS_INVERT_J2 0
#define ARM_BUS_INVERT_J3 0
#define ARM_BUS_INVERT_J4 0
#define ARM_BUS_INVERT_J5 0
#define ARM_BUS_INVERT_GRIPPER 0

/* 上电回零/恢复扭力后回到目标角的时间。 */
#define ARM_BUS_INIT_TIME_MS 800

/*  3D 打印机械臂 6 自由度（j1..j5 + 夹爪）。 */
#define ARM_SERVO_COUNT 6

/* 默认限位/初始角（度），与 edge_server/config/robot.yaml 的 arm.joints 保持一致。
 * 首次上电前务必空载校准，避免顶到结构件；不同批次拼装可改这里后重新烧录。 */
#define ARM_J1_MIN 0
#define ARM_J1_MAX 180
#define ARM_J1_INIT 90

#define ARM_J2_MIN 20
#define ARM_J2_MAX 160
#define ARM_J2_INIT 90

#define ARM_J3_MIN 0
#define ARM_J3_MAX 180
#define ARM_J3_INIT 90

#define ARM_J4_MIN 0
#define ARM_J4_MAX 180
#define ARM_J4_INIT 90

#define ARM_J5_MIN 0
#define ARM_J5_MAX 180
#define ARM_J5_INIT 90

#define ARM_GRIPPER_MIN 120
#define ARM_GRIPPER_MAX 179
#define ARM_GRIPPER_INIT 179
#define ARM_GRIPPER_OPEN 120
#define ARM_GRIPPER_CLOSE 179

/* 机械臂动作 settle 估计（与 Edge arm.settle_sec 对齐）：约 4ms/度，200~800ms。 */
#define ARM_SETTLE_MS_PER_DEG 4
#define ARM_SETTLE_MIN_MS 200
#define ARM_SETTLE_MAX_MS 800

#endif /* ARM_ESP32_CONFIG_H */
