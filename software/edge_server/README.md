# edge_server（ROS2：Pi Edge Server + VLA + SLAM + 导航 + 目标搜索 + 场景编排 + 健康检查）

设计、分层与场景编排：[`docs/DESIGN.md`](docs/DESIGN.md)。
仿真与无硬件调试：[`docs/SIMULATION.md`](docs/SIMULATION.md)。
健康检查接口契约：[`docs/HEALTHCHECK.md`](docs/HEALTHCHECK.md)。
部署、发布、启停与排障：[`docs/DEPLOY.md`](docs/DEPLOY.md)。
硬件目标架构与接线/标定：[`hardware/README.md`](../../hardware/README.md)。

> **网络拓扑**：现场 IP 不在代码/YAML 里写死。安装前把 `EDGE_SERVER_IP`、
> `CENTER_SERVER_IP` 和端口写入 `/etc/rush-mog-center/rush-mog.env`（模板
> [`software/tools/rush-mog.env.example`](../tools/rush-mog.env.example)），
> `edge_server` 启动时自动加载。执行下文 shell 命令前先
> `set -a; . /etc/rush-mog-center/rush-mog.env; set +a`；`$EDGE_SERVER_IP` 即该文件中的值。

本包在 v1 的 VLA 推理/安全/反向操作之上，补齐：

- **SLAM 建图**：slam_toolbox 消费、地图保存/加载、前沿提取；
- **定位**：ICM-45686 + 轮式里程计 EKF、AMCL/TF、定位健康度与初始位姿；
- **自主导航**：Nav2 或内置直航，目标校验、停滞检测、超时/急停；
- **目标搜索**：颜色/YOLO 检测、激光测距、map 投影、前沿探索、确认、接近；
- **YOLO 视觉识别页**：`http://<pi>/yolo` 实时画面 + 检测框 + 阈值/帧率调节；
  模型放 `model/`，树莓派用 `onnxruntime` CPU 推理（不需要 torch/ultralytics），
  页面关掉后自动停推理；手柄页 🦞 按钮是快捷开关（见 §5.12）；
- **场景编排层（L3）**：网页/HTTP 语音文本 → `scenario_node` → 统一技能调用
  → 找物 / 跟随 / 取物；
- **分层架构**：沿用 L1 平台/驱动、L2 能力（原子 + 组合）、L3 场景编排、
  L4 接入；L2 用 `SkillCatalog` 暴露稳定技能契约，L3（`core/scenarios/*` +
  `scenario_node`）只写编排。详见 [`docs/DESIGN.md`](docs/DESIGN.md) §2；
- **速度仲裁**：VLA/Nav2/反向/安全统一到唯一 `/cmd_vel`；
- **远程 VLA 推理**：Center Server（`software/center_server`）启动时向 Edge 握手，
  Edge 在 `/api/center` 记录其 IP/端口；`vla_inference_node` 从注册表自动发现并
  调用 `/v1/infer`，无 Center/超时/报错时回退规则桩（`vla_engine.backend` 可配
  `auto`/`remote`/`stub`）；
- **Pi Edge Server**：80 端口网页/API、8080 MJPEG、树莓派直连 STM32 USART3（115200 ASCII）、
  网页手动控制与 ROS `/cmd_vel` 共用串口出口；
- **蓝牙音箱/麦克风（NewMine / HONOR AM510 可选）**：默认 `newmine`，可切 `am510`
  （BlueZ + PipeWire A2DP），TTS（espeak-ng 中文）与本地音频排队播放；
  录音时切 HFP、停止后恢复 A2DP，
  提供 `/api/speaker/*`、`/api/microphone/*`、`/body/say`、`/body/audio_status`、
  `/body/mic_status`、`/edge/audio`，dashboard 可直接播报/录音和切换型号；
- **树莓派电源监控**：`vcgencmd get_throttled` + `rpi_volt` 欠压告警，
  驱动 dashboard“电源及转换板”模块，当前正常即报 `ok`，欠压/降频报
  `degraded`/`error`，`/api/power` 可直接查询；
- **健康检查**：ROS 节点/话题 + 相机/雷达/IMU/麦克风/音箱/机械臂/电源等设备，
  HTTP 供 Pi 上的 Edge Server/dashboard 代理，另有 ROS 话题/服务。

验证状态（ROS2 Humble，本仓库）：

| 项目 | 结果 |
|---|---|
| `colcon build --packages-select custom_msgs edge_server` | 通过 |
| `pytest tests -q` | 215 passed（含 14 项仿真/配置 + 18 项场景框架/跟随/取物 + 9 项找物 + 2 项场景 HTTP） |
| `tests/end_to_end_check.py` | 6/6 passed |
| `tests/slam_nav_check.py` + `fake_slam_robot.py` | 6/6 passed |
| `tests/voice_scenario_check.py` + `fake_slam_robot.py` | 3/3 passed（找到/取消/状态链） |
| `tests/scenario_chain_check.py` | 8/8 passed（找物/跟随/急停/取物降级/mission，无需硬件） |
| `tests/test_sim_body.py` / `test_sim_world.py` / `test_config_extends.py` | 14 passed（body 协议/运动学、2D 世界、配置继承） |

> VLA 默认 `backend: auto`：Center Server 在线时走真实 SmolVLA，离线时回退规则桩；
> 当前 STM32 ASCII 固件已由 `edge_server_node` 直连，若需二进制闭环再按设计文档 §8.4 的 legacy 小节升级；
> Nav2/建图参数是起步值，需实车标定。

---

## 1. 环境

- Ubuntu 22.04 + ROS2 Humble
- Python 3.10
- 必需：`rclpy`、`sensor_msgs`、`nav_msgs`、`geometry_msgs`、`trajectory_msgs`、
  `std_msgs`、`action_msgs`、`cv_bridge`、`message_filters`、`tf2_ros`、
  `python3-numpy`、`python3-opencv`、`python3-yaml`、`python3-serial`
- 可选：
  - `python3-smbus2`（Pi I2C 直连 ICM-45686）
  - `pipewire`、`wireplumber`、`libspa-0.2-bluetooth`、`pulseaudio-utils`、
    `alsa-utils`、`espeak-ng`（蓝牙音箱播放/麦克风 + 中文 TTS；见 §5.6/§5.7）
  - `nav2_bringup`、`nav2_msgs`（Nav2 后端）
  - `slam_toolbox`（建图）
  - `robot_localization`（EKF）
  - `onnxruntime`（`/yolo` 页面与 ONNX YOLO 推理；树莓派用 aarch64 wheel，见 §5.12）
  - `ultralytics`（可选：目标搜索加载 `.pt` 权重的旧路径）
- 消息包：`software/custom_msgs`（ament_cmake）

> 原 v1 依赖 `audio_common_msgs`、`torch`、`librosa`、`pydantic`、`loguru`，这些不在
> Humble 基础安装中。现已改为自定义 `AudioData`、numpy 特征、rclpy/stdlib logging。

---

## 2. 构建

```bash
cd /path/to/rush-mog
mkdir -p ~/rush_mog_ws/src
ln -sfn "$(pwd)/software/edge_server" ~/rush_mog_ws/src/edge_server
ln -sfn "$(pwd)/software/custom_msgs" ~/rush_mog_ws/src/custom_msgs

cd ~/rush_mog_ws
source /opt/ros/humble/setup.bash
colcon build --packages-select custom_msgs edge_server --symlink-install
source install/setup.bash
```

修改源码后重新 `colcon build --packages-select custom_msgs edge_server`。

修改增量构建部署：
```bash
cd /mnt/f/CODE/rush-mog

rsync -avz --delete \
  --exclude='__pycache__' --exclude='.pytest_cache' --exclude='.venv' --exclude='.idea' \
  software/edge_server/ \
  ubuntu@$EDGE_SERVER_IP:/opt/edge_server/src/edge_server/

rsync -avz --delete \
  --exclude='__pycache__' --exclude='.pytest_cache' --exclude='.venv' --exclude='.idea' \
  software/custom_msgs/ \
  ubuntu@$EDGE_SERVER_IP:/opt/edge_server/src/custom_msgs/

# 注意：远端登录 shell 是 zsh，必须显式用 bash -lc 包一层

ssh ubuntu@$EDGE_SERVER_IP 'bash -lc "
  source /opt/ros/humble/setup.bash &&
  cd /opt/edge_server &&
  colcon build --packages-select custom_msgs edge_server &&
  sudo systemctl restart edge_server
"'

# 只改了 `edge_server` 的 Python/网页、没有改消息时，可以只构建 `edge_server`：

ssh ubuntu@$EDGE_SERVER_IP 'bash -lc "
  source /opt/ros/humble/setup.bash &&
  cd /opt/edge_server &&
  colcon build --packages-select edge_server &&
  sudo systemctl restart edge_server
"'

```

---

## 3. 启动

当前只保留两个启动入口：**实车 systemd** 和 **本地仿真**。节点名统一在
`edge_server/launch_nodes.py` 公共清单维护。

| 入口 | launch 文件 | 说明 |
|---|---|---|
| systemd | `deploy.launch.py` | `edge_server.service`：`edge_server_node` + `health_monitor_node`（80/8080/8090） |
| systemd | `autonomy.launch.py` | `rush-mog-autonomy*.service`：业务节点 + 可选 `start_slam` / `start_depth_scan` |
| systemd 驱动 | `astra.launch.py` / `lidar.launch.py` | `rush-mog-camera.service` / `rush-mog-lidar.service` |
| 仿真 | `sim.launch.py` | `body_sim` + `sim_sensors` + 基础节点 + autonomy 业务 + slam |

### 3.1 实车入口（systemctl）

运行配置由 `/opt/edge_server/config/deploy.yaml` 继承安装目录 `robot.yaml`，安装、发布、
systemd 单元与排障见 [`docs/DEPLOY.md`](docs/DEPLOY.md)。

```bash
# 网页/图传/串口 + 健康网关
sudo systemctl start edge_server
# 自主找人/找物栈（含 slam_toolbox；雷达不可用时用 rush-mog-autonomy-depth）
sudo systemctl start rush-mog-autonomy
# 相机/雷达驱动服务
sudo systemctl start rush-mog-camera rush-mog-lidar

sudo systemctl status edge_server rush-mog-autonomy rush-mog-camera rush-mog-lidar
```

