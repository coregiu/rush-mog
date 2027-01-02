# RUSH-MOG 硬件架构与 SLAM/导航方案

> 适用目标：室内 10–30 m²、地面平整、光照可控；从“能遥控/语音/视觉演示”
> 升级到“能稳定 SLAM 建图、自主导航、语音找物”。
>
> 本文是硬件总体架构、BOM、接线、电源、安全、标定和改造顺序的**唯一入口**。
> 软件侧见 [`software/README.md`](../software/README.md)、
> [`software/edge_server/README.md`](../software/edge_server/README.md)。

![](integrate_archetecture.png)

---

## 0. 目标架构总览

**一句话目标架构**：

```text
树莓派 4B（Edge + ROS 2）
  + D6 2D 激光（UART4）
  + 四路轮式编码器（STM32 PA0~PA7）
  + ICM-45686 IMU（Pi I2C1）
  + Astra Pro 深度相机（USB）
  + 5V/5A 独立电源 + 四路独立电机驱动 + 硬件急停
  → slam_toolbox / AMCL / Nav2 / 目标搜索 / 数字孪生
```

### 0.1 目标能力拆解

| 能力 | 需要的输入 | 需要的执行/输出 | 关键硬件 |
|---|---|---|---|
| SLAM 建图 | 2D 激光 + 轮速/IMU 里程计 | 地图（OccupancyGrid）、TF | 激光雷达、编码器、IMU、Linux 计算平台 |
| 自主定位 | 激光 + 地图 + 里程计 + IMU | `map→odom→base_link` | AMCL、robot_localization、ICM-45686 |
| 自主导航 | 地图、定位、障碍物 | `/cmd_vel`、电机闭环 | Nav2 或内置直航、四轮独立驱动、编码器 |
| 目标搜索 | 相机、激光、地图、定位 | 目标位姿、接近点 | 相机、激光、目标检测、导航 |
| 安全 | 障碍、电量、急停、定位健康 | 急停/回零 | 急停按钮、电压检测、看门狗 |

目标场景是**室内平整地面**；室外、多楼层、动态人群需要更高的感知和安全冗余，
不在当前目标范围内。

### 0.2 当前状态与缺口

**2D SLAM 的三个必要件已经选型/到位**：

- D6 2D 激光雷达（Pi UART4）；
- 4 路轮式编码器（STM32 PA0~PA7，EXTI 四倍频，USART3 上报 Pi）；
- ICM-45686（Pi I2C1）。

理论上接完线、标定完就能跑 `slam_toolbox`。但要“稳定建图 + 导航”，
按优先级还有这些缺口：

| 优先级 | 缺口 | 为什么卡 SLAM | 处理 |
|---|---|---|---|
| **P0** | 5V 只有 3A | Pi 4B 峰值 1.5A + 相机 ~0.7A + 激光 ~0.6A，建图中可能掉电重启 | 换 **5V/5A UBEC**，Pi 单独一路 |
| **P0** | L298N 只有 2 路使能 | 四轮不能独立调速，麦轮全向/轮速闭环做不准，`/odom` 漂移大 | 换 **TB6612FNG×2 / DRV8871×4 / BTS7960×2** |
| **P0** | 编码器电平未处理 | JGB37-520 编码器多为 5V 推挽，PA0~PA7 非 5V 容忍 | 3.3V 供电或分压/电平转换 |
| **P0** | 无硬件急停/保险丝 | 建图时人在车后，Wi-Fi/节点挂了只能拔电 | 常闭急停 + 保险丝 + 总开关 |
| **P1** | 激光/IMU/相机无刚性支架 | TF 标不准，IMU 振动导致 yaw 跳变 | 3D 打印/铝板支架，IMU 加减震柱 |
| **P1** | 无电量检测 | 建图/导航途中掉电无预警 | INA226/INA219（I2C） |
| **P1** | 悬崖传感器仅 2 路 | 激光盲区/桌沿保护不够 | 补到 2~3 路，或二极管 OR 后接一个 GPIO |
| **P2** | PCB 未布线、无散热/高耐久存储 | 目前只能面包板/杜邦线；长时间建图不稳 | 先修原理图，再投板；加风扇/高耐久 SD 或 SSD |

> 已解决（2026-11-14）：USART3 从 9600 提升到 **115200**，固件
> `BODY_UART_BAUD_RATE` 与 `edge_server/config/robot.yaml` 的 `base.baud`
> 已同步。原 37~48 字符/50ms 的遥测在 9600 下占 77%~100% 带宽，
> 现在一帧约 4~5ms。

**原理图现状**：2026-11-13 刷新版已摆齐主要器件，但只画通了
`STM32 → L298N → 电机`；Pi 排针、IMU、4 路编码器、LM393、喇叭等仍有悬空，
且 12V 接到了 L298N 的 `Vss(9)`，投板前必须核对（详见 §5）。

### 0.3 目标拓扑

