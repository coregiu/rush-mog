# RUSH-MOG 软件总体架构

> 统一接口文档（OpenAPI 3.0）：[`api.yaml`](api.yaml)，按 Edge Server、Center Server、
> ROS Health Gateway、Body Control (UART) 分组。
>
> 本文是**软件总体架构与模块索引**。各模块的实现、接口、部署和排障以各自
> README 为准；硬件总体架构见 [`../hardware/README.md`](../hardware/README.md)。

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

> 计算平台说明：Wi-Fi/网页/底盘串口与 ROS 2 / slam_toolbox / Nav2
> 全部由机载树莓派 Edge Server 承担。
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
| **Body Control** | [`body_control/`](body_control) | STM32 固件：电机 PWM、编码器、悬崖、ASCII 协议/遥测（不含机械臂） | [`body_control/README.md`](body_control/README.md) |
| **Arm ESP32** | [`arm_esp32/`](arm_esp32) | 独立 ESP32 机械臂控制器：UART  ASCII 总线舵机 + 6 舵机，HTTP 长连接（`/api/arm/stream` + `/api/arm/telemetry`） | [`arm_esp32/README.md`](arm_esp32/README.md) |
| **Edge Server** | [`edge_server/`](edge_server) | 树莓派网页/API/MJPEG/串口桥 + ROS 2 SLAM/导航/搜索/健康 | [`edge_server/README.md`](edge_server/README.md) |
| **Center Server** | [`center_server/`](center_server) | SmolVLA HTTP 推理、动作映射、Edge 握手/自动发现 | [`center_server/README.md`](center_server/README.md) |
| **ROS 消息** | [`custom_msgs/`](custom_msgs) | 自定义 msg/srv/action 定义 | [`custom_msgs/package.xml`](custom_msgs/package.xml) |
| **工具脚本** | [`tools/`](tools) | 激光探测、ROS/CENTER 接入、systemd 模板 | [`tools/README.md`](tools/README.md) |
| **HTTP API** | [`api.yaml`](api.yaml) | Edge / Center / Body Control 接口归档 | [`api.yaml`](api.yaml) |
| **硬件架构** | [`../hardware/`](../hardware) | 目标架构、BOM、接线、电源、安全、标定 | [`hardware/README.md`](../hardware/README.md) |

### 3.1 Body Control

- STM32F103C8T6 + FreeRTOS，驱动四路 JGB37-520 电机（L298N）；机械臂由独立 ESP32 通过 UART 控制总线舵机；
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

## 4. 关键数据结构、业务链路与代码索引

> 本节聚焦 L2 能力层的数据结构与 L3 业务实现逻辑；完整话题/服务/Action 清单见
> [`edge_server/README.md`](edge_server/README.md) §5，分层契约见
> [`edge_server/docs/DESIGN.md`](edge_server/docs/DESIGN.md) §2。
> 所有自定义 ROS 2 接口定义位于 [`custom_msgs/`](custom_msgs)（[`package.xml`](custom_msgs/package.xml)）。

### 4.1 分层代码目录与文档入口