`edge_server_node`（`base_port:=/dev/ttyAMA1`，配置在 `robot.yaml`）提供：
- 80 端口手柄页、dashboard、`/cmd`、`/status`、`/api/*`；8080 提供 MJPEG；
- 树莓派 UART 直连 STM32 USART3，115200 8N1，发送 ASCII 方向+PWM 命令，
  解析 `$B,...` 四轮编码器遥测；
- 发布 `/odom`、`/joint_states`、`/base/status`，订阅 `/cmd_vel`；网页手动控制优先，
  超时/急停/遥测超时自动停车。

`autonomy.launch.py` 默认启动业务节点与 `slam_toolbox`；可用 `start_slam:=false` 关闭，
`start_depth_scan:=true` 用深度图生成 `/scan`。相机/雷达由独立 systemd 服务提供，
配置见 `robot.yaml` 的 `lidar.*` / `camera.*`、`edge.speaker.*` 等。

### 3.2 仿真入口

`debug.yaml` / `sim.yaml` 都继承 `robot.yaml`；仿真固定用 `sim.yaml`，端口由
`sim.launch.py` 环境变量设为 8081/8082/8091。桌面假数据联调可用
`sim.launch.py config_file:=.../debug.yaml start_sensors:=false`。

```bash
ros2 launch edge_server sim.launch.py
# 或：
ros2 launch edge_server sim.launch.py config_file:=/path/to/sim.yaml
```

仿真节点：`body_sim`（PTY STM32）+ `sim_sensors_node`（/scan、相机、IMU、目标真值）
+ 基础节点（`edge_server_node` / `health_monitor_node` / VLA 链路）+ autonomy 业务
（含 `slam_toolbox`）。完整说明见 [`docs/SIMULATION.md`](docs/SIMULATION.md)。

---

## 4. 节点

| 节点 | 职责 |
|---|---|
| `center_bridge_node` | image/laser/odom 软同步；audio/joint/imu 最近值缓存 |
| `vla_inference_node` | 多模态预处理 + Center 远程 SmolVLA（规则桩兜底），发布意图/结果 |
| `action_generator_node` | 单步意图 → `/cmd_vel_raw`，发布前安全校验 |
| `safety_manager_node` | 障碍/数据/电量/定位/急停 → `/center/safety_state`、`/safety/cmd_vel_override` |
| `task_manager_node` | 状态机、`/center/execute_task`、`/center/execute_mission`、`/center/set_mode` |
| `velocity_mux_node` | 多源速度仲裁 → `/cmd_vel` |
| `localization_node` | 位姿选择、定位健康度、`/center/set_initial_pose` |
| `map_manager_node` | `/map` 消费、前沿、`/center/map_control`、PGM/YAML 存图 |
| `navigation_node` | `/center/navigate_to`，Nav2/直航后端 |
| `target_detector_node` | 颜色/YOLO 检测、深度/激光/bbox 测距、map 投影、跟踪 |
| `object_search_node` | `/center/explore`、`/center/search_object` |
| `scenario_node` | 场景编排（L3）：统一意图路由 + `ScenarioRuntime`，组合找物/跟随/取物；发布 `/center/scenario_status` |
| `lidar_node` | LD19/D6 串口驱动：UART4 → `/scan`，可选 `base_link→laser_link` TF、`/lidar/status` |
| `edge_server_node` | Pi Edge Server：80 网页/API、8080 MJPEG、STM32 串口、悬崖状态、蓝牙音箱/语音播报、HFP 录音与 `/edge/audio`、树莓派电源监控、`/odom`、`/joint_states`、`/base/status`、`/body/cliff_status`、`/body/audio_status`、`/body/mic_status`、`/body/power_status` |
| `imu_node` | Pi I2C 直连 ICM-45686 → `/imu/data` |
| `health_monitor_node` | 节点/设备健康、`/center/health`、`/center/healthcheck`、HTTP `:8090` |

---

## 5. 接口

### 5.1 话题（主要）

| 话题 | 类型 | 方向 |
|---|---|---|
| `/camera/color/image_raw` | `sensor_msgs/Image` | 发布（Astra/相机驱动）/订阅 |
| `/camera/depth/image_raw` | `sensor_msgs/Image` | 发布（Astra 驱动）/订阅（深度测距） |
| `/camera/color/camera_info` | `sensor_msgs/CameraInfo` | 订阅（自动更新内参） |
| `/scan` | `sensor_msgs/LaserScan` | 发布（lidar_node）/订阅 |
| `/edge/radar` | `sensor_msgs/LaserScan` | 订阅（仿真兼容） |
| `/lidar/status` | `std_msgs/String` | 发布（雷达串口/CRC/扫描状态，1 Hz） |
| `/body/cliff_status` | `std_msgs/String` | 发布（STM32 悬崖掩码/左右状态，1 Hz） |
| `/camera/color/image_raw`、`/edge/video` | `sensor_msgs/Image` | 订阅 |
| `/edge/audio` | `custom_msgs/AudioData` | 发布（录音时 10 Hz PCM）/订阅（bridge） |
| `/odom`、`/robot/odometry` | `nav_msgs/Odometry` | 订阅 |
| `/imu/data` | `sensor_msgs/Imu` | 订阅 |
| `/joint_states` | `sensor_msgs/JointState` | 订阅 |
| `/arm/joint_states` | `sensor_msgs/JointState` | 订阅/发布（`edge_server_node` 由 ESP32 HTTP 遥测发布，健康检查/VLA 使用） |
| `/body/say` | `std_msgs/String` | 订阅（文本 -> TTS -> 蓝牙音箱） |
| `/body/audio_status` | `std_msgs/String` | 发布（音箱状态 JSON，1 Hz；健康检查 speaker） |
| `/body/mic_status` | `std_msgs/String` | 发布（麦克风状态 JSON，1 Hz；健康检查 microphone） |
| `/body/power_status` | `std_msgs/String` | 发布（树莓派电源状态 JSON，1 Hz；健康检查 power） |
| `/edge/scenario_command` | `std_msgs/String` | 订阅（通用场景指令 JSON `{text, source, request_id}`；文本/语音统一入口） |
| `/edge/voice_command` | `std_msgs/String` | 订阅（兼容：语音文本 -> 场景编排层） |
| `/center/scenario_status` | `std_msgs/String` | 发布（场景状态 JSON，1 Hz，TRANSIENT_LOCAL；`GET /api/scenario` 数据源） |
| `/battery_state` | `sensor_msgs/BatteryState` | 订阅 |
| `/base/status` | `std_msgs/String` | 发布/订阅（STM32 遥测 JSON） |
| `/map` | `nav_msgs/OccupancyGrid` | 订阅/发布 |
| `/amcl_pose` | `geometry_msgs/PoseWithCovarianceStamped` | 订阅 |
| `/center/synced_data` | `custom_msgs/SyncedSensorData` | 发布 |
| `/center/robot_state` | `custom_msgs/RobotState` | 发布 |
| `/center/action_intent` | `custom_msgs/ActionIntent` | 发布 |
| `/center/inference_result` | `custom_msgs/InferenceResult` | 发布 |
| `/center/status` | `custom_msgs/SystemStatus` | 发布 |
| `/center/mission_status` | `custom_msgs/MissionStatus` | 发布 |
| `/center/safety_state` | `custom_msgs/SafetyState` | 发布 |
| `/center/map_info` | `custom_msgs/MapInfo` | 发布 |
| `/center/frontiers` | `custom_msgs/FrontierList` | 发布 |
| `/center/pose` | `geometry_msgs/PoseWithCovarianceStamped` | 发布 |
| `/center/localization_status` | `custom_msgs/LocalizationStatus` | 发布 |
| `/center/nav_status` | `custom_msgs/NavStatus` | 发布 |
| `/center/target_detections` | `custom_msgs/TargetList` | 发布 |
| `/center/search_status` | `custom_msgs/SearchStatus` | 发布 |
| `/center/velocity_status` | `custom_msgs/VelocityMuxStatus` | 发布 |
| `/center/health` | `custom_msgs/HealthStatus` | 发布（1 Hz，TRANSIENT_LOCAL） |
| `/cmd_vel` | `geometry_msgs/Twist` | 发布（唯一最终出口） |
| `/cmd_vel_raw` | `geometry_msgs/Twist` | 发布（VLA） |
| `/nav/cmd_vel` | `geometry_msgs/Twist` | 发布（导航） |
| `/safety/cmd_vel_override` | `geometry_msgs/Twist` | 发布（安全） |
| `/arm/trajectory` | `trajectory_msgs/JointTrajectory` | 发布/订阅（`action_generator_node` 发布；`edge_server_node` 订阅并按底盘互锁经 HTTP 长连接下发 ESP32） |
| `/task/request` | `custom_msgs/TaskRequest` | 发布/订阅 |
| `/center/mission_request` | `custom_msgs/TaskRequest` | 订阅 |

### 5.2 服务

| 服务 | 类型 | 说明 |
|---|---|---|
| `/center/set_mode` | `custom_msgs/SetMode` | `auto` / `manual` / `reverse` |
| `/center/emergency_stop` | `custom_msgs/EmergencyStop` | 急停/解除 |
| `/center/map_control` | `custom_msgs/MapControl` | `start`/`stop`/`save`/`load`/`reset` |
| `/center/set_initial_pose` | `custom_msgs/SetInitialPose` | 设置 AMCL 初始位姿 |
| `/center/healthcheck` | `custom_msgs/HealthCheck` | 全部/指定设备健康快照 |

### 5.3 Action

| Action | 说明 |
|---|---|
| `/center/execute_task` | VLA 单步；指令命中任务关键词时自动转长任务 |
| `/center/execute_mission` | `map`/`explore`/`search`/`navigate`/`return_home` |
| `/center/navigate_to` | 到点导航（Nav2/直航） |
| `/center/explore` | 前沿探索到覆盖率 |
| `/center/search_object` | 搜索目标并接近 |

示例：