```text
                          Wi-Fi 5GHz / 有线
                                  │
┌─────────────────────────────────▼─────────────────────────────────┐
│ 树莓派 4B（Ubuntu 22.04 + ROS2 Humble + edge_server）              │
│  UART3 GPIO4/5  ── 115200 8N1 ─── STM32 USART3 (PB10/PB11)        │
│  UART4 GPIO8/9  ── TTL UART ───── D6 激光雷达（5V 独立供电）        │
│  I2C1  GPIO2/3  ── 3.3V I2C ───── ICM-45686（0x68）               │
│  STM32 PB3/PB4  ◄── LM393 悬崖输出（状态随 $B 上报）               │
│  USB3           ◄── Astra Pro 深度相机                            │
│  蓝牙           ──► NewMine / AM510 音箱/麦克风（二选一）         │
└───────────────┬───────────────────────────────────────────────────┘
                │ UART3（ASCII 命令 + $B 遥测）
┌───────────────▼───────────────────────────────────────────────────┐
│ STM32F103C8T6（body_control，FreeRTOS）                            │
│  PA0~PA7   ◄── 4 路编码器 A/B（EXTI 四倍频）                       │
│  PA8~PA11  ──► L298N IN1~IN4（左前/左后）                          │
│  PB12~PB15 ──► L298N IN5~IN8（右前/右后）                          │
│  PB0/PB1   ──► L298N ENA+EnB / EnC+EnD（TIM3_CH3/CH4，左右两组）    │
│  PC13      ──► 调试 LED                                           │
│  PA13/PA14 ──  SWD 下载调试（不能当 IO）                            │
└───────────────┬───────────────────────────────────────────────────┘
                │
┌───────────────▼───────────────────────────────────────────────────┐
│ 电源：12V 电池 → 保险丝/总开关/急停 → 电机 12V                      │
│                    └→ 5V/5A UBEC → Pi / D6 / 相机                  │
│                    └→ 3.3V 1A  → IMU / 编码器上拉（若需要）         │
│ 要求：Pi、STM32、激光、IMU、电机驱动 单点共地                       │
└───────────────────────────────────────────────────────────────────┘
```

---

## 1. BOM 与采购清单

### 1.1 整车 BOM

| 模块 | 选型 | 状态 | 价格（元） |
|---|---|---|---|
| 机载计算机 | **树莓派 4B**，跑 Ubuntu 22.04 + ROS 2 Humble + Edge Server | 已有 | 500 |
| 控制单板 | **STM32F103C8T6**，FreeRTOS，电机/编码器/串口 | 已有 | 15 |
| 2D 激光雷达 | **D6**（最终采用）；LD19/LD06/RPLIDAR A1 均可替代 | 已选型 | 300 |
| 深度相机 | **Astra Pro** RGB-D，USB 接 Pi | 已有 | 139 |
| 陀螺仪 | **ICM-45686** 6 轴 IMU，I2C1 | 已选型 | 70 |
| 悬崖/防跌落 | TCRT5000 + LM393 ×2，接 STM32 PB3/PB4 | 已选型 | 20 |
| 底盘/电机 | 金属底盘 + **JGB37-520 ×4**（霍尔编码器）+ 125mm 麦克纳姆轮 | 已有 | 350 |
| 电机驱动 | **L298N 四驱板**（当前；目标升级四路独立驱动） | 已有 | 28 |
| 电源及转换 | 12V 3600mAh + 12V→5V 3A / 3.3V 1A + LM2596 | 已有 | 50 |
| 音箱/麦克风 | **NewMine**（默认）或 **HONOR AM510**，二选一，蓝牙连接 | 可选 | 50–99 |
| 机械臂 |  3D 打印 6 自由度机械臂 + 独立 ESP32 +  ASCII 总线舵机（6 路，经总线转接板） | 已有 | — |

> 整车 BOM 约 ¥1500 量级；从现有车到“可稳定 SLAM”的增量 P0 约
> **¥200–400**（电源、电平、急停、支架），换四路驱动另加 **¥40–120**。

### 1.2 目标增量采购

| 优先级 | 物料 | 建议型号 | 数量 | 价格 | 备注 |
|---|---|---|---|---|---|
| P0 | 5V/5A UBEC | 5V 5A 降压模块（带使能/欠压保护） | 1 | ¥30–60 | Pi + 激光 + 相机 |
| P0 | 4 路电机驱动 | TB6612FNG×2 / DRV8871×4 / BTS7960×2 | 1 套 | ¥40–120 | 4 路独立 PWM |
| P0 | 电平转换/分压 | 8 路双向电平转换板或电阻分压 | 1 | ¥10–20 | 编码器 5V→3.3V |
| P0 | 急停按钮 | 常闭，10A | 1 | ¥10–25 | 切电机使能/12V |
| P0 | 保险丝座 + 保险丝 | 15–20A | 1 套 | ¥10–20 | 电池入口 |
| P1 | INA226 模块 | I2C 0.1Ω 分流 | 1 | ¥15–30 | `/battery_state` |
| P1 | 支架 | 激光/IMU/相机 3D 打印/铝板 | 1 套 | ¥30–80 | 刚性、可复现 |
| P2 | 散热 | Pi 4 风扇/散热片 | 1 | ¥15–40 | 长时间建图 |
| P2 | 存储 | 64GB 高耐久 SD 或 SSD | 1 | ¥50–150 | 地图/rosbag |
| P2 | 可选 | 碰撞开关、第二/三路悬崖、5GHz AP、USB 声卡、备用 IMU、UPS | — | — | 按需 |

---

## 2. 接口、电平与树莓派配置

### 2.1 关键接线总表

| 信号 | 树莓派 | 对方 | 电平/方向 | 备注 |
|---|---|---|---|---|
| STM32 串口 | UART3 GPIO4 (TX) / GPIO5 (RX) | STM32 PB11 (RX) / PB10 (TX) | 3.3V TTL，交叉 | **115200 8N1** |
| 激光雷达 | UART4 GPIO8 (TX) / GPIO9 (RX) | D6 RX / TX | 3.3V TTL，交叉 | 5V 独立供电，共地 |
| IMU | I2C1 GPIO2 (SDA) / GPIO3 (SCL) | ICM-45686 SDA/SCL | 3.3V，0x68 | 4.7k 上拉，线尽量短 |
| 悬崖 | STM32 PB3/PB4 | LM393 OUT | 3.3V 输入 | 10ms 采样/30ms 消抖；`$B` 第 9 字段 |
| 深度相机 | USB3 | Astra Pro | USB 2.0 设备 | 不经 Hub，避免带宽/供电问题 |
| 音箱/麦克风 | 蓝牙 | NewMine / AM510 | — | A2DP 外放 + HFP 录音 |

