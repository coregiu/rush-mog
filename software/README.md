# RUSH-MOG 软件总体架构

> 统一接口文档（OpenAPI 3.0）：[`api.yaml`](api.yaml)，按 Edge Server、Center Server、
> ROS Health Gateway、Body Control (UART) 分组。
>
> 本文是**软件总体架构与模块索引**。各模块的实现、接口、部署和排障以各自
> README 为准；硬件总体架构见 [`../hardware/README.md`](../hardware/README.md)。

![](architechture.png)

---

## 1. 架构总览

RUSH-MOG 的软件分为五层，实时控制、机载自主、中心推理和终端交互彼此解耦：

| 层级 | 组成 | 职责 | 主要入口 |
|---|---|---|---|
| **L4 交互/接入** | 手机/PC 浏览器、PS2 手柄页、数字孪生 dashboard、语音/HTTP API | 人机操作、状态展示、语音/文本输入 | Edge `:80` |
| **L3 场景编排** | `scenario_node`（找物/跟随/取物）、`task_manager_node`（建图/导航等长任务） | 意图路由、场景状态机、把“找拖鞋/跟着我/拿给我”拆成能力调用 | ROS 2 Action/Topic |
| **L2 能力层** | SLAM/定位/导航、目标检测/搜索、安全、健康、VLA 推理 | 建图、定位、避障、搜索、速度仲裁、推理；对 L3 暴露稳定技能契约 | ROS 2 / HTTP |
| **L1 平台层** | ROS 2 Humble、Edge Server、STM32 固件、Linux/Python 驱动 | 节点调度、串口/网络、实时电机控制 | systemd / UART |
| **L0 硬件层** | 树莓派 4B、STM32、D6 激光、Astra Pro、IMU、底盘/编码器 | 感知、计算、执行、供电 | 见硬件 README |

设计原则：

- **单一速度出口**：网页、ROS、Nav2、VLA、反向/安全等所有速度源，最终都经过
  `velocity_mux_node` → `safety_manager_node` → `/cmd_vel` → Edge → STM32。
- **安全在车上**：Center 和 VLA 只给高层动作建议；急停、避障、看门狗和底盘闭环
  始终留在机载 ROS/STM32。
- **可降级**：Center 不可用时回退规则桩；ROS 未启动时仍可用网页手动驾驶。
- **接口解耦**：机载与中心只通过 HTTP/JSON 通信；各模块可独立升级、独立部署。
- **场景只编排**：场景层输出 `speak/call skill/cancel/mission` 效果，由统一执行器
  翻译成 ROS 调用；能力缺失显式降级，不伪造成功。分层与能力契约见
  [`edge_server/docs/DESIGN.md`](edge_server/docs/DESIGN.md) §2。

> 计算平台说明：ESP32 与树莓派模块已合并；Wi-Fi/网页/底盘串口与
> ROS 2 / slam_toolbox / Nav2 全部由机载树莓派 Edge Server 承担，旧 ESP32 固件已移除。
> SLAM/导航/目标搜索必须在树莓派 4B/5 或 Jetson Orin Nano 上运行。

---

## 2. 运行时拓扑与数据流

```text
┌──────────────────────────────┐
│ 手机 / PC 浏览器              │
│ PS2 手柄 · dashboard · 语音   │
└──────────────┬───────────────┘
               │ HTTP :80
┌──────────────▼─────────────────────────────────────────────────────┐
│ Edge Server（树莓派 4B，Ubuntu 22.04）                              │
│  :80   网页/API/模块注册表/握手                                     │
│  :8080 MJPEG 图传                                                   │
│  :8090 ROS 健康网关（仅本机）                                       │
│  UART3 115200 ──► STM32 USART3                                      │
│  ROS 2：SLAM / 定位 / Nav2 / 目标搜索 / 安全 / 健康                 │
└──────────────┬───────────────────────────────┬─────────────────────┘
               │ UART                           │ HTTP/JSON :8000
┌──────────────▼──────────────┐    ┌───────────▼─────────────────────┐
│ STM32F103C8T6 + L298N       │    │ Center Server（GPU/PC）          │
│ 电机 · 编码器 · 悬崖 · 机械臂│    │ SmolVLA + 动作映射               │
│ 实时控制 / 看门狗 / 急停     │    │ /v1/infer · /v1/health · 握手   │
└─────────────────────────────┘    └─────────────────────────────────┘
```