| 层级 | 代码目录 | 职责 | 模块文档 |
|---|---|---|---|
| **L4 接入** | [`edge_server/web/`](edge_server/web) | dashboard、手柄、命令面板、YOLO 页面 | [`edge_server/README.md`](edge_server/README.md) §5.5 |
| **L4 接入** | [`edge_server/edge_server/edge_web.py`](edge_server/edge_server/edge_web.py)、[`edge_server/edge_server/core/command.py`](edge_server/edge_server/core/command.py) | HTTP/SSE/MJPEG 服务、统一命令解析与路由 | [`edge_server/README.md`](edge_server/README.md)、[`api.yaml`](api.yaml) |
| **L3 场景编排** | [`edge_server/edge_server/core/scenarios/`](edge_server/edge_server/core/scenarios) | 找物/跟随/取物状态机、意图路由、场景运行时 | [`edge_server/docs/DESIGN.md`](edge_server/docs/DESIGN.md) §2 |
| **L3 场景适配** | [`edge_server/ros_nodes/scenario_node.py`](edge_server/ros_nodes/scenario_node.py)、[`edge_server/ros_nodes/skill_executor.py`](edge_server/ros_nodes/skill_executor.py)、[`edge_server/edge_server/core/skills.py`](edge_server/edge_server/core/skills.py) | 把场景效果翻译为 ROS Action/Service/Topic，回灌事件 | [`edge_server/README.md`](edge_server/README.md) §5.10、§5.13 |
| **L3 长任务** | [`edge_server/ros_nodes/task_manager_node.py`](edge_server/ros_nodes/task_manager_node.py) | 建图/探索/搜索/导航/回家等 mission 任务管理（按部署配置可选启动） | [`edge_server/README.md`](edge_server/README.md) |
| **L2 建图** | [`edge_server/ros_nodes/map_manager_node.py`](edge_server/ros_nodes/map_manager_node.py)、[`edge_server/edge_server/core/occupancy_map.py`](edge_server/edge_server/core/occupancy_map.py) | 消费 `/map`、计算覆盖率/前沿、地图保存加载、发布 `MapInfo/FrontierList` | [`edge_server/README.md`](edge_server/README.md)、[`edge_server/docs/DESIGN.md`](edge_server/docs/DESIGN.md) |
| **L2 定位** | [`edge_server/ros_nodes/localization_node.py`](edge_server/ros_nodes/localization_node.py)、[`edge_server/edge_server/core/imu_monitor.py`](edge_server/edge_server/core/imu_monitor.py) | 位姿选择/融合监督、定位质量评估、初始位姿设置 | [`edge_server/docs/DESIGN.md`](edge_server/docs/DESIGN.md)、[`edge_server/docs/HEALTHCHECK.md`](edge_server/docs/HEALTHCHECK.md) |
| **L2 导航/安全** | [`edge_server/ros_nodes/navigation_node.py`](edge_server/ros_nodes/navigation_node.py)、[`edge_server/edge_server/core/nav_supervisor.py`](edge_server/edge_server/core/nav_supervisor.py)、[`edge_server/edge_server/core/safety_checker.py`](edge_server/edge_server/core/safety_checker.py)、[`edge_server/ros_nodes/safety_manager_node.py`](edge_server/ros_nodes/safety_manager_node.py) | 目标校验、直航/Nav2、进度监控、避障、急停状态机 | [`edge_server/README.md`](edge_server/README.md) §5、[`DESIGN.md`](edge_server/docs/DESIGN.md) |
| **L2 速度仲裁** | [`edge_server/edge_server/core/velocity_mux.py`](edge_server/edge_server/core/velocity_mux.py)、[`edge_server/ros_nodes/velocity_mux_node.py`](edge_server/ros_nodes/velocity_mux_node.py) | 多源速度优先级仲裁与超时归零 | [`edge_server/README.md`](edge_server/README.md) |
| **L2 搜索** | [`edge_server/ros_nodes/object_search_node.py`](edge_server/ros_nodes/object_search_node.py)、[`edge_server/edge_server/core/object_search.py`](edge_server/edge_server/core/object_search.py) | 前沿探索、目标确认、接近/原地确认、搜索 Action 服务 | [`edge_server/README.md`](edge_server/README.md) §5.3、§5.10 |
| **L2 识别/感知** | [`edge_server/ros_nodes/target_detector_node.py`](edge_server/ros_nodes/target_detector_node.py)、[`edge_server/edge_server/core/object_detector.py`](edge_server/edge_server/core/object_detector.py)、[`target_localizer.py`](edge_server/edge_server/core/target_localizer.py)、[`target_tracker.py`](edge_server/edge_server/core/target_tracker.py)、[`yolo_onnx.py`](edge_server/edge_server/core/yolo_onnx.py)、[`yolo_service.py`](edge_server/edge_server/yolo_service.py) | 颜色/YOLO 检测、深度/雷达测距、map 系投影、IoU 跟踪 | [`edge_server/model/README.md`](edge_server/model/README.md)、[`edge_server/README.md`](edge_server/README.md) §5.12 |
| **L2 健康/VLA** | [`edge_server/ros_nodes/health_monitor_node.py`](edge_server/ros_nodes/health_monitor_node.py)、[`edge_server/edge_server/core/health_monitor.py`](edge_server/edge_server/core/health_monitor.py)、[`edge_server/ros_nodes/vla_inference_node.py`](edge_server/ros_nodes/vla_inference_node.py)、[`edge_server/ros_nodes/action_generator_node.py`](edge_server/ros_nodes/action_generator_node.py) | 设备/节点健康聚合、VLA 推理接入与动作生成 | [`edge_server/docs/HEALTHCHECK.md`](edge_server/docs/HEALTHCHECK.md)、[`center_server/README.md`](center_server/README.md) |
| **L1 平台** | [`body_control/`](body_control)、[`edge_server/ros_nodes/edge_server_node.py`](edge_server/ros_nodes/edge_server_node.py)、[`edge_server/edge_server/edge_control.py`](edge_server/edge_server/edge_control.py)、[`edge_server/launch/`](edge_server/launch)、[`tools/`](tools) | STM32 固件、串口/底盘桥、启动配置与运维工具 | [`body_control/README.md`](body_control/README.md)、[`edge_server/README.md`](edge_server/README.md)、[`tools/README.md`](tools/README.md) |
| **L0 硬件** | [`../hardware/`](../hardware) | 计算平台、激光雷达/相机/IMU/底盘接线与供电 | [`hardware/README.md`](../hardware/README.md) |
| **Center** | [`center_server/`](center_server) | SmolVLA HTTP 推理服务与动作映射 | [`center_server/README.md`](center_server/README.md)、[`center_server/deploy/DEPLOY.md`](center_server/deploy/DEPLOY.md) |

### 4.2 通用坐标、位姿与核心消息

**统一坐标/位姿**：内部逻辑统一使用 [`Pose2D`](edge_server/edge_server/core/pose_utils.py)
`(x, y, yaw, frame_id)`，ROS 消息边界使用 `geometry_msgs/PoseStamped` /
`PoseWithCovarianceStamped`。主要 TF 链路：