### 2.2 电平与接地

- **GPIO4/5/8/9/2/3 全部是 3.3V**，不能接 5V 信号；D6/IMU 若为 5V 供电模块，
  先确认 UART/I2C 输出电平，必要时加电平转换。
- STM32 PB10/PB11 是 5V 容忍，接 Pi 3.3V 没问题，但**必须共地**，否则串口随机丢字节。
- **PA0~PA7 不是 5V 容忍**；JGB37-520 编码器需 3.3V 供电或分压/电平转换。
- 激光、电机、Pi 的地单点汇合；电机 PWM 大电流地不要穿过 Pi 的地线。
- 串口线建议串 100~330Ω 限流电阻，长线用双绞/屏蔽。

### 2.3 树莓派系统配置

```ini
# /boot/firmware/config.txt（Pi 4）
dtoverlay=uart3          # GPIO4/5，给 STM32
dtoverlay=uart4          # GPIO8/9，给 D6 激光
# enable_uart=1 只在使用 GPIO14/15 主串口时才需要，这里可不加
# 注意：GPIO8=SPI0 CE0、GPIO9=SPI0 MISO，确认没有开 spi；GPIO4 默认 1-Wire，确认没开 w1-gpio
```

```bash
# 设备名以实际为准（Pi 4 通常是 ttyAMA2 / ttyAMA3）
ls -l /dev/ttyAMA* /dev/serial*

# 关掉串口控制台（只有用 GPIO14/15 主 UART 时才需要）
sudo systemctl disable --now serial-getty@ttyAMA0.service

# 固定设备名
# /etc/udev/rules.d/99-rush-mog.rules
KERNEL=="ttyAMA2", SYMLINK+="rush_base"
KERNEL=="ttyAMA3", SYMLINK+="rush_lidar"

sudo udevadm control --reload-rules && sudo udevadm trigger
sudo usermod -aG dialout $USER   # 重新登录生效
```

### 2.4 edge_server 配置同步

| 文件/字段 | 现在 | 目标 |
|---|---|---|
| `edge_server/config/robot.yaml` → `base.port` | `/dev/ttyUSB0` | `/dev/rush_base`（UART3） |
| `base.baud` | 9600 | **115200**（已同步） |
| `imu.enabled` | true | 接 Pi I2C1；未接时节点每 2s 重试 |
| `imu.i2c_bus` / `address` | 1 / 0x68 | SA0 接地 0x68；接 3.3V 为 0x69 |
| `perception.camera.fx/fy/cx/cy` | 0 | 棋盘格标定后填入 |
| `navigation.direct.holonomic` | true | 换四路独立驱动前先设 **false**（L298N 两路使能做不了真全向） |

启动：

```bash
# 实车由 systemd 启动 edge_server / autonomy / 相机 / 雷达服务（见 docs/DEPLOY.md）
# IMU 配置在 robot.yaml 的 imu.*；单独验证驱动可直接运行：
ros2 run edge_server imu_node --ros-args \
  -p config_file:=/opt/edge_server/config/deploy.yaml
```

---

## 3. 模块说明

### 3.1 树莓派 4B

<img src="modules/raspberry.jpg" width="500" alt="Raspberry Pi 4B">

树莓派 4B 是机载 ROS 2 / Edge Server 计算平台：

- 接 D6 激光、Astra Pro、ICM-45686、悬崖（经 STM32）、蓝牙音箱/麦克风；
- 通过 UART3 与 STM32 通信；
- 跑 Edge 网页/API/MJPEG、EKF、slam_toolbox、Nav2、目标搜索和健康监控。

> 计算平台说明：Wi-Fi/网页/底盘串口与
> ROS2/slam_toolbox/Nav2 全部由树莓派 Edge Server 承担。

### 3.2 STM32 控制板

<img src="modules/stm32f103c8t6.jpg" width="500" alt="STM32F103C8T6">

STM32F103C8T6 作为底盘的实时控制单元（**只负责小车，不控制机械臂**）：

- 接收网页/ROS/语音下发的 ASCII 命令，驱动 L298N；
- 采集四路编码器并回传 `$B` 遥测；
- 处理悬崖传感器并执行停车/后退保护；
- 机械臂由独立 ESP32 通过 UART 控制 ASCII 总线舵机，ESP32 与树莓派通过 HTTP 长连接通信；
  行驶/停稳状态由 Edge Server 根据 STM32 轮速遥测与 ESP32 机械臂遥测统一互锁。

IO 分配（以 `software/body_control` 固件为准）：