关键数据流：

1. **手动驾驶**：浏览器 → Edge `/cmd` → UART → STM32；MJPEG 视频回传浏览器。
2. **自主导航**：`/scan` + `/odom` + `/imu/data` → SLAM/AMCL/Nav2 →
   `/nav/cmd_vel` → `velocity_mux` → `safety_manager` → `/cmd_vel` → STM32。
3. **VLA 推理**：相机/状态 → Center `/v1/infer` → `actions/base_cmd` →
   ROS 意图映射 → `velocity_mux/safety` → STM32。
4. **语音找物**：手机语音/HTTP 文本 → 场景编排 → `/center/search_object` →
   探索/检测/接近 → `/body/say` TTS 播报。
5. **健康监控**：ROS 节点/设备 → `health_monitor_node` `:8090/ros/health` →
   Edge 代理 → dashboard。

### 2.1 端口与接口

| 接口 | 端口/协议 | 客户端 → 服务端 | 说明 |
|---|---|---|---|
| 网页/API | HTTP `:80` | 浏览器 → Edge | 手柄、dashboard、模块注册表、场景/音箱/麦克风 |
| MJPEG | HTTP `:8080` | 浏览器 → Edge | `/stream`，Edge `:80/stream` 302 跳转 |
| ROS 健康 | HTTP `:8090` | Edge → 本机 ROS | `/ros/health`、`/ros/params`，默认仅本机 |
| 底盘控制 | UART `115200 8N1` | Edge → STM32 | ASCII 命令 + `$B` 遥测 |
| VLA 推理 | HTTP `:8000` | Edge/ROS → Center | `/v1/infer`、`/v1/health`、握手 |
| Center 发现 | HTTP `:80` | Center/VLA 节点 → Edge | `/api/center/handshake`、`/api/center` |

### 2.2 网络拓扑环境变量（安装前配置）

**所有现场 IP 只在环境变量里配置，代码/YAML 不再写死。** 安装前在每台机器上创建：

- Linux：`/etc/rush-mog-center/rush-mog.env`（systemd `EnvironmentFile`）
- Windows：`C:\ProgramData\rush-mog-center\rush-mog.env`（安装/启动脚本读取）
- 模板：[`tools/rush-mog.env.example`](tools/rush-mog.env.example)

| 变量 | 必填 | 说明 |
|---|---|---|
| `EDGE_SERVER_IP` | 是 | Edge Server 固定 IP；**安装前分配**，Center 握手和机载发现都用它 |
| `EDGE_SERVER_HTTP_PORT` | 否 | Edge 网页/API 端口（默认 80） |
| `EDGE_SERVER_STREAM_PORT` | 否 | MJPEG 端口（默认 8080） |
| `EDGE_SERVER_HEALTH_PORT` | 否 | ROS 健康网关端口（默认 8090） |
| `CENTER_SERVER_IP` | 是 | Center Server 固定 IP；握手时上报给 Edge |
| `CENTER_SERVER_PORT` | 否 | Center HTTP 端口（默认 8000） |
| `RUSH_MOG_SUBNET` | 否 | 防火墙放行网段；默认由 `EDGE_SERVER_IP` 推导 `/24` |

加载顺序：`center_server` / `edge_server` / `tools/edge_link.py` 启动时自动读取；
systemd 先用 `EnvironmentFile` 注入；Windows 脚本读取后写入进程环境。
优先级为 **进程环境 > env 文件 > YAML > 代码默认值**。

```bash
sudo install -D -m 600 software/tools/rush-mog.env.example /etc/rush-mog-center/rush-mog.env
sudoedit /etc/rush-mog-center/rush-mog.env    # EDGE_SERVER_IP / CENTER_SERVER_IP
```

---

## 3. 核心模块与 README