```text
map ──(slam_toolbox 或 AMCL/map->odom)──► odom ──(edge_server_node / EKF)──► base_link
                                                               ├──► laser_link (静态 TF，D6 雷达)
                                                               └──► camera_* / imu_link (如已接入)
```

| 数据/接口 | 类型/定义 | 关键字段与用途 |
|---|---|---|
| `/scan` | `sensor_msgs/LaserScan`（`frame_id=laser_link`） | 360°，`ranges/intensities`，SLAM、导航避障、目标测距、安全共用的 2D 激光输入 |
| `/odom` | `nav_msgs/Odometry` | `edge_server_node` 由 STM32 编码器遥测换算的轮式里程计 |
| `/center/pose` | `geometry_msgs/PoseWithCovarianceStamped` | 定位节点发布的 map 系当前位姿，供搜索/目标投影/场景使用 |
| `/center/localization_status` | [`LocalizationStatus.msg`](custom_msgs/msg/LocalizationStatus.msg) | `healthy/quality/yaw/imu_online/tf_ok/source/detail`，导航门控与健康检查 |
| `/map` | `nav_msgs/OccupancyGrid` | SLAM/地图节点发布的栅格地图，`-1=unknown, 0=free, ≥50=occupied` |
| `/center/map_info` | [`MapInfo.msg`](custom_msgs/msg/MapInfo.msg) | 地图摘要：`width/height/resolution/origin/known_ratio/free_ratio/frontier_count/status` |
| `/center/frontiers` | [`FrontierList.msg`](custom_msgs/msg/FrontierList.msg) | 探索候选前沿：`position/size/distance` |
| `/center/navigate_to` | [`NavigateTo.action`](custom_msgs/action/NavigateTo.action) | 导航目标 `target_pose/tolerance_xy/yaw/timeout/goal_id/avoid_obstacles` |
| `/center/nav_status` | [`NavStatus.msg`](custom_msgs/msg/NavStatus.msg) | `state/backend/goal/current_pose/distance_remaining/eta_sec/detail` |
| `/center/search_object` | [`SearchObject.action`](custom_msgs/action/SearchObject.action) | 找物目标：`target_label/min_confidence/max_duration/standoff_distance/explore_if_not_found/save_map/stop_on_target` |
| `/center/explore` | [`Explore.action`](custom_msgs/action/Explore.action) | 按覆盖率目标做前沿探索 |
| `/center/search_status` | [`SearchStatus.msg`](custom_msgs/msg/SearchStatus.msg) | 搜索状态机实时状态、最佳目标、覆盖率、耗时 |
| `/center/target_detections` | [`TargetList.msg`](custom_msgs/msg/TargetList.msg) / [`TargetDetection.msg`](custom_msgs/msg/TargetDetection.msg) | 识别结果（bbox、置信度、bearing、距离来源、map 系位置、track_id） |
| `/center/safety_state` | [`SafetyState.msg`](custom_msgs/msg/SafetyState.msg) | `emergency_stop/data_ok/min_obstacle_distance/reason/localization_ok/battery_ok` |
| `/center/velocity_status` | [`VelocityMuxStatus.msg`](custom_msgs/msg/VelocityMuxStatus.msg) | 当前生效速度源与仲裁输出 |
| `/center/mission_request` | [`TaskRequest.msg`](custom_msgs/msg/TaskRequest.msg) | 长任务请求：`task_type=map/explore/search/navigate/return_home` 及目标参数 |
| `/center/scenario_status` | `std_msgs/String`（JSON） | 场景运行时状态、当前场景、搜索子状态、活动技能调用 |

> 其余消息：`ActionIntent`、`InferenceResult`、`SyncedSensorData`、`RobotState`、
> `AudioData`、`MissionStatus`、`HealthStatus`、`DeviceHealth`、`SystemStatus` 等见
> [`custom_msgs/msg/`](custom_msgs/msg)；服务定义见 [`custom_msgs/srv/`](custom_msgs/srv)；
> Action 定义见 [`custom_msgs/action/`](custom_msgs/action)。

### 4.3 建图（SLAM / Mapping）

**职责划分**：`slam_toolbox` 负责真正的前端扫描匹配与位姿图优化，`map_manager_node` 负责地图语义化、覆盖率/前沿计算和保存加载。

1. 输入：`/scan` + `/odom` + TF（`map→odom→base_link→laser_link`），由 `slam_toolbox` 在线异步建图；
2. `slam_toolbox` 发布 `map→odom` TF 与 `/map`（`nav_msgs/OccupancyGrid`）；
3. `map_manager_node` 订阅 `/map`，转为 [`OccupancyMap`](edge_server/edge_server/core/occupancy_map.py)：
   - `data: int8[height,width]`，`-1` 未知、`0` 空闲、`≥50` 占用；
   - `known_ratio = 已知栅格/总栅格`，`free_ratio = 空闲栅格/总栅格`；
   - `origin/resolution/width/height/frame_id/map_id/map_file`；
   - `compute_frontiers()` 对空闲/未知边界做聚类，过滤 `size < frontier_min_size`；
   - `select_frontier()` 按 `score = size / (distance + 0.5)` 选探索点；
   - `world_to_grid()/grid_to_world()/is_free()/find_free_near()` 供导航与目标吸附；
