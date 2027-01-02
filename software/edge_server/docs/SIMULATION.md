# 仿真与无硬件调试

> 适用：手上没有树莓派/STM32/激光/相机时，在 PC 或笔记本上调试
> `edge_server`、body 协议和场景编排。
>
> 仿真不是“跑个假数据让界面好看”：它保持真实的 ROS 话题、Action、串口协议和
> 安全链路，只替换 **STM32 执行器** 和 **传感器** 两个物理边界。

---

## 1. 能验证什么、不能验证什么

| 能验证 | 不能验证 |
|---|---|
| 网页手柄/API、MJPEG、dashboard | 真实电机 PWM/电流/电压 |
| Edge ↔ STM32 ASCII 命令/`$B` 遥测 | 轮胎打滑、负载、坡度、碰撞动力学 |
| `/cmd_vel` 量化、速度仲裁、里程计 | 真实激光/相机噪声与标定 |
| 机械臂协议纯逻辑（`test_arm_*.py`） | 独立 ESP32 硬件、真实舵机 PWM/机械限位与抓取 IK |
| SLAM、地图/前沿、直接导航 | Nav2 全栈（本机未安装；可后装） |
| 找物/跟随/取物场景、急停/降级 | 取物抓取链路（`arm.pick/place` 自动 IK 未接入） |
| 健康检查、日志、HTTP 契约 | 蓝牙音箱/麦克风（仿真关闭） |

> 结论：**应用逻辑和协议链路可以完整调**；动力学和传感器精度必须回真车。

### 1.1 dashboard 上哪些“异常”是预期的

| 卡片 | 仿真状态 | 原因 |
|---|---|---|
| 深度相机 | 正常 | `sim_sensors_node` 同时发布彩色与深度 |
| 陀螺仪 | 正常 | `/imu/data` 带姿态/角速度/重力分量 |
| 麦克风、音箱、电源转换板 | 禁用 | 仿真不接 BlueZ 与 `vcgencmd`，`sim.yaml` 显式关闭 |
| 板载计算机 | 跟随 ROS 健康 | 任一必需设备 `error` 时整机显示故障 |
| 机械臂 | 未知/降级 | 仿真不接独立 ESP32；`GET /api/arm` 显示 ESP32 未连接/未就绪，符合预期 |

> **禁用 ≠ 故障**。只有红色“故障”才代表链路/数据问题；先看
> `/ros/health` 的 `reason` 和对应设备的 `detail`。健康检查复用了真实
> `sensor_msgs/Imu` 契约（没有磁力计字段），不会因为缺 `magnetic_field` 误报。

---

## 2. 三个层级

| 层级 | 实现 | 用途 | 状态 |
|---|---|---|---|
| **Tier 0 协议级 SIL** | `body_sim`（PTY 串口）+ `sim_sensors_node`（2D 世界） | 日常开发、场景联调、CI 冒烟 | ✅ 已实现 |
| **Tier 1 固件逻辑** | host 编译纯逻辑 / Renode 跑 STM32 ELF | 固件命令表、队列、PWM/编码器内部 | 📋 规划 |
| **Tier 2 物理仿真** | Gazebo + 传感器插件 | 动力学、碰撞、真实传感器 | 📋 可选；本机未装 Gazebo |

Tier 0 不编译 `body_control` 的 C 代码，而是**按固件对外协议**模拟 STM32。
固件改命令表/帧格式时，需要同步 `edge_server/sim/body.py`；这也是
Tier 1 要补 host 测试的原因。

---

## 3. 快速开始

```bash
# 1) 同步文件
cd /mnt/f/CODE/rush-mog

rsync -avz --delete \
  --exclude='__pycache__' --exclude='.pytest_cache' \
  software/edge_server/ \
  /opt/edge_server/src/edge_server/

rsync -avz --delete \
  --exclude='__pycache__' --exclude='.pytest_cache' \
  software/custom_msgs/ \
  /opt/edge_server/src/custom_msgs/

# 2) 构建（只需一次；改了 Python 重新 build edge_server）
cd /opt/edge_server
colcon build --packages-select custom_msgs edge_server
source /opt/ros/humble/setup.zsh
source install/setup.zsh

# 3) 一键仿真：body_sim + sim_sensors + 全量 edge_server + slam_toolbox
ros2 launch edge_server sim.launch.py
```

浏览器打开：

| 页面/接口 | 地址 |
|---|---|
| PS2 手柄 | `http://localhost:8081/` |
| dashboard | `http://localhost:8081/dashboard.html` |
| MJPEG | `http://localhost:8082/stream` |
| 健康检查 | `http://127.0.0.1:8091/ros/health` |
| 场景状态 | `http://localhost:8081/api/scenario` |