| GPIO | 对接口 | 作用 | 备注 |
|---|---|---|---|
| PA11 | 电机驱动 IN1 | 左前电机控制 1 | 与 USB D- 复用 |
| PA10 | 电机驱动 IN2 | 左前电机控制 2 | 与 USART1 RX 复用 |
| PA9 | 电机驱动 IN3 | 左后电机控制 1 | 与 USART1 TX 复用 |
| PA8 | 电机驱动 IN4 | 左后电机控制 2 | TIM1_CH1 |
| PB15 | 电机驱动 IN5 | 右前电机控制 1 | |
| PB14 | 电机驱动 IN6 | 右前电机控制 2 | |
| PB13 | 电机驱动 IN7 | 右后电机控制 1 | |
| PB12 | 电机驱动 IN8 | 右后电机控制 2 | |
| PB0 | 左侧电机使能 | TIM3_CH3 PWM | 与 PB1 一起被 L298N 两路使能限制 |
| PB1 | 右侧电机使能 | TIM3_CH4 PWM | |
| PB10 | UART3 TX → Pi GPIO5 | Edge Server 底盘串口 | 115200 |
| PB11 | UART3 RX ← Pi GPIO4 | Edge Server 底盘串口 | 115200 |
| PA0/PA1 | 左前编码器 A/B | 速度/位置 | EXTI |
| PA2/PA3 | 右前编码器 A/B | 速度/位置 | EXTI |
| PA4/PA5 | 左后编码器 A/B | 速度/位置 | EXTI |
| PA6/PA7 | 右后编码器 A/B | 速度/位置 | EXTI |
| PB3 | 左前悬崖 DO | 防跌落 | 3.3V 输入 |
| PB4 | 右前悬崖 DO | 防跌落 | 3.3V 输入 |
| PA13/PA14 | SWD | 下载/调试 | 不能当普通 IO |

> 资源余量：当前固件 Flash 约 17.5KB/64KB、RAM 约 18.0KB/20KB（约 88%）。
> 后续加功能建议升级 F103RCT6/F411，或精简缓冲区。

### 3.3 D6 2D 激光雷达

<img src="modules/ridar.png" width="260" alt="D6 LiDAR">

| 项 | 要求 |
|---|---|
| 接口 | TTL UART，接 Pi USB-TTL（主）/UART4 GPIO8/9（备） |
| 电平 | 3.3V TTL；5V TTL 模块必须加电平转换 |
| 波特率 | COIN-D6 **230400**（CSPC AA55 协议）；LD19/LD06 常用 230400，以说明书为准 |
| 供电 | 5V 独立一路；启动电流可达 1A 以上，**不要从 Pi 5V 排针取电** |
| 数据 | 360°，≥10Hz，建图建议量程 ≥12m |

驱动与验收：

- `edge_server/ros_nodes/lidar_node.py` 支持 COIN-D6/CSPC（`AA 55` 变长帧、230400、启动命令
  `AA 55 F0 0F`）与 LD19/LD06 47 字节协议（`0x54 0x2C`、CRC-8 0x4D），发布 `/scan`，frame_id `laser_link`；
- COIN-D6 安装朝向：原始 0° 指向**单个安装耳**（与 4pin 接线口相反），原始角度顺时针；
  当前接线口在车右侧 → 单个安装耳/0° 朝车左侧 → `reverse_angle: true` + `angle_offset_deg: 90.0`
  （`scan = 90 - raw`，raw 90°=车头 → ROS 0°）；安装方向变化时按此公式改 `robot.yaml`；
- 可选发布 `base_link → laser_link` 静态 TF（`lidar.publish_tf`）；
- 断线自动重连，`/lidar/status` 1Hz 输出包数/CRC/扫描状态；
- 实车由 `rush-mog-lidar.service` 启动 `lidar.launch.py`；配置在
  `edge_server/config/robot.yaml` 的 `lidar.*`。

安装与 TF：

- 高度 15~25cm，360° 无遮挡；机械臂/相机支架不要挡扫描面；
- 激光平面尽量低，能看到桌腿/墙脚，但不能被麦轮/底盘挡住；
- `base_link → laser_link` 的 x/y/z/yaw 按实测填写，误差 1cm/1° 都会让建图重影。

验收：

```bash
ros2 topic hz /scan          # ≈10Hz
ros2 run tf2_ros tf2_echo base_link laser_link
# rviz2 里 LaserScan 应 360° 完整、无固定盲区
```

### 3.4 Astra Pro 深度相机

<img src="modules/camera.png" width="500" alt="Astra Pro">

- **2D SLAM 建图不需要深度相机**：激光 + 编码器 + IMU 足够；
- 深度相机用于目标接近/抓取（`target_detector_node` 的 depth 分支）和低矮障碍补盲；
- Pi 4B 不建议跑全分辨率 RGB-D SLAM；需要时降到 320×240 / 5Hz；
- Astra Pro 是 USB 2.0 设备，优先插 Pi 4 的 USB 3.0 口（兼容 2.0，供电更足），不要经 Hub；
- 驱动以实际能出 `/camera/color/image_raw`、`/camera/depth/image_raw` 为准；
  初代 Astra Pro 常用 legacy `astra_camera`，新环境也可用 `orbbec_camera`，
  见 `software/edge_server/launch/astra.launch.py`；
- 标定：RGB 内参棋盘格 → `perception.camera.fx/fy/cx/cy`；深度-彩色外参用厂家工具
  或 `camera_calibration`；`base_link → camera_link` 含俯仰角。

### 3.5 ICM-45686 六轴 IMU

<img src="modules/icm45686.png" width="500" alt="ICM-45686">

| 项 | 值 |
|---|---|
| 总线 | Pi I2C1：GPIO2 (SDA) / GPIO3 (SCL) |
| 地址 | SA0 接地 `0x68`；接 3.3V 为 `0x69` |
| 供电 | 3.3V，与 Pi 共地 |
| 上拉 | 模块自带 4.7k 即可；长线加双绞/屏蔽 |
| 中断 | 可选；当前 `imu_node` 轮询 100Hz |
| 安装 | 底盘几何中心、刚性固定、远离电机/电池/大电流线 |
| 融合 | `/odom` 20Hz + `/imu/data` 100Hz → `robot_localization` EKF |

配置示例：