4. 以 1Hz（`map_manager.publish_rate`）发布 `MapInfo` 与 `FrontierList`；
5. `MapControl.srv`（`/center/map_control`）支持 `start/stop/save/load/reset`：
   - 优先调用 `slam_toolbox/save_map`、`slam_toolbox/clear_changes`；
   - 不可用时回退到内置 PGM+YAML 读写（`map_dir` 默认 `~/rush_mog/maps`，与 `map_server` 兼容）。

**关键配置**（[`robot.yaml`](edge_server/edge_server/config/robot.yaml)）：`slam_toolbox.resolution=0.05`、`max_laser_range=12.0`、`minimum_laser_range=0.05`、`map_update_interval=1.0`、`transform_publish_period=0.02`、`mode=mapping`；`map_manager.frontier_min_size=5`、`frontier_max_count=50`、`frontier_max_cells=250000`。

### 4.4 定位（Localization）

定位节点 [`localization_node.py`](edge_server/ros_nodes/localization_node.py) 不直接实现 SLAM/AMCL 滤波，而是做**位姿来源仲裁、质量评估与门控**：

- `_select_pose()` 优先级：
  1. `/amcl_pose`（`amcl_timeout_sec=1.0s` 内）
  2. TF `map→base_link`（10s TF buffer）
  3. `/odom`（`odom_timeout_sec=0.5s`，`frame_id=odom`）
- 质量 `quality`（`LocalizationStatus`）：
  - 基线：`amcl=0.95`、`tf=0.75`、`odom=0.35`；
  - IMU 在线：`+ 0.05 * imu_quality`；IMU 缺失/超时：对 `amcl/tf` 扣 `0.10`（**无陀螺仪时仍可用 `amcl/tf` 定位**，`detail` 显示 `imu_stale`）；
  - `odom` 频率 `<5Hz`：`tf/odom` 再扣 `0.15`；
  - `healthy = quality >= min_quality(0.35) && source != none`；
- 发布 `/center/pose`（10Hz）和 `/center/localization_status`（2Hz）；导航节点在 `map` 系目标校验时必须 `quality >= min_localization_quality`；
- `/center/set_initial_pose` 服务发布 `/initialpose` 并重置航向；
- IMU 相关逻辑在 [`imu_monitor.py`](edge_server/edge_server/core/imu_monitor.py) / [`icm45686.py`](edge_server/edge_server/drivers/icm45686.py)，当前配置可关闭 IMU（`imu.enabled: false`、健康检查 `health.devices.imu.enabled: false`），不影响里程计/TF 主路径；
- 关键配置：`localization.pose_rate=10`、`status_rate=2`、`odom_timeout_sec=0.5`、`imu_timeout_sec=0.3`、`amcl_timeout_sec=1.0`、`min_quality=0.35`。

### 4.5 导航、安全与速度仲裁

#### 导航

- 服务入口 `navigation_node` 提供 Action `/center/navigate_to`（[`NavigateTo.action`](custom_msgs/action/NavigateTo.action)）；
- 后端选择 `navigation.backend`：
  - `nav2`：转发到 Nav2 `/navigate_to_pose`（需要安装 `nav2_msgs`/Nav2）；
  - `direct`：使用内置 [`DirectController`](edge_server/edge_server/core/nav_supervisor.py)（无 Nav2 时的轻量直航）；
  - `auto`：发现 Nav2 Action server 则用 Nav2，否则回退 direct；
- direct 后端核心逻辑：
  1. [`GoalValidator`](edge_server/edge_server/core/nav_supervisor.py) 校验目标有限、容差、地图就绪、定位质量、目标在地图内且非占用格；必要时 `snap_goal()` 吸附到最近自由格；
  2. `ProgressMonitor` 监控进度（`stuck_timeout=6s`、`min_progress=0.05m`），停滞则失败；
  3. `DirectController.compute()` 输出 `DirectCommand(vx, vy, wz, done, reason)`：
     - 朝向偏差大（>`turn_in_place_rad=0.8`）原地转向；
     - 接近目标时按 `slow_radius` 降速；
     - `holonomic=true` 支持横移（依赖四轮底盘能力）；
     - 前向障碍基于 `/scan` 前向扇区：`<= obstacle_stop_distance(0.35m)` 停车，`< obstacle_slow_distance(0.8m)` 线性减速；
  4. 每帧用 `SafetyChecker.check_twist()` 结合激光前/后/侧 FOV 与安全距离做二次校验，阻塞超时 `blocked_timeout=5s` 放弃；
  5. 导航结束/取消/急停/无扫描/无位姿/TF 不兼容均发布零速 `/nav/cmd_vel`；
- 运行中发布 `NavStatus` 到 `/center/nav_status`（状态、目标、剩余距离、ETA、反馈）；
- 搜索节点可通过 `/nav/hold`（`std_msgs/Bool`）让导航进入**保持零速**状态，用于目标确认期间刹车。

#### 安全链路