```bash
# 前进（VLA）
ros2 action send_goal /center/execute_task custom_msgs/action/ExecuteTask \
  "{task_id: demo1, instruction: 前进}" --feedback

# 找杯子（自动转 search 长任务）
ros2 action send_goal /center/execute_task custom_msgs/action/ExecuteTask \
  "{task_id: find_cup, instruction: 找杯子}" --feedback

# 建图并保存
ros2 action send_goal /center/execute_mission custom_msgs/action/ExecuteMission \
  "{mission_id: map1, mission_type: map, target_coverage: 0.9, save_map: true}" --feedback

# 到点导航
ros2 action send_goal /center/navigate_to custom_msgs/action/NavigateTo \
  "{target_pose: {header: {frame_id: map}, pose: {position: {x: 1.0, y: 0.0}, orientation: {w: 1.0}}}, goal_id: g1, timeout_sec: 60.0}" --feedback

# 搜索杯子
ros2 action send_goal /center/search_object custom_msgs/action/SearchObject \
  "{task_id: s1, target_label: cup, max_duration: 120.0}" --feedback
```

### 5.4 健康检查（供 Edge Server / dashboard）

详细契约、字段语义和接入示例见 [`docs/HEALTHCHECK.md`](docs/HEALTHCHECK.md)。主接口：

```bash
# 详细健康（HTTP 200 只代表数据可读；机器健康看 body.status/healthy/ready）
curl -s http://127.0.0.1:8090/ros/health | python3 -m json.tool

# 存活/就绪探针
curl -s http://127.0.0.1:8090/ros/healthz
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8090/ros/readyz

# 单设备 / 不返回 metrics
curl -s http://127.0.0.1:8090/ros/health/devices/lidar | python3 -m json.tool
curl -s 'http://127.0.0.1:8090/ros/health?include_metrics=false' | python3 -m json.tool
```

参数查看/修改（运行时生效，重启回 YAML）：

```bash
curl -s http://127.0.0.1:8090/ros/params | python3 -m json.tool
curl -X POST http://127.0.0.1:8090/ros/params \
  -H 'Content-Type: application/json' \
  -d '{"updates":{"publish_rate":2.0,"device.lidar.timeout_sec":2.0}}'
```

ROS 原生接口：

```bash
ros2 topic echo /center/health --once
ros2 service call /center/healthcheck custom_msgs/srv/HealthCheck \
  "{device_ids: [camera, lidar], include_metrics: false}"
```

- 默认监听 `127.0.0.1:$EDGE_SERVER_HEALTH_PORT`；由同机 Edge Server 代理；跨机监控时用
  `EDGE_SERVER_HEALTH_BIND_HOST=0.0.0.0` 并设置 `health.http.api_key`。
- 设备参数（频率/超时/必需）与 health monitor 参数可在 dashboard 的 ROS 参数抽屉直接修改。
- 设备清单在 `health.devices` 配置：camera/lidar/imu/microphone/speaker/arm/base/battery/power/odom。
- 音箱由 `edge_server_node` 发布 `/body/audio_status`，`online=false` 时显示 `degraded`；
  机械臂由 `edge_server_node` 根据 ESP32 `POST /api/arm/telemetry` 遥测发布 `/arm/joint_states`
  （ESP32 在线、ready 且遥测新鲜时才发布，否则保持 `unknown`/超时，不伪造 `ok`）；
  `GET /api/arm` 与 `/api/body` 的 `arm` 字段提供明细。
- 整体状态：`ok` / `starting` / `degraded` / `error` / `disabled`；
  `ready=true` 表示可接新任务（`ok`/`degraded` 且未急停）。

### 5.5 Edge Server HTTP API（80/8080）

手柄页、dashboard 和移动端只访问 Pi Edge Server：

| 路径 | 说明 |
|---|---|
| `GET /`、`GET /dashboard.html` | 手柄页 / 数字孪生页面及静态资源 |
| `POST /cmd` | 手柄底层控制：`button:` / `stick:` / `raw:` |
| `GET /status` | Pi 运行状态、串口/ROS/相机/运动状态（含当前指令 `motion`） |
| `GET /api/body` | STM32 编码器遥测快照 + 当前指令/来源/持续时长 + 机械臂 `arm` 快照（轮询/兜底） |
| `GET /api/arm` | 车载机械臂状态：ESP32 遥测、角度/ROS 关节换算、底盘互锁原因 |
| `GET /api/arm/stream` | **ESP32 机械臂 HTTP 长连接命令流**（`application/x-ndjson`，hello/cmd/ping） |
| `POST /api/arm/telemetry` | ESP32 机械臂遥测上报（JSON；HTTP keep-alive） |
| `GET /api/body/stream` | SSE 实时推送 `/api/body` 同构数据（约 20Hz，`text/event-stream`）；dashboard 优先使用，失败自动回退 250ms 轮询 |
| `GET /api/radar` | dashboard 雷达地图：降采样 `/map` + `/scan` + `/center/pose` 快照 |
| `GET /api/events?limit=N` | 最近 N 条运行事件（命令、串口连接、急停、租约超时） |
| `GET /api/speaker` | 蓝牙音箱连接/A2DP sink/TTS/播放队列状态 |
| `POST /api/speaker/{connect,say,play,volume,stop}` | 连接音箱、TTS 播报、播放 `audio_dir` 文件、音量、停止 |
| `GET /api/microphone` | HFP 麦克风能力/输入源/录音状态/最近录音 |
| `POST /api/microphone/{start,stop,play,volume,list}` | 开始/停止录音、回放、音量、录音列表 |
| `GET /api/microphone/recordings[/{name}]` | 录音列表 / 下载 WAV |
| `GET /api/power` | 树莓派欠压/降频/温度/核心电压状态 |
| `GET /yolo` | YOLO 识别页（实时画面叠框、阈值/帧率/模型信息；/yolo.html 的干净地址） |
| `GET /api/yolo` | YOLO 状态：开关、模型、参数、最近一次统计 |
| `GET /api/yolo/detections` | 最新检测框 + 帧尺寸/推理耗时；网页轮询即续租（停止轮询自动停推理） |
| `POST /api/yolo` | 识别开关/参数：`enabled`、`conf`、`iou`、`fps`、`max_det`、`reset` |
| `POST /api/command` | **统一命令入口**：`{command,args}` / `{commands:[...]}` / `{text}`（两层命令，见 §5.13） |
| `GET /api/command` | 最近命令（`?limit=`，含回执状态） |
| `GET /api/command/{id}` | 单条命令状态（本地结果 / 场景节点回执） |
| `GET /api/command/catalog` | 两层命令目录（参数 schema、可用性） |
| `GET /api/scenario` | 场景状态快照 + `/center/scenario_status` 最近一帧（只读） |
| `GET /api/modules` | Edge + 同机 ROS 子系统 + 外部模块（CENTER） |
| `GET/POST /api/modules/edge/params` | Edge 参数（运动保活、图传帧率） |
| `GET /api/modules/{id}/health|params` | 代理 ROS（同机）/CENTER（外部） |
| `POST /api/modules/report` | CENTER 等外部模块上报（`edge`/`ros` 保留） |
| `POST /api/center/handshake` | Center Server 启动/心跳握手，记录 IP、端口、`infer_url` |
| `GET /api/center` | 最近一次 CENTER 握手快照（VLA 节点据此发现推理地址） |
| `GET /stream`（8080） | ROS 相机的 MJPEG；80 端口返回 302 |
| `GET /model/{name}` | 模型目录只读下载（如 `yolov8n.onnx`）；30 天缓存 |

完整 OpenAPI 定义见 [`software/api.yaml`](../api.yaml)；实现见
`edge_server/edge_web.py`、`edge_server/edge_control.py` 和
`ros_nodes/edge_server_node.py`。

> **缓存策略**：`/`、`/dashboard.html`、`/yolo`、`web/*` 静态资源和 `/model/*`
> 统一 `Cache-Control: public, max-age=2592000`（30 天）；dashboard 的实时流
> （MJPEG/SSE）和定时刷新数据（`/api/*`、`/status`）仍是 `no-store`。
> 改页面/脚本后浏览器要 **Ctrl-F5** 强刷，或改文件名/加 `?v=` 破缓存。

#### 5.5.1 CENTER 握手与 VLA 地址发现

`EdgeHttpApp` 内置一个**内存模块注册表**（最多 8 个外部模块）：

1. Center Server 启动后 `POST /api/center/handshake`（JSON 或表单），字段见
   [`center_server/deploy/DEPLOY.md`](../center_server/deploy/DEPLOY.md)；
2. Edge 以 TCP 对端 IP 为准（忽略 payload 的 `ip`），按 `infer_port`/`infer_path`
   生成 `infer_url`，记录 `base_url`、health/params 地址和模型 `meta`；
3. `vla_inference_node` 按 `vla_engine.remote.discovery_url`（部署时由
   `EDGE_SERVER_IP` + `EDGE_SERVER_HTTP_PORT` 拼成 `http://<edge-ip>/api/center`；
   仿真固定 8081）拉取地址，调用 Center
   `/v1/infer`；发现失败/超时/HTTP 错误时按 `retry_after_sec` 降级到规则桩；
4. Center 每 `interval_sec` 发 `heartbeat`，Edge 重启或注册表被清空后可自动恢复。

```bash
# 查看 CENTER 是否已握手（含 IP/端口/推理地址/新旧程度）
curl -s http://127.0.0.1/api/center | python3 -m json.tool
# 伪装一次握手（联调用；正式由 Center 自动发送）
curl -X POST http://127.0.0.1/api/center/handshake \
  -H 'Content-Type: application/json' \
  -d '{"module":"center","health_port":8000,"infer_port":8000}'
```

> 注册表只在内存中，Edge 重启后等待 Center 的下一次 heartbeat（默认 ≤10s）。
> 旧版上报脚本 `software/tools/edge_link.py` 仍可用 `/api/modules/report` 兼容，
> 但推荐由 Center Server 内置握手替代（少一个常驻进程）。

### 5.6 蓝牙音箱与语音播报（NewMine / HONOR AM510）

`edge_server_node` 内置 `SpeakerManager`，按 `edge.speaker.model` 选择型号
（默认 `newmine`，可切 `am510`），自动搜索/配对/信任/连接；连接成功后等待
PipeWire 创建 sink 并设为默认输出；断线后每 `connect_interval_sec` 秒重试。
dashboard 的“型号”下拉和 `POST /api/speaker/model` 可运行时切换，切换后自动
断开旧设备、重启用户级 WirePlumber（清理旧 card/profile）并重连；重启服务后
回到 config 里的 `model`。