```yaml
imu:
  enabled: true
  i2c_bus: 1
  address: "0x68"
  rate_hz: 100.0
  accel_fs: 3              # 3=±4g
  gyro_fs: 2               # 2=±1000dps
  has_magnetometer: false  # ICM-45686 为 6 轴，无磁力计
  mount_yaw_rad: 0.0       # 安装偏航，实测填入
```

标定：

- 静止采集 2~3 分钟做陀螺零偏；
- 六面法做加速度计校准，填 `imu.calibration.accel_bias/gyro_bias`；
- ICM-45686 无磁力计，不需要硬铁/软铁校准；航向由陀螺积分 + EKF/AMCL 提供；
- 如未来外接磁力计，再启用 `imu.has_magnetometer` 并单独校准。

> ICM-45686 是 6 轴 IMU
> `drivers/icm45686.py`，WHO_AM_I=0xE9（寄存器 0x72），加速度在 0x00、陀螺在 0x06、温度在 0x0C。

### 3.6 悬崖/防跌落传感器

采用 TCRT5000 红外反射模块（板载 LM393 比较器），车头左前、右前各一只，只使用
DO 数字量输出：

| 模块 | STM32 引脚 | 说明 |
|---|---|---|
| 左前悬崖 DO | PB3 | 左前方向防跌落 |
| 右前悬崖 DO | PB4 | 右前方向防跌落 |

- VCC 推荐 3.3V，GND 必须与 STM32 共地；PB3/PB4 为 5V 容忍，5V 模块也可以用；
- PB3/PB4 复位后是 JTAG 的 JTDO/NJTRST，固件关闭 JTAG、保留 SWD；
- DO 是电位器阈值比较输出，不能测距；探头朝前下方倾斜，让光斑落在车头前方约 10cm
  地面，再调电位器到刚好触发；
- 触发后固件立即停车并封锁非后退运动，只允许 `0`（停）和 `2`（后退）退出；
- 极性和消抖参数见 `software/body_control/src/inc/cliff_sensor.h`。

### 3.7 底盘、电机与编码器

<img src="modules/board.jpg" width="500" alt="底盘">

<img src="modules/motor.jpg" width="500" alt="JGB37-520">

<img src="modules/wheel.jpg" width="500" alt="万向轮">

- 底盘：金属底盘 + JGB37-520 带霍尔编码器电机 ×4 + 125mm 麦克纳姆轮；
- 编码器：VCC/GND/A/B 四线，接 STM32 PA0~PA7；
- 固件：EXTI 双沿软件四倍频，`ENCODER_CPR = 1320`，轮径 **125mm**；
- 50ms 周期通过 USART3（115200 8N1）上报：

```text
$B,<seq>,<uptime>,<fl>,<fr>,<rl>,<rr>,<dist>,<cliff_mask>\n
```

- `edge_server` 解析后发布 `/odom`（20Hz，`base.odom_rate_hz`）。

编码器接线/抗干扰：

| 轮子 | A | B | EXTI |
|---|---|---|---|
| 左前 FL | PA0 | PA1 | EXTI0 / EXTI1 |
| 右前 FR | PA2 | PA3 | EXTI2 / EXTI3 |
| 左后 RL | PA4 | PA5 | EXTI4 / EXTI9_5(5) |
| 右后 RR | PA6 | PA7 | EXTI9_5(6/7) |

- 编码器必须 3.3V 电平；每路串 100~330Ω + 100nF 到地做 RC 滤波；
- 长线用屏蔽线，屏蔽层单端接地；
- 编码器电源与电机电源分开，避免 PWM 噪声。

> L298N 只有 2 路使能：左前/左后共用 PB0，右前/右后共用 PB1。换四路独立驱动前，
> 不要开 `navigation.direct.holonomic`，否则横移指令跟踪会很差。

### 3.8 电机驱动模块

<img src="modules/l298n.jpg" width="500" alt="L298N">

当前使用 L298N 四驱板，控制四个电机：

- 12V 输入，5V 输出可给控制单板等模块供电；
- 只有 2 路使能（PB0/PB1），左右两侧各自并联，**不能四轮独立调速**；
- 压降/发热较大，麦轮全向和轮速 PID 效果受限。

目标升级：TB6612FNG×2 / DRV8871×4 / BTS7960×2，四路独立 PWM，才能做真正的
全向运动学和更平滑的 `/odom`。

### 3.9 电源及电压转换板
(1)开关及STM32供电

<img src="modules/power_module.jpg" width="500" alt="电源模块">

小车需要 12V、5V、3.3V 三种电压：

- 12V 电池（≥3600mAh，带保护板）；
- 12V→5V 3A（当前；目标 5V/5A）；
- 12V→3.3V 1A；
- 详细电源树、功耗和安全件见 §4。

(2)树莓派供电
树莓派供电使用LM2596单独一路供电。（需要配加散热模块）

<img src="modules/LM2596.jpg" width="500" alt="电源模块">

### 3.10 蓝牙音箱/麦克风一体

默认 **NewMine**，可切 **HONOR AM510**；两者都是音箱+麦克风一体，少占 USB 口。

| 项目 | NewMine（默认） | HONOR AM510（可选） |
|---|---|---|
| 连接 | 树莓派板载蓝牙 | 树莓派板载蓝牙 4.2 |
| 音频 | A2DP 播放 + HFP 麦克风 | A2DP 播放 + HFP 麦克风 |
| 供电/防护 | 电池/USB 供电 | 660mAh，Micro-USB，IP54 |
| 备注 | 原车配置，优先稳定 | 3W 全频；Class 是 audio-headset |