```text
手动急停 / 障碍物 / 低电量 / 导航中定位丢失 / 数据超时
                     │
                     ▼
          safety_manager_node
   ┌────────────────────────────────────┐
   │ 障碍滞回：stop < 0.35m, clear >0.55m│
   │ 数据超时：data_timeout / scan_timeout│
   │ 发布 SafetyState + /safety/cmd_vel_override = 0 │
   └────────────────────────────────────┘
                     │
                     ▼
             velocity_mux_node
   priorities: safety(0) > teleop(1) > nav(2) > vla(3)
   源超时自动失效 → 无活跃源输出零速
                     │
                     ▼
                  /cmd_vel
                     │
                     ▼
           edge_server_node → STM32
```

- [`SafetyState`](custom_msgs/msg/SafetyState.msg)：`emergency_stop`、`data_ok`、`min_obstacle_distance`、`reason`、`localization_ok`、`battery_ok`；
- [`VelocityMux`](edge_server/edge_server/core/velocity_mux.py) 的 `SourceState` 记录每个速度源的 `twist/stamp/timeout/priority`，`compute()` 选择最高优先级活跃源并做限幅；
- `edge_server_node` 将 `/cmd_vel` 通过 [`twist_to_body_command()`](edge_server/edge_server/core/body_drive.py) 量化为 STM32 离散方向+1~9 档 PWM，带 watchdog 与停车归零。

### 4.6 目标识别与目标定位（Perception）

**识别链路**：

```text
/camera/color/image_raw ──► detector（HSV / ONNX YOLO / YOLO-World）
/camera/color/camera_info ──► CameraModel(fx,fy,cx,cy) 提供方位角
/camera/depth/image_raw ──► 深度 ROI 中值距离
/scan ──► 目标方位窗口内最小/中值雷达距离
/center/pose ──► 将 base_link 目标坐标投影到 map/odom
        │
        ▼
TargetLocalizer.estimate() → TargetTracker(IoU 关联) → /center/target_detections (TargetList)
```

**关键结构与算法**：

| 结构 | 定义位置 | 字段/算法 |
|---|---|---|
| `Detection` | [`object_detector.py`](edge_server/edge_server/core/object_detector.py) | `label/confidence/bbox=(x_min,y_min,x_max,y_max)`，bbox 归一化到 `[0,1]` |
| 检测器后端 | 同上 | `color`：HSV 阈值 + 形态学 + 轮廓面积；`yolo`：优先 `OnnxYoloDetector`（`yolov8n.onnx`/onnxruntime），失败回退 ultralytics 或颜色；`yolo_world`：开放词表（需 ultralytics + 权重）；`make_detector()` 负责选择与降级 |
| `CameraModel` | [`target_localizer.py`](edge_server/edge_server/core/target_localizer.py) | 由 `CameraInfo` 或配置 `width/height/hfov_deg/fx/fy/cx/cy` 构造；`bearing_from_bbox()` 计算目标方位角（右正） |
| `TargetEstimate` | 同上 | `label/confidence/bearing_rad/distance_m/distance_source/x/y/position_frame/var_x/var_y/bbox` |
| 距离优先级 | `TargetLocalizer.estimate()` | 默认 `depth` → `lidar`（目标方位 ±`lidar_window_deg=6°` 窗口内有效光束数 ≥2，默认取最小距离）→ `bbox_height`（类别 `real_height_m` / bbox 像素高 × `fy`）；都不可用时仍保留方位但 `position` 不可信；置信度按来源折算（depth/lidar=1.0，bbox_height=0.75，none=0.35） |
| 位置投影 | 同上 | 有 `robot_pose` 时用 `transform_point()` 转到 `map/odom`；否则 `base_link`；方差 depth `0.10²`、lidar `0.05²`、bbox `0.20²`、none `1.0²` |
| `DetectionInput` / `Track` | [`target_tracker.py`](edge_server/edge_server/core/target_tracker.py) | `track_id/label/bbox/confidence/position/position_frame/hits/misses/first_seen/last_seen/history(5)/distance_m/bearing_rad/distance_source`；`TargetTracker` 用 IoU（阈值 `0.25`）跨帧关联，`stable(radius_m)` 判断位置漂移是否稳定，`max_age` 淘汰丢失轨迹，最多 32 条 |
| `TargetDetection` / `TargetList` | [`TargetDetection.msg`](custom_msgs/msg/TargetDetection.msg)、[`TargetList.msg`](custom_msgs/msg/TargetList.msg) | `track_id/confidence/bbox/bearing_rad/distance_m/position/position_frame/distance_source` |
| 发布策略 | [`target_detector_node.py`](edge_server/ros_nodes/target_detector_node.py) | 输入图像按 `detect_fps`（默认 1.0）抽帧；`gate_on_search=true` 时只在搜索/任务活跃窗口推理（空闲时清空轨迹节省 Pi CPU）；按 `publish_rate=10Hz` 发布 `TargetList`；每次只转换最新一帧深度图 |
| 独立 YOLO 服务 | [`yolo_service.py`](edge_server/edge_server/yolo_service.py) | `/yolo` 页面实时识别，懒加载 ONNX 模型、独立后台线程、15s 租约；与搜索检测器共享模型类别配置但用途独立 |