| 模块 | 目录 | 职责 | 文档 |
|---|---|---|---|
| **Body Control** | [`body_control/`](body_control) | STM32 固件：电机 PWM、编码器、悬崖、机械臂、ASCII 协议/遥测 | [`body_control/README.md`](body_control/README.md) |
| **Edge Server** | [`edge_server/`](edge_server) | 树莓派网页/API/MJPEG/串口桥 + ROS 2 SLAM/导航/搜索/健康 | [`edge_server/README.md`](edge_server/README.md) |
| **Center Server** | [`center_server/`](center_server) | SmolVLA HTTP 推理、动作映射、Edge 握手/自动发现 | [`center_server/README.md`](center_server/README.md) |
| **ROS 消息** | [`custom_msgs/`](custom_msgs) | 自定义 msg/srv/action 定义 | [`custom_msgs/package.xml`](custom_msgs/package.xml) |
| **工具脚本** | [`tools/`](tools) | 激光探测、ROS/CENTER 接入、systemd 模板 | [`tools/README.md`](tools/README.md) |
| **HTTP API** | [`api.yaml`](api.yaml) | Edge / Center / Body Control 接口归档 | [`api.yaml`](api.yaml) |
| **硬件架构** | [`../hardware/`](../hardware) | 目标架构、BOM、接线、电源、安全、标定 | [`hardware/README.md`](../hardware/README.md) |

### 3.1 Body Control

- STM32F103C8T6 + FreeRTOS，驱动四路 JGB37-520 电机（L298N）和 PCA9685 机械臂；
- 采集 PA0~PA7 四路编码器，50ms 周期通过 USART3 上报 `$B` 遥测；
- 接收 Edge 下发的 ASCII 方向/速度/动作命令；
- 悬崖触发时停车并只允许后退；
- 细节、引脚、协议和烧录见 [`body_control/README.md`](body_control/README.md)。

### 3.2 Edge Server

- 跑在树莓派 4B：网页手柄、数字孪生 dashboard、MJPEG、模块注册表；
- `edge_server_node` 直连 STM32，发布 `/odom`、`/joint_states`、`/base/status`；
- ROS 2 侧提供建图、定位健康度、Nav2/直航、目标检测/搜索、速度仲裁、安全；
- Center 启动时向 Edge 注册自己，机载 VLA 节点通过 `/api/center` 自动发现；
- 文档：
  - [`edge_server/README.md`](edge_server/README.md)（功能、配置、部署、排障）
  - [`edge_server/docs/DESIGN.md`](edge_server/docs/DESIGN.md)（分层/场景/接口/代码地图）
  - [`edge_server/docs/DEPLOY.md`](edge_server/docs/DEPLOY.md)（部署/启停/排障）
  - [`edge_server/docs/HEALTHCHECK.md`](edge_server/docs/HEALTHCHECK.md)（健康契约）

### 3.3 Center Server

- 独立的 SmolVLA HTTP 推理服务，可跑 Windows GPU 主机或 Linux Docker；
- 输入语言 + 多路图像 + 本体状态，输出动作块、`base_cmd`/`arm_cmd`；
- 启动自动向 Edge 握手，之后每 10s 心跳；失败不影响 `/v1/infer`；
- 默认通用 checkpoint 仅用于链路验证，控车需本车微调；
- 文档：
  - [`center_server/README.md`](center_server/README.md)（设计/API/配置/ROS 接入）
  - [`center_server/deploy/DEPLOY.md`](center_server/deploy/DEPLOY.md)（Windows/Linux Docker 部署与运维）

### 3.4 其他

- **custom_msgs**：任务、导航、搜索、健康、VLA 等 ROS 2 接口定义；
- **tools**：`lidar_probe.py`、Edge/CENTER 注册脚本、systemd 模板；
- **api.yaml**：跨模块 HTTP 接口的 OpenAPI 归档。

---

## 4. 控制模式与安全链路

RUSH-MOG 支持三种控制入口：

| 模式 | 入口 | 路径 |
|---|---|---|
| **手机 PS2** | 浏览器 `/` | Edge → UART → STM32，MJPEG 回传 |
| **语音/文本** | 手机语音、`/api/voice`、场景指令 | 场景编排 → 目标搜索/导航/播报 |
| **VLA/自主** | Center `/v1/infer`、Nav2 | ROS 意图/速度 → `velocity_mux` → STM32 |

所有运动命令最终汇入单一出口：

```text
网页/摇杆 · ROS /cmd_vel · Nav2 · VLA · 反向/安全
        └──────────────┬──────────────┘
                       ▼
              velocity_mux_node
                       ▼
             safety_manager_node
                       ▼
                  /cmd_vel
                       ▼
             edge_server_node → STM32
```