- 首次配对前 `bluetoothctl pairable on`，否则适配器可能不保存 link key；
- `bluetoothctl pair <MAC>`、`trust <MAC>`、`connect <MAC>`；之后自动重连；
- 默认 `model: newmine`；切 AM510 时 `force_a2dp: true`；
- 外放 A2DP；麦克风 HFP/HSP，录音降到 8kHz mono，停止后恢复 A2DP；
- 2.4G Wi-Fi 与蓝牙可能互扰，长距离/高码率时优先 5GHz AP；
- 配置和排障见 [`software/edge_server/README.md`](../software/edge_server/README.md) §5.6/§5.7。

<img src="modules/speaker.jpg" width="500" alt="蓝牙音箱">

### 3.11 车载机械臂（ 3D 打印 6 自由度机械臂）

<img src="modules/robotic-arm.jpg" width="500" alt=" 3D 打印机械臂">

- **机械臂**： 3D 打印 6 自由度机械臂，6 个 ASCII 总线舵机
  （j1~j5 关节 + 1 夹爪，默认 ID 0~5，**不使用 PCA9685**）；
- **独立控制器**：**ESP32**（ESP32-S3 DevKitC 或经典 ESP32 DevKit）负责舵机控制，
  不接入 STM32 `body_control`；ESP32 与树莓派 Edge Server 使用 **HTTP 长连接**通信：
  - 命令长连接：ESP32 主动 `GET /api/arm/stream`（NDJSON 长连接，Edge 推送 `Q/R/S/T/U/W` + ping）；
  - 遥测：ESP32 通过 HTTP keep-alive `POST /api/arm/telemetry` 上报
    `ready/busy/relaxed/rejected/angles`；
  - 固件工程：`software/arm_esp32/`（PlatformIO）；
- **总线舵机链路**：ESP32 UART（默认 **115200 8N1**）→ 总线舵机转接板（如 ZL-IS2，
  负责 UART 与舵机单线半双工转换）→ 6 个总线舵机串接；ESP32-S3 默认 `TX=GPIO17 / RX=GPIO18`，
  经典 ESP32 默认 `TX=GPIO17 / RX=GPIO16`（可在 `software/arm_esp32/include/config.h` 修改）；
  转接板 TX 若为 5V TTL，进入 ESP32 RX 前必须加电平转换/分压到 3.3V；
- **舵机协议**： ASCII 总线协议（115200 8N1）：
  - 定位 `#<ID>P<脉宽 500~2500>T<时间 ms>!`；读取位置 `#<ID>PRAD!` → `#<ID>P<脉宽!>`
  - 停止 `#<ID>PDST!`；卸力 `#<ID>PULK!`；恢复扭力 `#<ID>PULR!`；模式 `#<ID>PMOD<1..8>!`
  - ESP32 固件默认把 6 台舵机切到 **M3（180° 定位）**，逻辑 0~180° 线性映射到脉宽 500~2500µs；
    实机方向不一致时改 `ARM_BUS_INVERT_J*`；舵机 ID 不同时改 `ARM_SERVO_ID_*`；
- **供电**：ESP32 由 5V/3.3V 供电（与 Pi/STM32/转接板共地）；总线舵机建议独立
  **6~8.4V / 8A~10A** 大电流电源（峰值电流大），大电流地与树莓派单点共地，避免舵机启动拉低 Pi 5V；
- **默认限位/回零**（`software/arm_esp32/include/config.h` 与 Edge `robot.yaml` 的 `arm.joints` 保持一致）：
  j1 0~180°/90°、j2 20~160°/90°、j3 0~180°/90°、j4 0~180°/90°、j5 0~180°/90°、
  夹爪 120° 张开 / 179° 闭合；首次上电前先空载校准，确保不顶结构件；
- **独立操作与互锁（在 Edge Server 判定）**：
  - 机械臂 `arm.*` 命令/帧与底盘运动命令分属不同控制域，互不混用；
  - **小车行驶或车轮未停稳时拒绝机械臂动作**；**机械臂动作中（settle 窗口）或卸力时拒绝新的底盘运动**；
  - `/api/arm/stream` 长连接断开会立即失效机械臂操作，ESP32 自动重连；遥测超时/总线舵机
    未响应（`ready=false`）时 Edge 明确报未就绪，不伪造成功；
  - 状态通过 `/api/arm`、`/api/body` 的 `arm` 字段、dashboard 机械臂面板呈现，
    并发布 `/arm/joint_states`；
- **接口**：`/arm/trajectory`（ROS/Center 关节轨迹 -> Edge 换算为舵机度并经 HTTP 长连接下发）、
  `/arm/joint_states`（遥测回读）、`/api/command` 的 `arm.home/joint/pose/gripper/stop/relax/status`；
- 机械臂会遮挡激光扫描面，建图/导航时应收拢或调整安装位置；自动抓取/放置 IK 与轨迹规划
  仍在完善，见 [`software/README.md`](../software/README.md) 与
  [`software/center_server/README.md`](../software/center_server/README.md)。

---

## 4. 电源、功耗与安全

### 4.1 电源树（建议）

```text
12V 锂电池（3S/4S，≥3600mAh，带保护板）
 ├─ 保险丝/总开关
 ├─ 急停（常闭，切断电机驱动使能或 12V）
 ├─ 电机驱动 12V（L298N → 后续换 TB6612/BTS7960）
 ├─ 5V/5A UBEC → 树莓派 4B（单独一路，线径 ≥20AWG）
 │              ├→ D6 激光（5V，启动电流可达 1A 以上）
 │              └→ Astra Pro（经 Pi USB 时注意总电流）
 ├─ 6~8.4V/8A~10A 总线舵机电源 → 总线转接板 + 6 路总线舵机（独立，避免大电流拉低 Pi/ESP32 供电）
 ├─ 5V/1A → ESP32 机械臂控制器（与 Pi/STM32 共地）
 └─ 3.3V 1A → STM32 / ICM-45686 / 编码器上拉（低噪声）
```