型号在 `edge.speaker.models` 中定义（`label` / `device_name` / `device_mac` /
`force_a2dp`）。只有 `force_a2dp=true` 的型号（AM510）才会在只有 HFP sink 时
主动执行 `pactl set-card-profile ... a2dp-sink`；NewMine 保持“有 bluez sink 就用”，
避免反复切 profile 造成断连。首次配对前要 `bluetoothctl pairable on`，否则适配器
可能不持久化 link key（`Store hint: No`）。

sink 就绪后，`keepalive=true`（默认）会用 `pacat` 持续送 48 kHz 立体声、
±128 LSB 的 dither（不是全 0，避免音箱把数字静音当成空闲而自动 mute，吞掉下一条
播报的第一个字）；录音切 HFP 时流退出，恢复 A2DP 后自动重启。不需要保活时设
`keepalive: false`。

主机依赖（Ubuntu 22.04 / Pi 4B）：

```bash
sudo apt-get install -y pipewire pipewire-pulse wireplumber \
  libspa-0.2-bluetooth pulseaudio-utils alsa-utils espeak-ng
sudo loginctl enable-linger ubuntu
sudo -u ubuntu XDG_RUNTIME_DIR=/run/user/1000 \
  systemctl --user enable --now pipewire pipewire-pulse wireplumber
```

`edge_server.service` 需要把用户会话环境传给播放器（部署机已配置）：

```ini
Environment=XDG_RUNTIME_DIR=/run/user/1000
Environment=PULSE_SERVER=unix:/run/user/1000/pulse/native
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
```

配置（`edge.speaker`）：

| 参数 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false`（`robot.yaml` 为 `true`） | 总开关 |
| `model` | `newmine` | 默认型号；`newmine` / `am510`，dashboard 可运行时切换 |
| `models.<id>.device_name` | 内置 | 该型号的蓝牙名；先用 `bluetoothctl devices` 确认 |
| `models.<id>.device_mac` | 空 | 该型号 MAC，填了可跳过扫描、快速重连 |
| `models.<id>.force_a2dp` | newmine=false / am510=true | 只有 HFP sink 时是否主动切 A2DP |
| `keepalive` | `true` | 持续给 A2DP sink 送极低电平 dither，防休眠/防静音 mute |
| `auto_connect` | `true` | 后台自动重连 |
| `recover_wireplumber` | `true` | `profile-unavailable` 时重启用户级 WirePlumber |
| `recover_wait_sec` | `15` | 重启 WirePlumber 后等待 A2DP endpoint 注册的秒数 |
| `connect_interval_sec` | `20` | 巡检/重试周期 |
| `volume` | `70` | 首次连接音量 0..100 |
| `audio_dir` | `~/.local/share/rush-mog/audio` | `POST /api/speaker/play` 允许的目录 |
| `say_topic` / `status_topic` | `/body/say` / `/body/audio_status` | ROS 话题 |
| `playback_latency_ms` | `250` | paplay 请求缓冲，降低蓝牙抖动卡顿 |
| `tts.backend` | `auto`（`robot.yaml` 为 `edge-tts`） | `edge-tts` / `espeak-ng` / `none` |
| `tts.pre_roll_ms` | `450`（`robot.yaml` 为 `700`） | TTS 前补静音，避免 A2DP 唤醒吞掉第一个字 |
| `tts.voice` | `cmn` | espeak-ng 中文音色；英文用 `en-us` |

`edge-tts` 中文更自然，需要 `ffmpeg`（apt）和 `pip install edge-tts`，并保持联网；
失败会自动回退 `espeak-ng`。espeak 输出会先转成 48kHz stereo，避免播放时做
22050→48000 的非整数倍实时重采样，减少卡顿/失真。

TTS 使用独立的 `_synth_loop` 预合成：当前一条还在播放时，下一条已经合成好，
连续播报之间只剩 `pre_roll_ms` 和播放器启动时间；keepalive 也统一用 48kHz
stereo，避免和 TTS 流切换时重新协商采样率、吞掉第一个字。

常用短语（机器人已启动/已到达目标点/请注意避让/任务完成）在启动时预合成到
`<audio_dir>/tts_cache`；dashboard 输入停顿 450ms 会调 `POST /api/speaker/prepare`
提前合成当前文本。`say` 命中缓存时不再等 edge-tts，实测开始播放约 0.06s
（再加上文件内预滚，`robot.yaml` 为 700ms）。

> 旧配置仍兼容：没有 `model` 时按 `device_name` 推断型号，
> `device_name`/`device_mac`/`device_aliases` 继续生效。

接口示例：

```bash
curl -s http://$EDGE_SERVER_IP/api/speaker | python3 -m json.tool
curl -X POST http://$EDGE_SERVER_IP/api/speaker/connect
curl -X POST http://$EDGE_SERVER_IP/api/speaker/say \
  -H 'Content-Type: application/json' -d '{"text":"机器人已启动"}'
curl -X POST http://$EDGE_SERVER_IP/api/speaker/volume \
  -H 'Content-Type: application/json' -d '{"volume":60}'
ros2 topic pub --once /body/say std_msgs/msg/String "{data: 已到达目标点}"
```

dashboard 的「蓝牙音箱与语音播报」面板提供连接、停止、音量、文字播报和快捷短语；
状态同时发布到 `/body/audio_status`，health monitor 用 `online` 字段判断音箱
`ok`/`degraded`。

### 5.7 蓝牙麦克风（HFP）

`NewMine` / `HONOR AM510` 都是音箱+麦克风一体设备：A2DP 只负责播放，麦克风在
HFP/HSP profile 下才可用。
`MicrophoneManager` 在录音开始前把 PipeWire card 从 `a2dp-sink-*` 切到
`headset-head-unit`，等待 `bluez_input.<MAC>.headset-head-unit` 输入源，
用 `parec` 读原始 PCM（s16le / 8000 Hz / mono），同时：

- 写 WAV 到 `edge.speaker.microphone.record_dir`（默认 `<audio_dir>/mic`）；
- 每 `chunk_ms`（默认 100ms，10 Hz）发布 `custom_msgs/AudioData` 到 `/edge/audio`；
- 停止后自动恢复原 A2DP profile，语音播报恢复高音质输出。

录音期间输出会临时变成 HFP mono（8 kHz），这是蓝牙协议限制；如果此时播 TTS，
会走 HFP sink。录音最长 `max_duration_sec`（默认 60s），到点自动停止。

配置（`edge.speaker.microphone`）：

| 参数 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true`（默认 config 为 false） | 总开关 |
| `record_dir` | 空 = `<audio_dir>/mic` | 录音目录，只允许此目录内文件 |
| `sample_rate` / `channels` | `8000` / `1` | HFP 窄带 PCM |
| `chunk_ms` | `100` | ROS AudioData 帧长度 |
| `max_duration_sec` | `60` | 单次录音上限 |
| `volume` | `100` | 麦克风输入音量 0..100 |
| `gain` | `3.0` | 软件增益 1.0..8.0，HFP 麦克风偏小时调大（默认 +9.5dB） |
| `topic` / `status_topic` | `/edge/audio` / `/body/mic_status` | ROS 话题 |

```bash
curl -s http://$EDGE_SERVER_IP/api/microphone | python3 -m json.tool
curl -X POST http://$EDGE_SERVER_IP/api/microphone/start   -H 'Content-Type: application/json' -d '{"duration":10}'
curl -X POST http://$EDGE_SERVER_IP/api/microphone/stop
curl -s http://$EDGE_SERVER_IP/api/microphone/recordings
curl -OJ http://$EDGE_SERVER_IP/api/microphone/recordings/mic-20261114-123901-694.wav
curl -X POST http://$EDGE_SERVER_IP/api/microphone/play   -H 'Content-Type: application/json' -d '{"file":"mic-20261114-123901-694.wav"}'
```

ROS 侧录音时可以直接用 `ros2 topic hz /edge/audio`（约 10 Hz）确认；
`health_monitor_node` 用 `/body/mic_status` 的 `online` 判断麦克风
`ok`/`degraded`。dashboard 的同一面板提供开始/停止/下载/回放。

### 5.8 树莓派电源监控（电源及转换板）

“电源及转换板”模块的状态直接取树莓派电源监控：

- `vcgencmd get_throttled`：firmware 的欠压/降频/温度限制位；
- `/sys/class/hwmon/hwmon*/in0_lcrit_alarm`（`rpi_volt`）：当前低电压告警；
- `vcgencmd measure_volts core`、`measure_temp`：辅助展示；
- `/proc/device-tree/model`：板卡型号。

状态语义：

| 条件 | status |
|---|---|
| 当前欠压（`0x1` 或 alarm=1） | `error` |
| 当前降频/限流/软温度限制 | `degraded` |
| 仅历史位（`0x10000`/`0x40000`/`0x80000`） | `ok` + `warning=true` |
| 无欠压/降频 | `ok` |

`0x50000` 是本次部署实测值：表示启动后曾发生过欠压和降频，但当前已恢复，
所以 dashboard 电源模块显示 `ok`，详情标注“历史欠压已恢复”，
`/api/power` 的 `warning=true`、`throttled_raw="0x50000"`。

配置（`edge.power`）：

| 参数 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false`（robot/deploy 为 true） | 总开关 |
| `sample_interval_sec` | `2.0` | 读取缓存周期 |
| `status_rate_hz` | `1.0` | `/body/power_status` 发布频率 |
| `status_topic` | `/body/power_status` | ROS 状态 JSON |
| `model_path` / `alarm_path` | Pi 默认路径 | 可覆盖 sysfs 路径 |
| `vcgencmd` | `vcgencmd` | 命令名/路径 |

```bash
curl -s http://$EDGE_SERVER_IP/api/power | python3 -m json.tool
# 关键字段：status, healthy, warning, undervoltage, throttled_raw,
#           core_voltage_v, temperature_c
```

dashboard 的 BOM「电源及转换板」卡片使用该状态；health monitor 的 `power`
设备读取 `/body/power_status`，电源异常时整体健康会降级。

### 5.9 Astra Pro 深度相机

Astra Pro 同时提供 RGB 和深度。**驱动要按型号选**：初代 Astra Pro（`2bc5:0403` + `2bc5:0501`）
必须用 legacy `astra_camera`（OpenNI2 + libuvc）；apt 里的 `ros-humble-orbbec-camera`（Orbbec SDK 2.x）
驱动不了它（报 `Device response size(0) < response header size(10)` 并 11 s 一次 reset），
只适用于 Astra Pro Plus / Astra 2 / Gemini 等新机型。两个驱动可共存，`astra.launch.py` 自动优先 legacy。

本包提供：

- `launch/astra.launch.py`：Astra 驱动 + `base_link → camera_link` 静态 TF；
- `target_detector_node` 订阅深度图，bbox 中心区域中值测距；
- health `depth_camera` 监控 `/camera/depth/image_raw`；
- dashboard 的「深度相机」硬件卡片。

安装（初代 Astra Pro）：

```bash
# 1) 依赖 + legacy 驱动源码（实测版本 f7e71d9，2023-11-08）
sudo apt-get install -y libuvc-dev libgflags-dev ros-humble-image-geometry \
  ros-humble-image-transport ros-humble-tf2-eigen ros-humble-rclcpp-components \
  ros-humble-camera-info-manager