**颜色/类别配置**（`perception.targets`）：类别与 `instruction.object_labels` 的 canonical label 对齐（例如 `slipper` 对应“拖鞋/鞋子”）；每个类别可配置 HSV 范围、面积阈值、`real_height_m`。模型与标签说明见 [`edge_server/model/README.md`](edge_server/model/README.md)。

### 4.7 搜索与探索（Object Search）

**Action 与状态机**：

- `/center/search_object`（[`SearchObject.action`](custom_msgs/action/SearchObject.action)）：搜索指定 `target_label`；
- `/center/explore`（[`Explore.action`](custom_msgs/action/Explore.action)）：只做覆盖式探索；
- 两者由 [`object_search_node.py`](edge_server/ros_nodes/object_search_node.py) 提供，核心决策在纯逻辑 [`SearchCoordinator`](edge_server/edge_server/core/object_search.py) 中。

```text
WAITING_MAP ──有地图/前沿──► EXPLORING ──候选出现──► CONFIRMING
                                  │                     │
                                  │ 连续命中/稳定       ├─ stop_on_target=false ──► APPROACHING ──► FOUND
                                  │                     └─ stop_on_target=true  ──► FOUND（原地保持）
                                  ├─ 导航失败/前沿耗尽/超时 ──► FAILED
                                  └─ 取消/急停 ──► CANCELED
```

**`SearchCoordinator` 关键状态/决策**：

| 结构 | 字段/规则 |
|---|---|
| `SearchState` | `waiting_map / exploring / confirming / approaching / found / failed / canceled`；`terminal` 为 `found/failed/canceled` |
| `SearchConfig` | `confirm_hits=3`、`confirm_time=0.4s`、`standoff_distance=0.6m`、`approach_tolerance=0.3m`、`map_wait_timeout=20s`、`target_lost_timeout=3s`、`frontier_min_size=5`、`max_frontier_distance=15m`、`blacklist_radius=0.8m`、`blacklist_sec=30s`、`replan_delay=0.5s`、`min_confidence=0.5`、`explore_coverage=0.9`、`max_approach_failures=3`、`stop_on_target` |
| `SearchDecision` | `action`：`wait / navigate / approach / cancel / found / failed`；带目标 `goal` 与 `reason` |
| 目标确认条件 | 同一 `track`：`hits >= confirm_hits`、存在时间 ≥`confirm_time`、`confidence >= min_confidence`、有 `map/odom` 位置、`stable(0.35m)` |
| 前沿选择 | 过滤 `size < frontier_min_size`、距离 > `max_frontier_distance`、黑名单冷却内的前沿；得分 `size / (distance + 0.5)` 最大者 |
| 导航失败处理 | 将失败目标加入黑名单 `(x,y,now+blacklist_sec)`；探索阶段重规划，接近阶段累计失败次数达到 `max_approach_failures` 判定失败；取消不拉黑 |
| 目标丢失 | 已确认目标 `now - last_seen > target_lost_timeout` 时清除确认、回到 `EXPLORING`（并取消正在进行的接近导航） |
| 超时/覆盖率 | 超过 `max_duration` 失败；探索无前沿且 `known_ratio >= explore_coverage` 视为完成（`found`）；无地图/无位姿等待或失败 |

**`object_search_node` 运行循环（默认 5Hz）**：

1. 订阅 `/center/map_info`、`/center/frontiers`、`/center/pose`、`/center/localization_status`、`/center/safety_state`、`/center/target_detections`、`/center/nav_status`，维护本地 `Frontier/Track` 缓存（目标 `track_memory_sec=2s`）；
2. 收到目标消息按 `track_id` 更新/新建 `Track`，支持 `map/odom` 位置、`base_link` 结合最新位姿换算、旧格式仅 `bearing+distance` 反算；命中当前目标时立即 `wake_event` 唤醒循环，候选出现时通过 `/nav/hold=true` + `/nav/cmd_vel` 零速强制停住；
3. 每轮：轮询导航 Action 结果 → 更新位姿/地图/前沿/最佳目标 → `coordinator.decide()`：
   - `navigate/approach`：调用 `/center/navigate_to` 发送 `NavigateTo` goal；
   - `cancel`：取消当前导航并保持 hold；
   - `found/failed`：结束循环；
4. 无地图且 `explore_if_not_found=true` 时调用 `/center/map_control start` 启动建图；
5. 周期性发布 `/center/search_status`（状态、`best_track_id`、`best_confidence`、`best_pose`、`explored_ratio`、`elapsed_sec`）及 Action feedback；成功且 `save_map=true` 时调用 `map_control save`；
6. 急停或客户端取消时立即取消导航、退出并发布零速，返回 `SearchObject.Result`（`found/target_pose/approach_pose/confidence/elapsed_sec`）。

### 4.8 找物业务实现原理（End-to-End）

以文本/语音“帮我找一下拖鞋”为例：

