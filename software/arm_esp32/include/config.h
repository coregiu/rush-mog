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
#define ARM_FIRMWARE_VERSION "arm_esp32-1.0.0"

/* ======================= 时序参数 ======================= */
/* HTTP 长连接无命令时 Edge 每 2s 发 ping；超过该时间没收到任何数据则重连。 */
#define ARM_CMD_STREAM_TIMEOUT_MS 8000
#define ARM_RECONNECT_DELAY_MS 1000
#define ARM_HTTP_CONNECT_TIMEOUT_MS 3000
#define ARM_HTTP_RESPONSE_TIMEOUT_MS 2000
#define ARM_TELEMETRY_INTERVAL_MS 200
#define ARM_PCA_RETRY_INTERVAL_MS 2000

/* ======================= PCA9685 / 舵机 ======================= */
/* ESP32-S3-DevKitC-1 常用 I2C 引脚；经典 ESP32 默认使用 21/22。
 * 可按实际接线在 build_flags 中覆盖 ARM_I2C_SDA / ARM_I2C_SCL。 */
#if defined(CONFIG_IDF_TARGET_ESP32S3)
#ifndef ARM_I2C_SDA
#define ARM_I2C_SDA 8
#endif
#ifndef ARM_I2C_SCL
#define ARM_I2C_SCL 9
#endif
#else
#ifndef ARM_I2C_SDA
#define ARM_I2C_SDA 21
#endif
#ifndef ARM_I2C_SCL
#define ARM_I2C_SCL 22
#endif
#endif
#define ARM_I2C_FREQ 100000
#define ARM_PCA9685_ADDR 0x40

/* 众灵科技 3D 打印机械臂默认接线：PCA9685 通道 0/3/4/7/8/11 = j1..j5 + 夹爪。 */
#define ARM_SERVO_COUNT 6
#define ARM_SERVO_PWM_HZ 50.0f
#define ARM_SERVO_MIN_US 500UL
#define ARM_SERVO_MAX_US 2500UL
#define ARM_SERVO_PERIOD_US 20000UL

/* PCA9685 通道 0/3/4/7/8/11 对应舵机编号 1..6（W1,90 = 关节 j1 到 90°）。 */
#define ARM_CHANNEL_J1 0
#define ARM_CHANNEL_J2 3
#define ARM_CHANNEL_J3 4
#define ARM_CHANNEL_J4 7
#define ARM_CHANNEL_J5 8
#define ARM_CHANNEL_GRIPPER 11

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