仿真端口与真车 systemd 的 80/8080/8090 分离；**不要同时启动真车实例**，
否则 DDS 节点名/话题会冲突（尤其 `edge_server_node`）。

`sim.launch.py` 会在启动子进程前显式设置 `EDGE_SERVER_HTTP_PORT=8081`、
`EDGE_SERVER_STREAM_PORT=8082`、`EDGE_SERVER_HEALTH_PORT=8091` 及本机发现/健康 URL，
因此即使机器上存在生产 `/etc/rush-mog-center/rush-mog.env`，仿真也不会被生产端口覆盖。
现场 IP 仍由该 env 文件提供（`EDGE_SERVER_IP` 用于 dashboard 展示；仿真监听 `0.0.0.0`）。

常用开关：

```bash
# 不建图（只调网页/串口/场景）
ros2 launch edge_server sim.launch.py start_slam:=false

# 不启动仿真传感器（只调 body/串口）
ros2 launch edge_server sim.launch.py start_sensors:=false start_slam:=false

# 指定配置（默认 share/edge_server/config/sim.yaml）
ros2 launch edge_server sim.launch.py config_file:=/path/to/sim.yaml
```

---

## 4. 架构

```text
┌──────────────────────────── 一台 PC / 笔记本 ────────────────────────────┐
│                                                                          │
│  body_sim (PTY)                edge_server_node                          │
│   /tmp/rush-mog-body ◄──────►  base.port=/tmp/rush-mog-body               │
│   ASCII 命令/遥测               /odom、/joint_states、/base/status         │
│        ▲                              │                                  │
│        │ 网页 /cmd、ROS /cmd_vel       │                                  │
│  sim_sensors_node ◄───────────────────┘                                  │
│   /scan、/camera、/imu、/center/target_detections、静态 TF                 │
│        │                                                                 │
│        ▼                                                                 │
│  slam_toolbox → /map → map_manager → object_search / navigation           │
│  scenario_node → /center/scenario_status → dashboard                     │
│                                                                          │
└──────────────────────────────────────────────────────────────────────────┘
```

- `edge_server_node` 不知道串口另一端是 PTY 还是真 STM32；
- `slam_toolbox`/`navigation_node`/`object_search_node`/`scenario_node` 全部是
  真实节点，只是数据源换成仿真；
- `body_sim` 只实现 STM32 对外行为，不碰 ROS。

---

## 5. body_sim（STM32 替身）

### 5.1 单独运行

```bash
ros2 run edge_server body_sim --link /tmp/rush-mog-body --verbose
```

另一个进程把 `base.port` 指到 `/tmp/rush-mog-body`，用普通 pyserial 打开即可。
直接用 Python 验证：

```bash
python3 - <<'PY'
import serial, time
s = serial.Serial('/tmp/rush-mog-body', 115200, timeout=0.2)
s.write(b'19\n')          # 前进，PWM 9
time.sleep(0.5)
print(s.readline().decode().strip())
s.write(b'0\n')
s.close()
PY
```

### 5.2 支持的协议

与 `body_control/src/inc/command.h` 一致：

| 命令 | 行为 |
|---|---|
| `0` | 停车 |
| `1`/`2`/`3`/`4` | 前/后/左/右平移 |
| `5`/`6`/`7`/`8` | 左前/右前/左后/右后斜移 |
| `9`/`A` | 左/右原地转 |
| `B`/`C` | 左/右大转弯（仿真按 0.7 倍角速度） |
| `E`/`F` | PWM 升/降一档 |
| `G`/`H` | 左/右微调；`I` 回正 |
| `J` | 复位（停、PWM 默认、回正） |
| `D` | 测试序列（仿真只记录，不阻塞） |

两位命令（如 `15`）表示方向 + PWM 档位；与
`edge_server/core/body_drive.py` 的输出一致。

### 5.3 遥测

20 Hz，格式与固件相同：

```text
$B,<seq>,<uptime_ms>,<fl>,<fr>,<rl>,<rr>,<distance_mm>,<cliff_mask>
```

- 四轮单位 mm/s，左轮原始值为负（镜像安装），`edge_server` 用
  `sign_fl/rl=-1` 修正；
- `distance_mm` 是四轮平均绝对里程；
- `cliff_mask` bit0=左前、bit1=右前。

### 5.4 参数与悬崖调试