### 4.2 功耗估算

| 负载 | 典型 | 峰值 | 备注 |
|---|---|---|---|
| Pi 4B | 3~5W（0.6~1.0A） | ~1.5A | USB 外设另算 |
| Astra Pro | ~2.5W（0.5A） | ~0.8A | USB 供电 |
| D6 激光 | ~2W（0.4A） | >1A 启动 | 不要从 Pi 5V 排针取电 |
| 音箱/麦克风 | — | — | 蓝牙连接，自带电池/USB，不占 Pi 5V |
| STM32 + 逻辑 | ~0.5W | 0.1A | |
| **合计（5V 侧）** | **~8~10W** | **~3.5A** | **5V/3A 不够，建议 5V/5A** |

电池：12V 3600mAh ≈ 43Wh，整机平均 12W 左右 → 理论 3h，实际约 1.5~2h（含电机）。

### 4.3 安全件

- **常闭急停**：直接断电机使能或 12V，同时把状态反馈到 MCU/Pi GPIO；
- **保险丝 + 防反接 + TVS**：电池入口；
- **INA226/INA219**：发布 `/battery_state`，低于阈值自动回充/停机；
- **看门狗**：Pi 侧节点心跳丢失 → STM32 0.5s 内回零（固件已有命令看门狗，需联调）；
- **悬崖传感器**：触发后只允许停车/后退，防止桌沿跌落。

---

## 5. 原理图与 PCB 审查（2026-11-13 刷新版）

### 5.1 已画出的连接

| 网络 | 连接 |
|---|---|
| 电机方向 | STM32 PA11/PA10/PA9/PA8 → L298N IN1~IN4；PB15/PB14/PB13/PB12 → IN5~IN8 |
| 电机使能 | STM32 PB0 → ENA+EnB；PB1 → EnC+EnD |
| 电机输出 | L298N OUT1~OUT8 → 4 个直流电机 |
| 电源 | 12V → L298N `Vss(9)`；GND → L298N GND |

### 5.2 还必须修正/确认

1. **12V 接到了 L298N `Vss(9)`，`Vs(4)` 悬空**。按 L298N 数据手册，`Vs` 是电机
   电源（12V），`Vss` 是逻辑 5V；若按“四路 L298N 模块”画符号，请把 12V 改到 `Vs`，
   并说明 `Vss` 由模块内部 5V 或外部 5V 供电，否则投板可能烧逻辑。
2. **编码器没有电平处理**：PA0~PA7 非 5V 容忍，原理图缺少分压/电平转换。
3. **Pi 排针、IMU、4 路编码器、LM393、喇叭等仍悬空**：UART3/UART4/I2C1/5V/3V3
   都还没接；悬崖不占 Pi GPIO。
4. **`ago.kicad_pcb` 只有 50 字节空骨架**：PCB 还没开始布线，当前只能用转接板/杜邦线。
5. **编码器用了 3 脚 `Device:RotaryEncoder` 符号**：实际 JGB37-520 是 VCC/GND/A/B
   四线，建议换成 4 pin 连接器符号。
6. **两个 LM393 符号重叠**：U2 出现两次且位置相同，删掉一个或改参考号，否则 ERC/网表
   重复位号。
7. **L298N 的 4 路使能只接了两路**：PB0→ENA+EnB、PB1→EnC+EnD，与固件一致，
   但意味着左右不能独立调速；升级四路驱动时一起改。

### 5.3 KiCad