```text
用户文本/语音
  │  Edge HTTP /api/command 或 /edge/voice_command
  ▼
CommandParser / InstructionParser + VoiceIntentResolver
  │  识别 intent=find，target_label=slipper、display_name=拖鞋
  ▼
CommandRouter → scenario.find → /edge/command (ROS String JSON)
  ▼
scenario_node：IntentRouter → FindObjectScenario.start()
  │  产出 ScenarioEffect：
  │    speak("好的，我去找拖鞋。")
  │    call/start_search(skill=search.object, target_label=slipper,
  │                      stop_on_target=true, ...)
  ▼
RosSkillExecutor
  ├─ /body/say → TTS 播报
  └─ 发送 SearchObject goal → /center/search_object
         ▼
  object_search_node / SearchCoordinator（5Hz）
    ├─ map_manager/slam_toolbox：/map、/center/map_info、/center/frontiers
    ├─ target_detector_node：/center/target_detections
    ├─ NavigateTo goal → /center/navigate_to → navigation_node
    │       → /nav/cmd_vel → velocity_mux_node → safety_manager_node
    │       → /cmd_vel → edge_server_node → STM32
    └─ /center/search_status + SearchObject feedback
         ▼
  scenario_node 事件回灌（search.started / search.status / search.result）
    ├─ confirming → "好像看到拖鞋了，我确认一下。"
    ├─ approaching（非原地确认场景）→ "确认是拖鞋，正在靠近。"
    ├─ 每 30s 无里程碑 → "还在找拖鞋。"
    └─ result：
         found  → "找到拖鞋了，就在前面大约 X 厘米/米。"
         failed → "没有找到拖鞋。" / 超时 → "找了好久也没看到。"
```

**关键业务约束**：

- `scenario.enabled` 控制可用场景（默认 `find_object/follow_person/fetch_object`）；`skills` 目录声明场景所需能力，缺失时返回“缺少能力”，不伪造成功；
- `find_object` 默认 `stop_on_target=true`：检测到候选目标立即停车确认，确认后原地保持并结束，不再靠近；`distance_m` 由场景节点结合 `target_pose` 和当前 `/center/pose` 计算后播报；
- 通用 `/center/search_object` 在 `stop_on_target=false` 时进入 `APPROACHING`，按 `standoff_distance` 生成目标前方接近点并朝向目标；
- 取消/急停：`/edge/command` 的 `scenario.cancel` / 语音“别找了”或 `/center/safety_state.emergency_stop=true` 会取消场景和 Activity goal，清 `/nav/hold` 并回到零速；
- 兜底超时：`FindObjectScenario.tick()` 在 `max_duration_sec + 5s` 仍未收到结果时判失败并播报；`SearchCoordinator` 自身也有 `max_duration` 超时；
- 建图未完成时 `explore_if_not_found=true` 会先通过 `/center/map_control start` 建图；地图覆盖率/前沿由 `map_manager_node` 提供；成功后可选 `map_control save` 保存；
- 目标识别默认只在搜索活跃期间开启（`gate_on_search=true`，空闲 15s 自动清理 track），避免 Pi CPU 被 YOLO 常驻占用。

### 4.9 跟随、取物与长任务场景

| 场景 | 状态机/入口 | 核心逻辑 |
|---|---|---|
| **跟着我 `follow_person`** | [`follow_person.py`](edge_server/edge_server/core/scenarios/follow_person.py)；状态 `idle/searching/following/lost/failed/canceled` | 先用 `search.object` 找到 `person`；持续接收 `/center/target_detections` 更新目标 `map` 坐标与 `track_id`；按 `standoff_distance=1.2m` 计算接近点并持续发 `NavigateTo`（`stop_distance=0.8m` 停止，`lost_timeout=3s` 进入 lost/重新搜索，`replan_interval=1s`、`nav_max_age=8s`、`max_duration=1800s`）；支持播报找到/跟丢/恢复/取消 |
| **取物 `fetch_object`** | [`fetch_object.py`](edge_server/edge_server/core/scenarios/fetch_object.py)；状态 `idle/searching/at_object/picking/returning/placing/succeeded/failed/canceled` | 阶段：`search.object` 找物 → 到目标前 `arm.pick` → 导航回 `home_pose`/`delivery_pose` → `arm.place` → 成功播报。`arm.pick/arm.place` 为可选 skill；车载 3D 打印机械臂已支持手动关节控制、`/arm/trajectory` 桥接与底盘互锁，但自动抓取/放置 IK 轨迹尚未实现，缺失时明确失败并播报，不会伪造抓取成功 |
| **长任务 `scenario.mission`** | [`task_manager_node.py`](edge_server/ros_nodes/task_manager_node.py)、`/center/mission_request`（[`TaskRequest.msg`](custom_msgs/msg/TaskRequest.msg)） | 支持 `map / explore / search / navigate / return_home`；建图由 `/center/map_control` 控制，探索/搜索/导航复用 L2 Action；当前 `autonomy.launch.py` 中 `start_task_manager` 默认 `false`，按部署需要开启 |

### 4.10 关键参数配置索引

所有运行时参数都在 [`edge_server/edge_server/config/robot.yaml`](edge_server/edge_server/config/robot.yaml) 的
`edge_server.ros__parameters` 下，现场差异由 `deploy.yaml` 通过 `extends` 覆盖：