- 网页手动控制优先于 ROS 导航，直到松开/停止；
- 急停、悬崖、串口超时、`/cmd_vel` 超时都会让底盘回零；
- 硬件急停独立于软件，是最后一道防线。

> 详细控制命令 ID、按钮/摇杆映射和串口帧格式见
> [`body_control/README.md`](body_control/README.md)；这里不再重复大表。

---

## 5. 部署形态

| 组件 | 部署位置 | 方式 | 文档 |
|---|---|---|---|
| Edge Server + ROS 2 | 树莓派 4B/5 或 Orin Nano | Ubuntu 22.04 + systemd | [`edge_server/docs/DEPLOY.md`](edge_server/docs/DEPLOY.md) |
| Center Server | Windows GPU 主机 | Python venv + 计划任务 | [`center_server/deploy/DEPLOY.md`](center_server/deploy/DEPLOY.md) |
| Center Server | Linux GPU 主机 | Docker Compose / systemd | 同上 |
| Body Control | STM32F103C8T6 | ST-Link 烧录 | [`body_control/README.md`](body_control/README.md) |

- Edge 的 `:80` 是唯一对外入口；Center 只对现场网段开放 `:8000`；
- 没有 Center 也能手动驾驶、建图和导航；VLA 是增强项；
- 当前现场 Center 为 Windows 计划任务，WSL Docker 的 GPU 运行时尚未配置，
  详见 Center 部署手册。

---

## 6. 测试与验收

- **Body/Edge**：ROS 包单元测试、HTTP/串口回环、fake robot 的 SLAM/导航/搜索联调；
- **Center**：57 项单元/HTTP 测试（不依赖 GPU/torch），含握手、参数、错误码；
- **端到端**：VLA/安全 7/7、SLAM/导航/搜索 6/6、语音场景 3/3（见各模块 README）；
- **实车**：按硬件 README 的标定/验收表逐项确认（直行、原地旋转、`/scan`、
  `/imu/data`、`/odom`、建图、导航）。

```bash
# 各模块通用
cd software/edge_server   && python3 -m pytest tests -q
cd software/center_server && python3 -m pytest tests -q
```

---

## 7. 开发工具与环境

- **机载**：Ubuntu 22.04、ROS 2 Humble、Python 3.10、colcon；
- **Center**：Windows 10/11 或 Linux，Python 3.10，NVIDIA GPU（真实模型）；
- **建模/设计**：StarUML（软件）、KiCad（硬件，见硬件 README）；
- **容器**：Docker Engine 24+ / Compose v2（Center）；WSL2 需额外配置 NVIDIA runtime；
- **调试**：`ros2 topic`/`rviz2`/`rqt`、MJPEG、dashboard、Center `/v1/health`。

---

## 8. 文档索引

| 文档 | 内容 |
|---|---|
| [`../README.md`](../README.md) / [`../README_cn.md`](../README_cn.md) | 项目宣传与快速入口 |
| [`../hardware/README.md`](../hardware/README.md) | 硬件目标架构、BOM、接线、电源、安全、标定 |
| [`body_control/README.md`](body_control/README.md) | STM32 固件、协议、引脚、烧录 |
| [`edge_server/README.md`](edge_server/README.md) | Edge/ROS 功能、配置、话题、部署 |
| [`edge_server/docs/DESIGN.md`](edge_server/docs/DESIGN.md) | 分层架构、能力契约、场景编排、接口、代码地图 |
| [`edge_server/docs/SIMULATION.md`](edge_server/docs/SIMULATION.md) | 无硬件仿真：body_sim、sim_sensors、port/调试/排障 |
| [`edge_server/docs/DEPLOY.md`](edge_server/docs/DEPLOY.md) | Edge 部署/启停/排障 |
| [`edge_server/docs/HEALTHCHECK.md`](edge_server/docs/HEALTHCHECK.md) | 健康检查契约 |
| [`center_server/README.md`](center_server/README.md) | SmolVLA 设计/API/配置/ROS 接入 |
| [`center_server/deploy/DEPLOY.md`](center_server/deploy/DEPLOY.md) | Center 部署与运维 |
| [`api.yaml`](api.yaml) | HTTP OpenAPI 归档 |
| [`tools/README.md`](tools/README.md) | 工具脚本与联调辅助 |