安装/使用：[KiCad 官方文档](https://docs.kicad.org/)。

PCB 工程：`hardware/pcb_design/ago.kicad_pro` / `.kicad_sch` / `.kicad_pcb`。
当前 PCB 为空骨架，投板前先按 §5.2 修原理图并完成 ERC。

---

## 6. 安装、标定与验收

### 6.1 安装基准

- **激光**：高度 15~25cm，360° 无遮挡；机械臂/相机支架不要挡扫描面；
- **IMU**：底盘几何中心、刚性固定、加减震柱；远离电机/电池/大电流线；
- **相机**：刚性支架，`base_link → camera_link` 含俯仰角；
- **悬崖**：车头左前/右前，光斑落在车头前方约 10cm 地面；
- **线束**：电机大电流线与 UART/I2C 信号线分开走，屏蔽层单端接地。

### 6.2 标定表

| 参数 | 标定方法 |
|---|---|
| `wheel_radius` | 卷尺量直径/2，或推 1m 数编码器 |
| `encoder_cpr` | 手动转一圈读计数（含减速比与 4 倍频）；单轮一圈 Δ≈`CPR×0.0744mm`（1320→98mm） |
| `wheelbase_x` / `track_y` | 卷尺量；麦轮用 `(L+W)/2` 作旋转半径 |
| `sign_fl/fr/rl/rr` | 单轮正转，确认计数方向 |
| `imu.mount_yaw_rad` | 车头对准已知方向，读 yaw 偏差 |
| IMU 零偏/加速度校准 | 静止 2~3min 做陀螺零偏；六面法做加速度计校准 |
| 相机内参 | 棋盘格 → `perception.camera.fx/fy/cx/cy` |
| 激光 TF | 实测 `base_link → laser_link` 的 x/y/z/yaw |

### 6.3 验收指标

| 项目 | 目标 |
|---|---|
| 直行 1m | 误差 <2% |
| 原地 360° | yaw 误差 <3° |
| 堵转/推车 | 0.5s 内回零 |
| `/scan` | ≈10Hz，360° 无固定盲区 |
| `/imu/data` | ≈100Hz |
| `/odom` | 20Hz，串口不掉帧 |
| 建图 | 室内 10~30m²，墙体重影/闭环可接受 |
| 导航 | 1~5m 到点，误差 <0.2m（场地标定后） |

---

## 7. 从现有车到目标车的改造顺序

1. **电源先改**：5V/5A UBEC + 保险丝 + 急停 + 共地；Pi 单独供电，先保证不掉电。
2. **编码器电平/滤波**：分压或 3.3V 供电；示波器/逻辑分析仪看 A/B 波形干净。
3. **串口提速（已完成）**：STM32 `BODY_UART_BAUD_RATE` 与 `robot.yaml` 都改 115200，
   确认 `/odom` 20Hz 不掉帧。
4. **接 IMU**：Pi I2C1 + `start_imu:=true`，`/imu/data` 100Hz；做陀螺零偏/加速度六面校准。
5. **接激光**：Pi UART4 + 驱动，`/scan` 10Hz；标 `base_link→laser_link`。
6. **跑 EKF**：`/odom` + `/imu/data` → `odom→base_link`；推车 1m 看轨迹。
7. **建图**：`slam_toolbox` 推车走一圈，保存地图；检查墙体重影/闭环。
8. **定位**：AMCL + 地图，设初始位姿，确认 `map→odom` 稳定。
9. **导航**：Nav2 或内置直航，先空载 1m 到点，再加载。
10. **安全与升级**：悬崖/碰撞/电量接入；换四路独立驱动后再开麦轮全向。
11. **目标搜索**：相机 + 激光 + 目标检测，先静态目标，再动态目标。

每一步都用 `edge_server` 的接口验收，避免“全部接完再调试”。

---

## 8. 主要风险与对策

| 风险 | 表现 | 对策 |
|---|---|---|
| 5V 3A 不够 | Pi 重启/掉盘，地图丢失 | 5V/5A UBEC，Pi 独立一路；加电容 |
| 编码器 5V 直连 PA0~PA7 | 计数乱跳、IO 损坏、串口偶发异常 | 3.3V 供电或分压/电平转换 |
| 9600 带宽饱和 | `/odom` 抖动、命令延迟/丢失 | 固件与 `robot.yaml` 同时用 115200 |
| UART4 与 SPI0/1-Wire 复用 | 激光打不开/设备号变化 | 关 spi/w1 overlay；udev 固定设备名 |
| Astra Pro 驱动不支持 | 没有 `/camera/depth/image_raw` | 先验证；换 Astra Pro Plus/Gemini 2/D435i |
| 深度相机 USB 带宽/供电 | 掉帧、掉设备 | 插 USB3 口、不经 Hub、降分辨率 |
| L298N 压降/发热/只有 2 路 PWM | 速度不准、麦轮全向做不了 | 换 MOSFET 驱动；先关 holonomic |
| 激光被机械臂遮挡 | 建图固定缺口/重影 | 调整安装高度/位置；机械臂收拢 |
| IMU 振动/安装松动 | yaw 跳变、EKF 发散 | 减震柱、刚性固定、重新标定 |
| 麦轮打滑 | 里程计漂移 | 激光/AMCL 校正；轮速闭环；清理地面 |
| 建图时 Wi-Fi 丢包 | 远程看不到地图 | 车上闭环建图；5GHz/有线；DDS 调参 |
| 地图过大 | 前沿提取慢 | `frontier_max_cells` 下采样；分区建图 |

---

## 9. 与 edge_server 的接口对应

| 硬件 | ROS2 话题/服务 | edge_server 节点 |
|---|---|---|
| D6 激光 | `/scan` | `bridge_node`、`safety_manager_node`、`navigation_node` |
| 编码器/底盘 | `/odom`、`/joint_states`、`/base/status` | `edge_server_node` |
| ICM-45686 | `/imu/data` | `imu_node`（Pi I2C） |
| 电量 | `/battery_state` | `edge_server_node`（接 INA226 后） |
| 地图 | `/map`、`/center/map_info`、`/center/frontiers` | `map_manager_node` |
| 定位 | `/amcl_pose`、TF、`/center/pose`、`/center/localization_status` | `localization_node` |
| 导航 | `/center/navigate_to`、`/nav/cmd_vel` | `navigation_node` |
| 目标 | `/camera/color/image_raw`、`/center/target_detections` | `target_detector_node` |
| 搜索 | `/center/search_object`、`/center/explore` | `object_search_node` |
| 速度 | `/cmd_vel_raw`、`/nav/cmd_vel`、`/teleop/cmd_vel`、`/safety/cmd_vel_override` → `/cmd_vel` | `velocity_mux_node` |
| 任务 | `/center/execute_task`、`/center/execute_mission` | `task_manager_node` |

启动与配置：

```bash
# 实车 systemd 服务（网页/串口 + 自主栈 + 相机/雷达驱动）
sudo systemctl start edge_server rush-mog-autonomy rush-mog-camera rush-mog-lidar
# 参数统一在 robot.yaml：edge_server.ros__parameters / slam_toolbox / EKF 块
```

软件总体架构见 [`software/README.md`](../software/README.md)；
Edge/ROS 细节见 [`software/edge_server/README.md`](../software/edge_server/README.md)
与 [`software/edge_server/docs/DESIGN.md`](../software/edge_server/docs/DESIGN.md)。