cd /opt/edge_server/src && git clone https://github.com/orbbec/ros2_astra_camera.git
cd /opt/edge_server && bash -lc 'source /opt/ros/humble/setup.bash && \
  colcon build --packages-select astra_camera_msgs astra_camera --cmake-args -DCMAKE_BUILD_TYPE=Release'

# 2) udev：建 /dev/astra_pro 并置 0666
sudo apt install ros-humble-orbbec-camera          # 只为拿 99-obsensor-libusb.rules；也可用 legacy 的 56-orbbec-usb.rules
sudo cp /opt/ros/humble/share/orbbec_camera/udev/99-obsensor-libusb.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules && sudo udevadm trigger
ls -l /dev/astra_pro
```

新机型（Astra Pro Plus / Gemini）只装 `ros-humble-orbbec-camera` 即可，不需要 legacy 驱动。

Astra Pro 是 USB 2.0 设备，插主机 USB 口，**不要经 Hub**，峰值约 0.8A。
帧率有硬约束：**彩色 640×480 只支持 30 / 15 fps**（写 10 fps 会让 libuvc 报
`Invalid mode` 并让驱动空指针段错误）；本包默认彩色 15、深度 15。启动：

```bash
ros2 launch edge_server astra.launch.py     # 单独验证相机驱动
sudo systemctl restart rush-mog-camera     # 实车由 systemd 服务常驻
```

关键话题：

| 话题 | 说明 |
|---|---|
| `/camera/color/image_raw` | RGB，Edge MJPEG / 目标检测 |
| `/camera/depth/image_raw` | 深度 `16UC1`（mm）或 `32FC1`（m） |
| `/camera/color/camera_info` | 彩色内参，自动更新 localizer |
| `/camera/depth/camera_info` | 深度内参 |

`astra.launch.py` 默认 `depth_registration:=true`（深度对齐到彩色），
`enable_point_cloud:=false`（Pi 4B 省 CPU）。如果厂家驱动不支持对齐，
把 `prefer_depth` 设为 false，深度分支会回退到激光/bbox 估距。

TF 默认 `base_link → camera_link` 为 `x=0.08, y=0, z=0.22`，按实际安装位置改
`astra.launch.py` 的 `tf_*` 参数，或用 `tf2_echo` 校验。

验收：

```bash
ros2 topic hz /camera/color/image_raw                 # Pi 4B 约 7–10 Hz；x86 约 15 Hz
ros2 topic hz /camera/depth/image_raw                 # 实测 ≈27 Hz（设备按支持集协商）
ros2 topic echo /camera/depth/image_raw --once --field encoding   # 16UC1（mm）
ros2 run tf2_ros tf2_echo base_link camera_link
curl -s -o /dev/null -w 'stream=%{http_code}\n' http://$EDGE_SERVER_IP:8080/stream   # 200
curl -s http://$EDGE_SERVER_IP/api/modules/ros/health | python3 -m json.tool | grep -A3 depth_camera
```

### 5.10 场景编排（找物 / 跟随 / 取物）

> 需要自主栈 `autonomy.launch.py`（`rush-mog-autonomy.service`）；systemd 的
> `deploy.launch.py` 只起网页 + 健康检查，不含场景节点及其依赖。

架构与场景编排见 [`docs/DESIGN.md`](docs/DESIGN.md) §2：
L1 平台/驱动、L2 能力（原子 + 组合）、L3 场景编排只负责
“听懂 → 调能力 → 播报结果”。场景输出 `ScenarioEffect`，由
`skill_executor.py` 统一翻译成 Action/Service/Topic；新增场景只写纯逻辑状态机。

> **HTTP 页面的文字指令输入**：手柄页（`index.html`）不再调用浏览器麦克风，
> 而是在手柄下方常驻一个文字输入框。直接打字（或点输入框后用手机键盘自带的 🎤
> 系统听写）再发送即可：与 dashboard 统一走 `POST /api/command`（`{text, source}`），
> 由统一命令层解析成动作/场景命令，**不需要 HTTPS**。想做页面内的语音识别，可以给
> 树莓派接离线 ASR、用机器人自己的蓝牙麦克风收音（需额外模型），再向
> `/api/command` 发文本。
>
> **入口都归一化成 command（见 §5.13）：**

```bash
# 1) 手柄页文字指令框：输入“帮我找一下拖鞋”（POST /api/command）
# 2) 任意 HTTP 客户端（自然语言 -> command）：
curl -X POST -H 'Content-Type: application/json' \
  -d '{"text":"帮我找一下拖鞋","source":"text"}' \
  http://$EDGE_SERVER_IP/api/command
# 也兼容纯文本：curl -X POST -H 'Content-Type: text/plain' \
#   --data '帮我找一下拖鞋' http://$EDGE_SERVER_IP/api/command

# 3) 任意 ASR 节点/脚本（离线 ASR 也可，兼容 ROS 话题）：
ros2 topic pub --once /edge/voice_command std_msgs/msg/String \
  "{data: '帮我找一下拖鞋'}"
```

流程：

```text
/api/command（dashboard / index / HTTP 客户端统一入口）
  -> core/command.py：文本/JSON -> CommandRequest（两层命令）
  -> 本地 atomic（move/vision/camera/speech/system）或 /edge/command
  -> scenario_node（IntentRouter + ScenarioRuntime）
     ├─ 找物/取消 -> FindObjectScenario -> /center/search_object
     ├─ 跟随     -> FollowPersonScenario -> search.object + navigate_to
     ├─ 取物     -> FetchObjectScenario -> search.object + arm.pick/place + navigate_to
     └─ 建图/探索/导航/回家 -> /center/mission_request -> task_manager_node
  -> /body/say（TTS）
  -> /center/scenario_status -> GET /api/scenario（网页状态）
```

**可用说法：**

| 说法 | 行为 |
|---|---|
| `帮我找一下拖鞋` / `拖鞋在哪` / `find my slippers` | 开始搜索 `slipper` |
| `别找了` / `停止寻找` / `取消搜索` | 取消当前搜索并播报 |
| 搜索中再说另一个目标 | 取消旧搜索，切换到新目标 |
| 急停 | 场景节点取消当前场景并播报“已急停，停止…” |
| `跟着我` / `跟紧我` / `follow me` | 跟随人（`person`） |
| `别跟了` / `停止跟随` | 取消跟随 |
| `把杯子拿给我` / `给我拿一下杯子` | 取物（找到 → 抓取 → 返航；机械臂未接入时诚实降级） |
| `去厨房` / `建图` / `探索` / `回家` | 转交 `task_manager` 执行对应 mission |

**播报示例：**“好的，我去找拖鞋。”→“好像看到拖鞋了，我确认一下。”→
“确认是拖鞋，正在靠近。”→“找到拖鞋了，就在前面大约60厘米。”
找不到时：“没有找到拖鞋。”；搜索功能未启动时：“寻找功能还没准备好……”

**目标 label 必须与检测器输出一致：**

- 语音别名在 `instruction.object_labels` 配置，拖鞋的 canonical label 是
  `slipper`（`拖鞋/鞋子/slipper/shoe/...` 都映射到它）；
- 默认 `perception.detector=color` 只适合贴色块/演示，配置里的颜色目标是
  `cup`、`bottle`；检测器没有对应 label 时搜索会超时并播报“没找到”；
- 找拖鞋等 COCO 外类别，推荐用开放词表检测器：
  ```yaml
  perception:
    detector: "yolo_world"
    model_path: "yolov8s-worldv2.pt"
    open_vocab_labels: ["cup", "bottle", "slipper", "remote", "keys", "bag", "phone"]
    targets:
      slipper:
        real_height_m: 0.08
  ```
  需要 `ultralytics` 与权重；缺失时 `make_detector` 自动回退到颜色检测器。
  也可换成自定义 YOLO 模型，只要输出 label 是 `slipper`。

**配置（`scenario` 段）：**

| 参数 | 默认 | 说明 |
|---|---|---|
| `voice_topic` | `/edge/voice_command` | 兼容语音输入 |
| `command_topic` | `/edge/scenario_command` | 通用场景输入（文本/语音） |
| `mission_request_topic` | `/center/mission_request` | 非找物 mission 转交任务管理 |
| `search_action` | `/center/search_object` | 调用的搜索能力 |
| `say_topic` | `/body/say` | TTS 输出 |
| `status_topic` | `/center/scenario_status` | 场景状态 JSON |
| `pose_topic` / `targets_topic` / `safety_topic` | `/center/pose` 等 | 场景事件来源 |
| `enabled` | 全部三类 | 启用 `find_object/follow_person/fetch_object` |
| `follow.*` | 见 `robot.yaml` | 跟随 standoff/丢失/重规划参数 |
| `fetch.*` | 见 `robot.yaml` | 取物 standoff/投放点/机械臂 skill |
| `skills.arm.pick/place.enabled` | `false` | 自动抓取/放置 Action 接入后打开（手动机械臂已可用） |
| `max_duration_sec` | `300` | 单次找物上限 |
| `standoff_distance` | `0.6` | 目标前停距 |
| `announce_start` / `announce_milestones` | `true` | 开始/确认/接近播报 |
| `announce_progress_sec` | `30` | 长搜索进度播报间隔，0 关闭 |

联调验证（无需硬件）：

```bash
# 终端 1：自主栈（fake_slam_robot 提供地图/位姿/cup 目标）
ros2 launch edge_server autonomy.launch.py \
  config_file:=$(pwd)/tests/config_test.yaml \
  start_slam:=false start_perception:=false start_localization:=false \
  start_task_manager:=true