```bash
ros2 run edge_server body_sim \
  --link /tmp/rush-mog-body \
  --max-linear 0.35 --max-angular 1.0 \
  --wheel-radius 0.0625 --wheelbase 0.20 --track 0.18 \
  --inertia 0.25 \
  --cliff-x 0.40          # x 超过 0.40m 时 cliff_mask=3
```

`--cliff-x` 用于验证：

- `/body/cliff_status` 是否变红；
- `safety_manager_node` 是否禁止非停车/后退命令；
- dashboard 是否显示悬崖告警。

> 仿真没有真实悬崖传感器；这是“位置触发”的替身，不模拟左右独立触发，
> 但 `cliff_mask=3` 能覆盖安全链路。

---

## 6. sim_sensors（传感器替身）

### 6.1 世界

`edge_server/sim/world.py` 定义 8m×6m 房间：

- 外墙、中间隔断、两个家具/柱子、左侧矮墙；
- 目标：`cup`（前方）、`bottle`（右前）、`slipper`（矮墙后，需要探索）、
  `person`（绕圈移动）；
- `/scan` 用线段射线投射；目标可见性同时检查 FOV（默认 80°）和遮挡。

### 6.2 话题

| 话题 | 频率 | 说明 |
|---|---|---|
| `/scan` | 10 Hz | 360 线，`laser_link`，0.05–8m |
| `/camera/color/image_raw` | 10 Hz | 320×240 合成色块，供 MJPEG |
| `/camera/color/camera_info` | 10 Hz | fx/fy/cx/cy |
| `/camera/depth/image_raw` | 10 Hz | 320×240 `16UC1`，按同一世界逐列射线投射 |
| `/imu/data` | 100 Hz | 由位姿 yaw/odom 角速度生成，静止时 Z 轴带重力 |
| `/center/target_detections` | 5 Hz | map 系真值，带 track_id/FOV/遮挡 |
| `/battery_state` | 1 Hz | 12V/82% |
| 静态 TF | 一次 | `base_link→laser_link/camera_link/imu_link` |

位姿优先 `/center/pose`（map），超过 1s 回退 `/odom`。

### 6.3 目标真值与检测器

`sim_sensors` 发布的目标是**真值**，用于场景/导航联调；它绕过 YOLO/颜色检测。
仿真默认 `sim.person_omni: true`：`person` 目标 360° 可见，避免“跟着我”先把
时间花在转圈找人；杯子/拖鞋仍是 FOV + 遮挡判断。调真实跟随搜索时把它设为 false。
这不是“作弊”，而是把感知不确定性隔离出去：先保证编排/导航/播报正确，再回真车
验证检测器。

要验证检测器：

```yaml
# sim.yaml
sim:
  publish_targets: false
```

然后启动检测器：

```bash
ros2 launch edge_server sim.launch.py start_perception:=true
```

用合成相机色块跑颜色检测；或接真实相机。注意 `sim.launch.py` 默认
`start_perception:=false`，避免与真值目标重复。

### 6.4 改世界/目标

只改 `edge_server/sim/world.py`：

- `_rect_segments(...)` 加家具；
- `Segment(...)` 加墙；
- `Landmark(...)` 加目标（label 必须与 `instruction.object_labels` 的
  canonical label 一致）；
- `PersonMotion` 调人的绕圈半径/速度。

---

## 7. 调试路径

### 7.1 网页 / 底盘

```bash
# 前进 2 秒，看 /api/body 的 wheel_mm_s、distance_mm
curl -X POST -d 'raw:19' http://127.0.0.1:8081/cmd
sleep 2
curl -s http://127.0.0.1:8081/api/body | python3 -m json.tool
curl -X POST -d 'raw:0' http://127.0.0.1:8081/cmd
```

- `wheel_mm_s` 在 `edge_server` 里已经过 sign 修正，四轮应同为正（前进）；
- `distance_mm` 应持续增长；
- `/api/radar` 应返回扫描点/pose。

### 7.2 ROS 验证

```bash
ros2 topic hz /odom            # ~20 Hz
ros2 topic hz /scan            # ~10 Hz
ros2 topic hz /imu/data        # ~100 Hz
ros2 topic echo /odom --once
ros2 run tf2_ros tf2_echo odom base_link
ros2 run tf2_ros tf2_echo map base_link

ros2 topic pub --once /cmd_vel geometry_msgs/msg/Twist \
  "{linear: {x: 0.2}, angular: {z: 0.0}}"
```

> 若 `ros2 node list` 在 WSL/容器中为空，先设置
> `ROS_DOMAIN_ID=77 ROS_LOCALHOST_ONLY=1 FASTDDS_BUILTIN_TRANSPORTS=UDPv4`，
> 或 `ros2 daemon stop` 后重试；HTTP 接口不受影响。