| 配置段 | 主要参数 | 影响 |
|---|---|---|
| `lidar.*` | `port/fallback_port/baud/protocol/start_command_hex/reverse_angle/angle_offset_deg/tf_*` | 雷达双通道（USB 主 + UART4 备）、COIN-D6/CSPC 协议、角度对齐、TF |
| `slam_toolbox.*` | `resolution/max_laser_range/minimum_laser_range/map_update_interval/throttle_scans` | 建图精度/频率/CPU 负担 |
| `localization.*` | `pose_rate/status_rate/odom_timeout_sec/imu_timeout_sec/amcl_timeout_sec/min_quality` | 位姿来源选择与导航门控 |
| `navigation.*` | `backend/tolerance_xy/yaw/timeout/stuck_timeout/progress_min_m/blocked_timeout/scan_timeout_sec/direct.*` | Nav2/直航选择、目标容差、避障/停滞阈值、速度限幅 |
| `safety.*` | `obstacle_stop_distance/obstacle_clear_distance/laser_*_fov_deg/localization_timeout_sec/battery_low_percent/joint_limits` | 急停/避障/定位/电量保护；机械臂关节限位 |
| `arm.*` | `enabled/model/settle_sec/telemetry_timeout_sec/motion_speed_threshold_mm_s/stream_heartbeat_sec/telemetry_interval_ms/gripper.*/joints.*` | 车载机械臂（ 3D 打印 6 舵机，独立 ESP32 HTTP 长连接）映射、限位与底盘互锁 |
| `velocity_mux.*` | `publish_rate/priorities/timeouts/default_timeout/max_linear/max_angular` | 多源速度仲裁 |
| `perception.*` | `detector/model_path/detect_fps/publish_rate/min_confidence/gate_on_search/prefer_depth/prefer_lidar/lidar_window_deg/camera.*/targets.*` | 识别后端、测距来源优先级与类别先验 |
| `search.*` | `rate_hz/confirm_hits/confirm_time_sec/standoff_distance/map_wait_timeout_sec/frontier_*/blacklist_*/replan_delay_sec/default_max_duration_sec/default_target_coverage` | 搜索状态机与探索策略 |
| `scenario.*` | `enabled/max_duration_sec/stop_on_target/explore_if_not_found/follow.*/fetch.*` | 场景开关、找物/跟随/取物业务参数 |
| `health.*` | `strict_unknown/devices.*` | 设备健康判定与可选设备降级策略 |

---

## 5. 控制模式与安全链路

RUSH-MOG 支持三种控制入口：

| 模式 | 入口 | 路径 |
|---|---|---|
| **手机 PS2** | 浏览器 `/` | Edge → UART → STM32，MJPEG 回传 |
| **语音/文本** | 手机语音、`/api/command`、场景指令 | 场景编排 → 目标搜索/导航/播报 |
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
- **机械臂操作与小车行驶分离**：机械臂由独立 ESP32 +  ASCII 总线舵机控制（不在 STM32 `body_control` 内），
  ESP32 与树莓派通过 HTTP 长连接通信（`GET /api/arm/stream` 命令流 + `POST /api/arm/telemetry` 遥测）；
  机械臂命令（`arm.home/joint/pose/gripper/stop/relax/status`，帧 `Q/R/S/T/U/W`）独立于底盘运动命令；
  小车行驶/车轮未停稳时 Edge 拒绝机械臂动作；机械臂动作 settle 窗口或卸力期间，底盘运动命令被拒绝。
  机械臂状态经 `/api/arm`、`/api/body.arm` 和 dashboard「车载机械臂」面板展示，并发布 `/arm/joint_states`；
- 硬件急停独立于软件，是最后一道防线。

> 详细控制命令 ID、按钮/摇杆映射和串口帧格式见
> [`body_control/README.md`](body_control/README.md)；这里不再重复大表。

---

## 6. 部署形态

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

## 7. 测试与验收

- **Body/Edge**：ROS 包单元测试、HTTP/串口回环、fake robot 的 SLAM/导航/搜索联调；机械臂协议/互锁/仿真测试见
  `edge_server/tests/test_arm_control.py`、`test_edge_arm_node.py`、`test_arm_web.py`、`test_sim_body.py`；
- **Center**：57 项单元/HTTP 测试（不依赖 GPU/torch），含握手、参数、错误码；
- **端到端**：VLA/安全 6/6、SLAM/导航/搜索 6/6、语音场景 3/3（见各模块 README）；
- **实车**：按硬件 README 的标定/验收表逐项确认（直行、原地旋转、`/scan`、
  `/imu/data`、`/odom`、建图、导航）。

```bash
# 各模块通用
cd software/edge_server   && python3 -m pytest tests -q
cd software/center_server && python3 -m pytest tests -q
```

---

## 8. 开发工具与环境

- **机载**：Ubuntu 22.04、ROS 2 Humble、Python 3.10、colcon；
- **Center**：Windows 10/11 或 Linux，Python 3.10，NVIDIA GPU（真实模型）；
- **建模/设计**：StarUML（软件）、KiCad（硬件，见硬件 README）；
- **容器**：Docker Engine 24+ / Compose v2（Center）；WSL2 需额外配置 NVIDIA runtime；
- **调试**：`ros2 topic`/`rviz2`/`rqt`、MJPEG、dashboard、Center `/v1/health`。

---

## 9. 文档索引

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