python3 tests/fake_slam_robot.py

# 终端 2：自动检查（找到 + 取消 + 状态链）
python3 tests/voice_scenario_check.py
# RESULT: 3/3 passed

# 新场景链路（假 Action server，覆盖找物/跟随/急停/取物降级/mission）
PYTHONPATH=.:$PYTHONPATH python3 tests/scenario_chain_check.py
# RESULT: 8/8 passed

# 或手动观察：
ros2 topic pub --once /edge/voice_command std_msgs/msg/String "{data: '帮我找一下杯子'}"
ros2 topic pub --once /edge/scenario_command std_msgs/msg/String \
  "{data: '{\"text\":\"跟着我\",\"source\":\"text\"}'}"
ros2 topic echo /body/say
ros2 topic echo /center/scenario_status
```

`tests/test_voice_scenario.py` 覆盖解析/状态机/播报文案；`/api/command` 在
`tests/test_edge_web.py` 中覆盖 raw/form/JSON 三种请求体。

---

### 5.11 无硬件仿真（body_control + edge_server）

小车不在身边时，用协议级 SIL 在 PC 上调：

```bash
cd <ros2_ws>
colcon build --packages-select custom_msgs edge_server
source /opt/ros/humble/setup.bash
source install/setup.bash
ros2 launch edge_server sim.launch.py
```

- `body_sim`：PTY 模拟 STM32 ASCII 命令 + `$B` 编码器遥测；
- `sim_sensors_node`：8m×6m 房间的 `/scan`、合成 `/camera`、`/imu`、
  `/center/target_detections`（真值）和静态 TF；
- 完整 `edge_server` + `slam_toolbox`，场景/导航/安全链路都是真的；
- 端口：网页 `8081`、MJPEG `8082`、健康 `8091`（避开真车 80/8080/8090）。

```bash
# 自动冒烟（sim.launch.py 已启动）
python3 tests/sim_http_check.py
```

已知边界：目标检测是真值、无轮胎/碰撞动力学、不编译固件 C 代码、Gazebo 未附带。
完整说明见[仿真与无硬件调试](docs/SIMULATION.md)。

### 5.12 YOLO 视觉识别（`/yolo`）

浏览器打开 `http://<pi>/yolo`：左边是 MJPEG 实时画面 + 检测框，右边是阈值/帧率、
检测列表和模型信息。推理在 Edge Server 进程内完成（onnxruntime CPU），
浏览器只负责拉结果和画框，与手机/PC 性能无关。

| 项 | 说明 |
|---|---|
| 模型 | `model/yolov8n.onnx`（YOLOv8n COCO，320×320，见 `model/README.md`） |
| 依赖 | `onnxruntime`（Python，aarch64 wheel）；**不需要** torch/ultralytics |
| 配置 | `edge.web.yolo.*`（`model`/`conf`/`iou`/`fps`/`max_det`/`threads`/`idle_timeout_ms`） |
| 性能 | Pi 4B / 2 线程 / 320 输入：约 300–350 ms/帧；默认 1 fps（约多占半个核），2 fps 约 0.9 个核 |
| 自动停止 | 页面每 250 ms 拉一次结果并续租；关页/切后台 15 s 后自动停推理 |

```bash
# 打开识别（网页会做这一步；curl 便于联调）
curl -s -X POST http://<pi>/api/yolo -H 'Content-Type: application/json' \
  -d '{"enabled":true,"conf":0.3,"fps":2}' | python3 -m json.tool
# 拉检测结果（每次调用续租 15 s）
curl -s http://<pi>/api/yolo/detections | python3 -m json.tool
# 关掉识别
curl -s -X POST http://<pi>/api/yolo -H 'Content-Type: application/json' -d '{"enabled":false}'
```

`/api/yolo/detections` 的检测框同时给出像素 `box=[x,y,w,h]`（原始相机分辨率，
640×480）和归一化 `norm=[x,y,w,h]`（0~1）；网页用 `norm` 叠在 480×360 的图传上，
因此图传送不送缩略图都不影响对齐。`state` 为 `idle/loading/ready/error`，
`error`/`hint` 给出缺模型、缺 onnxruntime 等可操作的提示。

安装 onnxruntime（树莓派通常无外网，先在开发机下 wheel）：

```bash
pip download onnxruntime==1.19.2 --only-binary=:all: \
  --platform manylinux_2_28_aarch64 --python-version 310 --abi cp310 \
  --implementation cp --no-deps -d ./wheels
scp wheels/onnxruntime-*.whl ubuntu@<pi>:/tmp/
ssh ubuntu@<pi> 'sudo python3 -m pip install --no-deps /tmp/onnxruntime-*.whl'
```

换模型：把 `.onnx` 放进 `model/`，按需改 `edge.web.yolo.model`；类别名优先读 ONNX
metadata `names`，其次 `model/labels.txt`。模型许可证（COCO 权重 AGPL-3.0）与导出
命令见 [`model/README.md`](model/README.md)。

> 手柄页（`/`）右下角 🦞 是快捷开关：开启后在小画面上叠框；在页面执行“找东西”
> 指令时会自动打开视频监控和 YOLO 识别（找人/跟随不自动开启）。点 YOLO 状态
> 徽标可打开 `/yolo` 完整页面。旧版依赖 `/sdcard/tf.min.js` + COCO-SSD 的浏览器
> 推理已移除（ESP32 时代遗留），现在统一走服务端 ONNX。

### 5.13 统一命令层（两层：atomic / scenario）

所有控制入口（手柄 `/cmd`、index/dashboard 文本、`/api/command`、
ROS `/edge/command`）都先变成 `CommandRequest`，再交给 `CommandRouter`：

- **一层 atomic**：`move.*`（底盘）、`vision.*`（物体识别）、`camera.*`（图像监控）、
  `nav.*`、`map.control`、`arm.home/joint/pose/gripper/stop/relax/status`（机械臂独立控制，本地执行）、
  `arm.pick/place`（自动抓取/放置轨迹未接入，仍为 unavailable）、`speech.say`、`system.status`；
- **二层 scenario**：`scenario.find/fetch/follow/mission/cancel/status/text`；
- 语音/自然语言只是输入适配器：`core/command.py::CommandParser` 把文本解析成
  command，解析不出具体命令时退化为 `scenario.text`。

```bash
# 目录（参数 schema / 可用性）
curl -s http://$EDGE_SERVER_IP/api/command/catalog | python3 -m json.tool | head -40
# 单条 / 批量 / 自然语言
curl -s -X POST http://$EDGE_SERVER_IP/api/command -H 'Content-Type: application/json' \
  -d '{"command":"move.stop","source":"api"}'
curl -s -X POST http://$EDGE_SERVER_IP/api/command -H 'Content-Type: application/json' \
  -d '{"commands":[{"command":"move.stop"},{"command":"scenario.cancel"}]}'
curl -s -X POST http://$EDGE_SERVER_IP/api/command -H 'Content-Type: application/json' \
  -d '{"text":"帮我找一下拖鞋","source":"voice"}'
# 最近 / 单条状态
curl -s "http://$EDGE_SERVER_IP/api/command?limit=10" | python3 -m json.tool
curl -s http://$EDGE_SERVER_IP/api/command/<request_id> | python3 -m json.tool
```

本地命令同步返回；`nav.*`/`map.*`/`scenario.*` 转发给场景节点，`scenario_online=false` 时明确失败
（`scenario.cancel`/`nav.cancel` 幂等跳过）。机械臂手动命令（`arm.home/joint/pose/gripper/stop/relax/status`）
在 `edge_server_node` 本地执行；`arm.pick/place` 仍转发场景节点且未接入。

**机械臂独立控制与互锁（ 3D 打印机械臂 · 独立 ESP32 控制）**：

```bash
# 状态（遥测、角度、互锁原因）
curl -s http://$EDGE_SERVER_IP/api/arm | python3 -m json.tool
# 回零 / 单关节 / 姿态 / 夹爪 / 保持 / 卸力
curl -s -X POST http://$EDGE_SERVER_IP/api/command -H 'Content-Type: application/json' \
  -d '{"command":"arm.home","source":"api"}'
curl -s -X POST http://$EDGE_SERVER_IP/api/command -H 'Content-Type: application/json' \
  -d '{"command":"arm.joint","args":{"joint":"j1","angle":60},"source":"api"}'
curl -s -X POST http://$EDGE_SERVER_IP/api/command -H 'Content-Type: application/json' \
  -d '{"command":"arm.pose","args":{"j1":90,"j2":90,"gripper":120},"source":"api"}'
curl -s -X POST http://$EDGE_SERVER_IP/api/command -H 'Content-Type: application/json' \
  -d '{"command":"arm.gripper","args":{"action":"open"},"source":"api"}'
# 自然语言同样支持：机械臂回零 / 夹爪张开 / 机械臂 j1 到 90 度 / 松开机械臂
```

- 机械臂由独立 **ESP32** 通过 UART 控制 ASCII 总线舵机（固件见 [`../arm_esp32/README.md`](../arm_esp32/README.md)），
  不在 STM32 `body_control` 内；ESP32 与 Edge 用 **HTTP 长连接**通信：
  - ESP32 主动 `GET /api/arm/stream` 建立 NDJSON 长连接，Edge 推送已通过互锁的
    `Q/R/S/T/U/W` 命令 + 心跳 `ping`；
  - ESP32 通过 HTTP keep-alive `POST /api/arm/telemetry` 上报 `ready/busy/relaxed/rejected/angles`；
  - Edge 不向串口/STM32 发任何机械臂命令；
- 机械臂命令与底盘运动命令完全分开；**小车行驶/轮速未停稳时，`arm.*` 返回 `arm_interlock` 拒绝**；
  机械臂动作 settle 窗口（默认 0.8s）或卸力时，**底盘运动命令同样被拒绝**（`move.stop` 始终放行）；
  长连接断开/遥测超时/总线舵机未就绪时机械臂命令返回 `arm_unavailable`，不伪造成功；
- 机械臂角度单位为舵机度（j1~j5 默认 0~180，j2 限位 20~160；夹爪 120° 张开 / 179° 闭合），
  配置在 `robot.yaml` 的 `arm` 段；dashboard 的「车载机械臂」面板提供滑块/回零/夹爪/保持/卸力操作，
  小车行驶时面板自动锁定；