### 7.3 场景

```bash
# 找物（统一走 /api/command）
curl -X POST -H 'Content-Type: application/json' \
  -d '{"text":"帮我找一下杯子","source":"text"}' \
  http://127.0.0.1:8081/api/command

# 跟随 / 取消
curl -X POST -H 'Content-Type: application/json' \
  -d '{"text":"跟着我","source":"text"}' \
  http://127.0.0.1:8081/api/command
curl -X POST -H 'Content-Type: application/json' \
  -d '{"text":"别跟了","source":"text"}' \
  http://127.0.0.1:8081/api/command

# 取物（机械臂未接入，应 failed + arm.pick unavailable）
curl -X POST -H 'Content-Type: application/json' \
  -d '{"text":"给我拿一下杯子","source":"text"}' \
  http://127.0.0.1:8081/api/command

curl -s http://127.0.0.1:8081/api/scenario | python3 -m json.tool
```

自动检查：

```bash
# sim.launch.py 已启动时
python3 tests/sim_http_check.py
# RESULT: 8/8 passed（正常时序下）
```

### 7.4 SLAM / 地图

```bash
ros2 topic echo /map --once --field info
ros2 topic echo /center/map_info --once
curl -s http://127.0.0.1:8081/api/radar | python3 -m json.tool | head
```

- `slam_toolbox` 需要 `/scan` + `odom→base_link` + `base_link→laser_link`；
- `edge_server_node` 的 `base.publish_tf=true` 发 `odom→base_link`；
- `sim_sensors_node` 发静态 `base_link→laser_link`；
- 如果 `map` 一直为空，先确认 `tf2_echo odom base_link` 有输出，再看
  `ros2 topic hz /scan`。

### 7.5 健康检查

```bash
curl -s http://127.0.0.1:8091/ros/health | python3 -m json.tool
curl -s http://127.0.0.1:8081/api/modules/ros/health | python3 -m json.tool
```

仿真关闭了 speaker/mic/power；`health.expected_nodes` 已移除
`target_detector_node`（由 `sim_sensors` 替代）。若整体仍报 `degraded`，
先看是哪个可选设备 unknown，而不是真实故障。

### 7.6 急停/悬崖

```bash
# 带悬崖触发启动
ros2 run edge_server body_sim --link /tmp/rush-mog-body --cliff-x 0.30 &
# 然后正常启动 edge_server（不启动第二个 body_sim）
ros2 launch edge_server sim.launch.py start_slam:=false start_sensors:=false
```

前进越过 0.30m 后：

- `/api/body` 的 `cliff.triggered=true`；
- `safety_manager_node` 应禁止继续前进；
- `scenario_node` 收到 `emergency_stop` 并取消当前场景。

---

## 8. 配置继承

运行态只有一个完整基线 `config/robot.yaml`；仿真和桌面调试都只写薄覆盖：

```yaml
# config/sim.yaml（仿真栈）
edge_server:
  extends: "robot.yaml"
  base:
    port: "/tmp/rush-mog-body"
  edge:
    camera: {enabled: true, topic: "/camera/color/image_raw", fps: 10}
    speaker: {enabled: false, microphone: {enabled: false}}
    power: {enabled: false}
    state_file: "/tmp/rush-mog-sim/edge_params.json"
  vla_engine: {backend: "stub"}
  navigation: {backend: "direct"}
  perception: {enabled: false}
  sim:
    publish_targets: true
```

端口/健康 URL 不在 `sim.yaml` 重复定义，由 `sim.launch.py` 的环境变量
（8081/8082/8091）统一覆盖，避免两处维护；`sim.yaml` 只配 `sim.launch.py` 使用。

测试/fake_edge_publisher 可用 `config/debug.yaml`（同样 `extends: robot.yaml`，
只覆盖 `/edge/*` 话题、`base.enabled=false` 和无硬件开关）：
`ros2 launch edge_server sim.launch.py config_file:=.../debug.yaml start_sensors:=false start_slam:=false`。

加载逻辑在 `edge_server/utils/config.py`：字典深合并，列表整体覆盖，
相对路径按当前 YAML 所在目录解析，循环继承报错。单测：
`tests/test_config_extends.py`。

---

## 9. body_control 固件本身的仿真

Tier 0 的 `body_sim` 只复现**对外协议**，不执行 C 代码。要验证固件内部逻辑，
按下面顺序升级：

### Tier 1a：host 纯逻辑测试（推荐先做）