- ROS `/arm/trajectory` 由 `edge_server_node` 接收，按 `j1..j5=弧度（0 rad→90°）`、`gripper=0(合)~1(开)`
  换算成舵机度，经同一套互锁与 HTTP 长连接下发；`/arm/joint_states` 回传同关节空间位置。

**stop 是全局停止**：`停/停止/全部停止/stop`、实车 **select 键**（`/cmd` 的
`button:select:down` / `button:select:press`）都下发
`move.stop → nav.cancel → scenario.cancel`，取消底盘运动、独立导航、搜索/场景；
场景节点会 `cancel_all` 所有在跑的技能调用，并通知 task_manager 取消长任务。
`button:stop:down`（页面加载/隐藏兜底）仍只做普通停车，避免误取消场景。直接调
`move.stop` 也只停车（内部自动停车/兼容旧 API）。
`camera.snapshot` 的 base64 只在当次响应返回，命令历史里会省略大字段。
完整设计（命令信封、分层、路由、语音规则、兼容矩阵、限制）见
[`docs/DESIGN.md`](docs/DESIGN.md) §2.11。

### 5.14 自主找人/找物链路（`rush-mog-autonomy.service`）

`edge_server.service` 只跑网页/图传/串口；找人/找物还需要一套自主节点。
新增 [`launch/autonomy.launch.py`](launch/autonomy.launch.py) 和
[`software/tools/systemd/rush-mog-autonomy.service`](../tools/systemd/rush-mog-autonomy.service)：

```bash
# 安装（仓库源码更新后）
scp software/tools/systemd/rush-mog-autonomy.service ubuntu@<pi>:/tmp/
ssh ubuntu@<pi> 'sudo cp /tmp/rush-mog-autonomy.service /etc/systemd/system/ && \
  sudo systemctl daemon-reload && sudo systemctl enable --now rush-mog-autonomy'
# 手动等价命令（调试用）
ros2 launch edge_server autonomy.launch.py config_file:=/opt/edge_server/config/deploy.yaml
```

启动节点：SLAM、velocity_mux、localization、map_manager、navigation、
target_detector（YOLO ONNX）、object_search、scenario、safety、task_manager。
链路：

```text
/api/command {"text":"帮我找下人在哪里"}
  -> CommandParser: scenario.find {target: person}
  -> scenario_node -> /center/search_object (object_search_node)
  -> SLAM 建图 / frontier 探索 -> /center/navigate_to -> /nav/cmd_vel
  -> velocity_mux -> /cmd_vel -> edge_server_node -> STM32
  -> 找到人：/body/say（机器人 TTS）+ 网页 speechSynthesis（兜底）
```

**前提（硬性）**：

1. `/scan` 必须有数据。`ros2 topic hz /scan` 要稳定 ~8–10 Hz；没有雷达数据时
   SLAM 不发布 `/map`，搜索会停在 `waiting_map`，40 s 后失败。诊断：
   ```bash
   ros2 topic echo /lidar/status --once   # state 必须是 ok
   sudo systemctl stop rush-mog-lidar
   sudo python3 /opt/edge_server/tools/lidar_probe.py --ports /dev/rush_lidar --bauds 921600
   sudo systemctl start rush-mog-lidar
   ```
   `bytes=0` = 雷达没供电/没接线/电机不转：检查 5V、共地、雷达 TX→GPIO9(pin21)。
2. `edge_server` 要发布 `/odom` 和 TF `odom→base_link`；相机 `/camera/color/image_raw`
   与深度 `/camera/depth/image_raw` 正常。
3. 机器人蓝牙音箱在线时，`/body/say` 会走机器人 TTS；离线时页面用浏览器
   `speechSynthesis` 播报“找到了/没找到”。

**无雷达应急（降级模式）**：雷达故障时可用深度相机生成前向 ~60° 的 `/scan`，
让建图/定位/导航链路先跑起来（仅限开阔场地、低速）：

```bash
sudo systemctl stop rush-mog-lidar          # 必须停：两个 /scan 发布者会冲突
ros2 launch edge_server autonomy.launch.py \
  config_file:=/opt/edge_server/config/deploy.yaml \
  start_depth_scan:=true start_task_manager:=false
```

对应节点 `depth_scan_node` 与配置 `edge_server.depth_scan`（横带高度、量程、
角度裁剪）。**局限**：只有前向视场，侧后方无数据；窄小/玻璃/反光/强光环境会
出现 `no reachable frontier` 或误停，不能替代真实 360° 雷达。实测在桌边/玻璃
隔断旁会因视场不足无法探索——这种场景请先修复雷达。

常驻降级服务（本机当前使用）：`rush-mog-autonomy-depth.service` 会
`Conflicts=rush-mog-lidar.service`，启动时自动停雷达；已 `enable`。雷达修好后切回：

```bash
sudo systemctl disable --now rush-mog-autonomy-depth
sudo systemctl enable --now rush-mog-lidar
sudo systemctl enable --now rush-mog-autonomy
```

> index 报“场景节点未在线”时，先看 `systemctl status rush-mog-autonomy-depth`
> （或 `rush-mog-autonomy`）；场景节点就在这套自主栈里，栈没跑就一定是离线。

验证顺序：

```bash
ros2 node list | grep -E 'scenario|object_search|navigation|target_detector|slam_toolbox'
ros2 topic hz /map                       # SLAM 有图
ros2 topic echo /center/localization_status --once   # quality>=0.35, tf_ok=true
ros2 topic echo /center/target_detections --once     # detections 里有 person
curl -s -X POST http://<pi>/api/command -H 'Content-Type: application/json' \
  -d '{"text":"帮我找下人在哪里","source":"voice"}'
curl -s http://<pi>/api/scenario | python3 -m json.tool   # state=searching/found
```

> 部署配置 `deploy.yaml` 通过 `extends` 继承安装目录的 `robot.yaml`，现场只覆盖
> 硬件与阈值（`perception.detector: yolo`、`model_path: yolov8n.onnx`、
> `min_confidence`、`navigation.backend: direct` 等）；改阈值后重启
> `rush-mog-autonomy`，不用重启网页服务。

---

## 6. 配置

默认配置安装到 `share/edge_server/config/`：

| 文件 | 用途 |
|---|---|
| `robot.yaml` | **唯一完整基线**；`edge_server` + EKF / `slam_toolbox` / Nav2 参数块；`/scan`、`/camera/color/image_raw`、`/camera/depth/image_raw`；Edge Web 80/8080 |
| `debug.yaml` | 测试/fake_edge_publisher 薄覆盖（`extends: robot.yaml`）；`/edge/*` 话题；`base.enabled=false`；Edge Web 8081/8082 |
| `sim.yaml` | 无硬件仿真薄覆盖（`extends: robot.yaml`）；PTY 底盘、仿真传感器；端口由 `sim.launch.py` 环境变量设为 8081/8082/8091 |

`robot.yaml` 同时是合法的 ROS 2 `--params-file`：`edge_server.ros__parameters` 供本包节点使用，
顶层 `ekf_filter_node` / `slam_toolbox` / Nav2 各节点块供 `slam_toolbox` 等外部节点直接读取
（`autonomy.launch.py` 使用 `slam_toolbox` 段），不再维护单独的 `ekf.yaml` /
`slam_toolbox.yaml` / `nav2_params.yaml`。

部署机运行配置 `/opt/edge_server/config/deploy.yaml` 不在仓库里，用 `extends` 继承安装目录的
`robot.yaml`，现场只写本机差异（见 [docs/DEPLOY.md](docs/DEPLOY.md) §2.5）。

关键参数：

- `vla_engine.backend`（auto/remote/stub） / `inference_rate` / `confidence_threshold`
- `vla_engine.remote.*`：`discovery_url` / `discovery_interval_sec` / `host` / `port` /
  `api_key` / `timeout_sec` / `max_rate_hz` / `chunk_size` / `image_key` /
  `color_order` / `state_joint_names` / `confidence` / `turn_threshold` /
  `linear_threshold` / `retry_after_sec` / `fallback_to_rules`
- `safety.obstacle_stop_distance` / `data_timeout_sec` / `battery_low_percent`
- `localization.min_quality`
- `map_manager.frontier_min_size` / `map_dir`
- `navigation.backend`（auto/nav2/direct） / `stuck_timeout_sec`
- `search.standoff_distance` / `confirm_hits` / `explore_coverage`
- `velocity_mux.priorities`
- `action_generator.arm_trajectory_sec`：Center `arm_cmd` → `/arm/trajectory` 的到位时间
- Center `action.mode=hybrid` 时，`arm_cmd` 经 `ActionIntent.arm_*` 下发；
  升级后必须重建 `custom_msgs`（消息新增了 `arm_joint_names`/`arm_positions`）
- `arm.*`：`enabled` / `model` / `settle_sec` / `telemetry_timeout_sec` /
  `motion_speed_threshold_mm_s` / `stream_heartbeat_sec` / `telemetry_interval_ms` /
  `gripper.open_deg|close_deg` / `joints.<name>.servo|min_deg|max_deg|init_deg`
- `/arm/trajectory` 由 `action_generator_node` 发布，`edge_server_node` 订阅并经
  `GET /api/arm/stream` HTTP 长连接转发独立 ESP32；`action_generator_node` 在底盘同帧运动时
  不发布机械臂轨迹，`edge_server_node` 再做一次停止/轮速互锁；自动抓取/放置 IK
  （`arm.pick/place`）仍未接入
- `task_manager.execution_hold_sec`
- `health.publish_rate` / `startup_grace_sec` / `strict_unknown`
- `health.http.host` / `port` / `api_key`
- `base.port` / `baud` / `body_command.*`
- `lidar.enabled` / `port` / `baud` / `topic` / `frame_id` / `bins` / `no_data_timeout_sec` / `start_command_hex` /
  `range_min` / `range_max` / `reverse_angle` / `angle_offset_deg` / `publish_tf` / `tf_*`