把 `command.c` 的 `convert_command_seq` / `convert_pwm_rate`、
`motor_direct_executor.c` 的状态表抽成不依赖 STM32 头文件的小函数，在 PC 上用
Ceedling/CMake + 断言测试。适合验证：

- 命令字符 → 模块/方向映射；
- 两位命令的 PWM 解析；
- 悬崖保护只放行 `0`/`2`；
- PWM 加减/微调边界。

### Tier 1b：Renode（需要时再做）

Renode 可以加载 `main_control.elf` 模拟 STM32F103 + USART3，把 PTY 接到
`body_sim` 同样的位置。好处是能跑 FreeRTOS/中断/队列；成本是要维护平台描述
和外设模型。建议只在固件大改（DMA、双串口、编码器定时器）时投入。

### Tier 2：Gazebo

装 `ros-humble-gazebo-ros-pkgs` 后，用 `gazebo_ros_diff_drive` 或
`ros2_control` 搭一个麦克纳姆/差速底盘，传感器用 Gazebo 插件。适合：

- Nav2 全栈、代价地图、动态障碍；
- 相机/激光噪声与标定；
- 动力学/碰撞。

本仓库暂不附带 Gazebo world，因为目标机不一定有 GPU/显示；Tier 0 已能覆盖
90% 的应用层调试。

---

## 10. 故障排查

| 现象 | 检查 |
|---|---|
| `edge_server_node` 报 `STM32 serial connected` 后又断开 | `body_sim` 是否在跑；`/tmp/rush-mog-body` 是否指向 `/dev/pts/N`；权限 |
| `/api/body` 一直 invalid | body_sim 是否 20Hz 输出；`base.port` 是否与 `--link` 一致；串口是否被另一个进程占用 |
| 网页 8081 打不开 | 端口是否被真车/另一个仿真占用；`edge.web.port` |
| 没有 `/scan` | `sim_sensors_node` 是否启动；`sim.publish_scan` |
| 没有 `/map` | `start_slam` 是否为 true；`tf2_echo odom base_link`；`/scan` 频率 |
| 找物一直 `searching` | 目标是否在 FOV/未被墙遮挡；看 `/center/target_detections`；`slipper` 在左侧矮墙后，需要探索 |
| 跟随一直 `searching` | 人是否在镜头 FOV 内；仿真可开 `sim.person_omni: true`；或把 `sim.person_motion` 关掉固定在正前方 |
| 取物立刻 `failed: arm.pick unavailable` | 正常降级；手动机械臂已接入，但自动抓取/放置 `arm.pick/place` IK 尚未接入 |
| 健康 `degraded` | 仿真关闭了 speaker/mic/power，看具体可选设备；不是底盘故障 |
| `ros2 node list` 为空但 HTTP 正常 | WSL/容器 DDS 发现；设 `ROS_DOMAIN_ID/ROS_LOCALHOST_ONLY`，或忽略 |
| `/home/eagle/.ros` 只读 | 设 `ROS_HOME`/`ROS_LOG_DIR` 到可写目录 |

---

## 11. 文件清单

| 文件 | 作用 |
|---|---|
| `edge_server/sim/body.py` | 协议/运动学/遥测纯模型 |
| `edge_server/sim/body_sim.py` | PTY 入口 |
| `edge_server/sim/world.py` | 2D 世界/射线/目标可见性 |
| `ros_nodes/sim_sensors_node.py` | 仿真传感器节点 |
| `edge_server/config/sim.yaml` | 仿真配置（extends robot.yaml） |
| `edge_server/config/debug.yaml` | 桌面调试配置（extends robot.yaml） |
| `launch/sim.launch.py` | 仿真 profile 一键启动（组合基础节点 + autonomy 业务 + slam） |
| `launch/` 其余文件 | `deploy` / `autonomy` / `astra` / `lidar`，分别由 systemd 服务使用 |
| `edge_server/utils/config.py` | 配置继承 |
| `tests/test_sim_body.py` | body 模型单测 |
| `tests/test_sim_world.py` | 世界/遮挡单测 |
| `tests/test_config_extends.py` | 配置继承单测 |
| `tests/sim_http_check.py` | 对运行中的 sim.launch.py 做 HTTP 冒烟 |

## 12. 当前限制

1. 没有轮胎打滑/碰撞/坡度；不能用来标定动力学参数；
2. 目标检测是真值，不验证 YOLO/颜色检测；
3. 固件 C 代码未直接仿真（Tier 1 规划）；
4. Gazebo 世界未附带；
5. 仿真关闭蓝牙音箱/麦克风/电源监控；
6. 跟随时人要进入相机 FOV；探索阶段耗时取决于 `slam_toolbox`/前沿，属正常现象。