> 激光雷达角度标定：COIN-D6 原始角度顺时针，`reverse_angle: true` 先镜像为 ROS 逆时针；
> `angle_offset_deg` 是镜像后叠加的安装朝向补偿（`scan_angle = angle_offset_deg - raw_angle`，
> 0° 为车头、逆时针为正）。COIN-D6 的原始 0° 指向**单个安装耳**（与 4pin 接线口相反）；
> 当前实车接线口在**车右侧** → 单个安装耳/0° 指向车左侧（逆时针 +90°），因此
> `angle_offset_deg = 90.0`（例如 raw 90°=车头 → ROS 0°）。`tf_yaw_deg` 保持 0 即可，
> 不要把同一安装角同时写进 `angle_offset_deg` 和 `tf_yaw_deg`，否则会重复旋转。
- `edge.web.port` / `stream_port` / `edge.camera.fps` / `edge.motion.keepalive_ms`
- `edge.speaker.*`：`enabled` / `model` / `models.*` / `auto_connect` /
  `volume` / `audio_dir` / `tts.*`（见 §5.6）
- `edge.speaker.microphone.*`：`enabled` / `record_dir` / `sample_rate` / `channels` /
  `chunk_ms` / `max_duration_sec` / `volume` / `topic` / `status_topic`（见 §5.7）
- `edge.power.*`：`enabled` / `sample_interval_sec` / `status_rate_hz` /
  `status_topic` / `model_path` / `alarm_path` / `vcgencmd`（见 §5.8）
- `health.devices.<id>` 的 `topic` / `message_type` / `expected_rate_hz` / `timeout_sec` / `required`

---

## 7. 本地联调与测试

> **DDS 提示（WSL/容器/沙箱常见）**：如果节点/动作发现不稳定、`wait_for_server` 超时，
> 可强制本机 UDP 发现：
>
> ```bash
> export ROS_DOMAIN_ID=77
> export ROS_LOCALHOST_ONLY=1
> export FASTDDS_BUILTIN_TRANSPORTS=UDPv4
> ```
>
> `RTPS_TRANSPORT_SHM ... Permission denied` 在沙箱中是已知噪声，不一定会阻断通信。

### 7.1 单元测试

```bash
cd software/edge_server
PYTHONPATH=.:$PYTHONPATH python3 -m pytest tests -q
# 247 passed（另 1 个用例在无 custom_msgs 的环境自动 skip）
```

单独跑健康检查（不依赖 ROS 图）：

```bash
PYTHONPATH=.:$PYTHONPATH python3 -m pytest tests/test_health_monitor.py tests/test_health_http.py -q
# 29 passed
```

### 7.2 VLA/安全端到端

终端 A（仿真入口 + debug 话题；`fake_edge_publisher` 提供 `/edge/*`）：

```bash
source ~/rush_mog_ws/install/setup.bash
ros2 launch edge_server sim.launch.py \
  config_file:=$(pwd)/edge_server/config/debug.yaml \
  start_sensors:=false start_slam:=false
```

终端 B：

```bash
python3 tests/fake_edge_publisher.py
```

终端 C：

```bash
python3 tests/end_to_end_check.py
# RESULT: 6/6 passed
```

### 7.3 SLAM/导航/搜索联调

本联调不需要真实硬件，`fake_slam_robot.py` 会模拟地图/激光/位姿/定位/目标。

终端 A：

```bash
export ROS_HOME=/tmp/roshome ROS_LOG_DIR=/tmp/roslog
ros2 launch edge_server autonomy.launch.py \
  config_file:=$(pwd)/tests/config_test.yaml \
  start_slam:=false start_perception:=false start_localization:=false \
  start_task_manager:=true
```

> 必须关闭 `localization_node`，因为 `fake_slam_robot` 自己发布
> `/center/localization_status`；两个源会互相覆盖质量值。

终端 B：

```bash
python3 tests/fake_slam_robot.py
```

终端 C：

```bash
python3 tests/slam_nav_check.py
# RESULT: 6/6 passed
```

覆盖：直航到点、探索覆盖率、搜索 cup、地图保存/加载、`ExecuteTask "找杯子"`、
`ExecuteMission map`。

### 7.4 常用调试命令

```bash
ros2 topic echo /center/map_info --once
ros2 topic echo /center/frontiers --once
ros2 topic echo /center/localization_status
ros2 topic echo /center/nav_status
ros2 topic echo /center/target_detections
ros2 topic echo /center/health --once
ros2 topic echo /cmd_vel
curl -s http://127.0.0.1:8090/ros/health | python3 -m json.tool
curl -s http://127.0.0.1:8090/ros/health/devices/camera | python3 -m json.tool
ros2 service call /center/healthcheck custom_msgs/srv/HealthCheck "{}"
ros2 service call /center/map_control custom_msgs/srv/MapControl "{command: save, map_name: test}"
ros2 service call /center/emergency_stop custom_msgs/srv/EmergencyStop "{trigger: true}"
```

---

## 8. 实车落地步骤

1. **计算平台**：Pi 4B/5 或 Orin Nano 装 Ubuntu 22.04 + ROS2 Humble。
2. **激光**：LD19/LD06 接 USB，驱动发布 `/scan`。
3. **编码器 + 主控**：升级 STM32F103RCT6/F411，4 路编码器 + 4 路 PWM + 轮速 PID。
4. **ICM-45686**：Pi I2C（`imu.enabled=true`）。
5. **EKF**：`robot_localization` 融合 `/odom` + `/imu/data`，确认 TF。
6. **SLAM**：`rush-mog-autonomy.service` 内的 `slam_toolbox` + `ExecuteMission map`，保存地图。
7. **定位**：AMCL/map_server，设置初始位姿。
8. **导航/搜索**：Nav2 或直航；目标检测/搜索。
9. **安全**：硬件急停、INA226、悬崖/碰撞、看门狗。
10. **健康检查**：systemd 的 `edge_server.service` 已启动 `health_monitor_node`；确认
    `curl http://127.0.0.1:8090/ros/health` 返回 `status=ok`，dashboard 经 Edge Server 读取。

硬件选型、接线、引脚冲突、标定与验收见 [`hardware/README.md`](../../hardware/README.md)。

---

## 9. 当前限制

1. **VLA 依赖 Center Server**：仓库不带模型权重；`backend: auto` 时由 Center
   提供真实 SmolVLA，离线自动回退规则桩。`backend: remote` 且
   `fallback_to_rules: false` 时，Center 不可用会发 `stop`（confidence 0），
   需要人工/上层确认，不会继续执行旧动作。
2. **STM32 固件仍为 ASCII**：Pi Edge Server 已直连 ASCII 协议；设计文档 §8.4 的二进制协议尚未在固件实现。
3. **Nav2 参数起步值**：需实车调 `robot_radius`、速度、膨胀半径、DWB critics。
4. **深度相机可选**：Astra Pro 接入后优先深度测距；未接入/深度无效时自动回退激光/bbox 高度，遮挡/高度变化精度有限。
5. **ICM-45686 无磁力计**：航向由陀螺积分 + EKF/AMCL 提供；如未来外接磁力计，再启用 `imu.has_magnetometer` 并校准。
6. **单地图/单楼层**：未实现多地图切换/电梯/多层。
7. **动态目标**：搜索假设目标基本静止；移动目标需预测/重规划。
8. **颜色检测仅演示**：真实场景建议 YOLO/YOLO-World；深度相机已接入 Astra Pro，可在 Pi 4B 上以 640×480@10Hz 运行。
   拖鞋等 COCO 外类别需要 `perception.detector=yolo_world` + 权重，或自定义 YOLO 输出 `slipper`。
9. **机械臂**：手动关节控制、`/arm/trajectory` 桥接、`/arm/joint_states` 遥测与底盘互锁已接入；
   机械臂由独立 ESP32 控制（不在 STM32 `body_control` 内），通过 HTTP 长连接 `GET /api/arm/stream`
   与 `POST /api/arm/telemetry` 通信；ESP32 未连接、总线舵机未响应/未就绪或遥测超时时会明确报错并拒绝命令。
   自动抓取/放置 IK 与轨迹（`arm.pick/place`）尚未实现，取物场景仍诚实降级；首次使用需按机械臂
   实机校准限位/零点（`software/arm_esp32/include/config.h` 与 `robot.yaml` 的 `arm.joints`）。
   音箱/麦克风已接入 `/body/audio_status`、`/body/mic_status`，蓝牙未连接时显示
   `degraded`，连接并支持 HFP 后恢复 `ok`。
10. **手柄页是文字指令**：页面不再调用 Web Speech / `getUserMedia`，没有 HTTPS 也能用；
    需要语音时可由任意 ASR（Vosk/Whisper/手机键盘听写）把文本发到 `/api/command`。

---

## 10. 目录

```text
software/edge_server/          # ROS 包根目录
├── edge_server/               # Python 包
│   ├── config/                # robot.yaml（完整基线，含 EKF/SLAM/Nav2 参数块）/ debug.yaml / sim.yaml
│   ├── core/                  # 纯算法，可单测（含 health_monitor.py）
│   ├── core/scenarios/        # L3 场景编排：framework / find / follow / fetch（不依赖 ROS）
│   ├── drivers/               # ICM-45686
│   ├── edge_control.py        # 按钮/摇杆/运动保活/STM32 遥测纯逻辑
│   ├── core/speaker.py        # 蓝牙音箱自动连接 + TTS/音频排队播放
│   ├── core/microphone.py     # HFP 麦克风录音 + WAV/ROS AudioData
│   ├── core/power.py          # 树莓派 vcgencmd/rpi_volt 电源监控
│   ├── core/lidar.py          # LD19/D6 47 字节协议解析/360° 分箱
│   ├── sim/                   # body_sim / sim 世界（无硬件调试）
│   ├── edge_web.py            # Edge 网页/API/MJPEG（stdlib）
│   ├── http_health.py         # 健康检查 HTTP 网关（stdlib）
│   └── utils/
├── ros_nodes/                 # ROS2 节点（含 scenario_node / skill_executor / edge_server_node / health_monitor_node）
├── web/                       # 手柄页、dashboard、静态资源
├── launch/                    # systemd(deploy/autonomy/astra/lidar) + 仿真(sim)
├── tests/                     # 单元 + 仿真 + 联调（含 test_edge_*.py / test_health_*.py）
├── docs/
│   ├── DESIGN.md              # 分层、场景编排、模块/接口/代码地图
│   ├── SIMULATION.md          # 无硬件仿真与调试
│   ├── DEPLOY.md              # 部署、发布、启停与排障
│   └── HEALTHCHECK.md         # 健康检查接口契约（HTTP + ROS）
├── README.md
├── package.xml
└── setup.py
```
