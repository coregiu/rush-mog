# edge_server 设计文档

> 版本：v4.0（2026-12）
> 本文档由原 `DESIGN.md`（v3 的接口/模块/部署）与 `ARCHITECTURE.md`（v4 的
> 分层评审/能力契约/场景编排）合并而成；`ARCHITECTURE.md` 已并入本文档，不再单独维护。
> 适用硬件：树莓派 4B/5 或 Jetson Orin Nano + STM32 + 2D 激光 + ICM-45686 + 4 路编码器。
>
> 配套文档：
> - [部署与运维手册](DEPLOY.md)
> - [仿真与无硬件调试](SIMULATION.md)
> - [健康检查契约](HEALTHCHECK.md)
> - [硬件架构与选型](../../../hardware/README.md)
>
> 代码基线：2026-12-04，`software/edge_server` + `software/body_control` + `software/custom_msgs`。

**文档地图**

| 章节 | 内容 |
|---|---|
| §0 | 版本与验证状态 |
| §1 | 设计目标、v4 现状评审、设计原则 |
| §2 | 分层架构、能力目录、场景编排、三类场景配方、状态契约、部署拓扑 |
| §3 | 能力边界（输入/输出） |
| §4 | 软件结构、进程形态、节点总览、启动命令 |
| §5 | 模块详细设计 |
| §6 | 关键调用链与数据流 |
| §7 | ROS 话题/服务/Action、HTTP/Web 接口 |
| §8 | STM32 ASCII 协议与固件结构 |
| §9 | 配置系统 |
| §10–§12 | 异常处理、实时性与性能、启动顺序 |
| §13 | 测试策略与结果 |
| §14 | 当前限制、路线图、设计决策（ADR） |
| §15 | v4 重构落地、兼容与迁移 |
| §16 | 仿真与无硬件调试（body SIL / 传感器 SIL / 可选 Gazebo） |
| 附录 | 代码地图、测试覆盖点、常用命令 |

---

## 0. 版本与验证状态

| 项目 | 状态 |
|---|---|
| 代码 | `software/edge_server`（ament_python，ROS 2 Humble） |
| 消息/动作 | `software/custom_msgs`（v0.2.0；v4 **未修改**任何 `.msg/.srv/.action`） |
| 构建 | `colcon build --packages-select custom_msgs edge_server` 通过 |
| 单元测试 | `pytest tests -q`：215 passed（含仿真/配置 14 项、场景框架/跟随/取物 18 项、找物 9 项、远程 VLA/握手 26 项、场景 HTTP 2 项） |
| 健康检查 | `test_health_monitor.py` + `test_health_http.py`：29 passed |
| VLA/安全端到端 | `end_to_end_check.py`：7/7 passed |
| SLAM/导航/搜索联调 | `slam_nav_check.py` + `fake_slam_robot.py`：6/6 passed |
| 找物场景联调 | `voice_scenario_check.py` + `fake_slam_robot.py`：3/3 passed（v3 基线；v4 兼容由场景链路检查覆盖） |
| 场景链路（无硬件） | `scenario_chain_check.py`：8/8 passed（找物/跟随/急停/取物降级/mission） |
| 真实 VLA 模型 | 仓库不带权重；Center Server 提供 SmolVLA，离线回退规则桩，接口固定 |
| STM32 协议 | 当前 ASCII 固件由 `edge_server_node` 直连；二进制协议主机侧保留为 legacy |

> v4 的验证结论：找物场景行为/接口保持兼容；跟随/取物是纯逻辑场景 +
> `scenario_node` 适配，已在假 Action server 下端到端通过；真实跟随手感与
> 机械臂抓取仍需实车/硬件接入后验证，见 §14。

---

## 1. 设计目标与现状评审

### 1.1 设计目标

`edge_server` 是 Rush-MOG 的**决策、任务与场景中心**。在 v1 的 VLA 推理/安全/反向操作
之上，v2/v3 已增加：

1. **SLAM 建图**：消费 2D 激光与里程计，控制 slam_toolbox 建图、保存/加载地图、发布前沿；
2. **定位**：消费 ICM-45686、轮式里程计、AMCL/TF，输出定位健康度与 map 系位姿，门控导航；
3. **自主导航**：把“去某点/探索/回家”转成 Nav2 或内置直航的速度指令，带目标校验、停滞检测、超时；
4. **目标搜索**：相机检测 + 激光测距 + 地图投影 + 前沿探索 + 目标确认 + 接近，返回目标位姿；
5. **健康检查**：ROS 节点/话题 + 全部连接设备，HTTP 供同机 Edge Server/dashboard 调用。

v4 增加第六项，也是本次重构的核心：

6. **场景编排**：把“找拖鞋/跟着我/拿给我”拆成对既有原子/组合能力的调用，
   场景只负责“下一步做什么、说什么、何时取消”；能力缺失时显式失败或降级。

设计原则见 §1.3；分层与能力契约见 §2。

### 1.2 现状评审（v4）

#### 1.2.1 已经做对的部分

| 现状 | 评价 |
|---|---|
| `core/*.py` 纯逻辑与 `ros_nodes/*` 适配分离 | ✅ 可单测，方向正确 |
| `/cmd_vel` 单一出口 + `velocity_mux` 仲裁 + `safety_manager` 兜底 | ✅ 安全边界清晰，场景层不能绕过 |
| `object_search_node` 把“探索→确认→接近”封装成一个 Action | ✅ 组合能力放在能力层，语义通用 |
| `FindObjectScenario` 不 import rclpy，返回 effect | ✅ L3 的正确雏形 |
| `custom_msgs` 定义 Action/消息，接口稳定 | ✅ 跨节点契约清楚 |
| `health_monitor` 纯逻辑 + 配置驱动 | ✅ 可扩展性的正面案例 |

#### 1.2.2 结构化问题

**P1：L3 不是“场景层”，仍是“单场景节点”。**

重构前 `ros_nodes/voice_scenario_node.py` 561 行，Action 生命周期代码占了大部分：
`_generation`、`_goal_handle`、`_result_future`、`_wait_and_send_goal`、
`_on_goal_response`、`_on_search_result`、1 Hz 状态发布、急停取消、mission 转发。
效果类型只有 `speak / start_search / cancel_search`。新增“跟着我”需要
`navigate_to` + 持续目标更新，“拿给我”需要 `arm.pick/place` + 返航导航；
按原结构只能扩 `if/elif`，或复制一份节点。

**结论：缺的不是场景代码，而是“场景 ↔ 能力”的通用调用契约。**

**P2：能力层没有统一契约，场景被迫理解传输细节。**

| 能力 | 原传输 | 场景层要知道什么 |
|---|---|---|
| 搜索 | Action `/center/search_object` | ActionClient、wait_for_server、goal、result、cancel |
| 导航 | Action `/center/navigate_to` | 同上 + PoseStamped 构造 |
| 探索 | Action `/center/explore` | 同上 |
| 播报 | Topic `/body/say` | publisher |
| 建图 | Service `/center/map_control` | service client、request/response |
| 检测 | Topic `/center/target_detections` | 消息字段、坐标系、跟踪 id |
| 位姿 | Topic `/center/pose` | 消息字段 |

同一个“调用一个能力”，有四种写法，场景层越写越像 ROS 适配层。

**P3：两个编排中心，任务生命周期有两套。**

- `task_manager_node`（1177 行）：VLA 单步、`ExecuteTask`/`ExecuteMission`、
  map/explore/search/navigate/return_home 子任务、mission 锁、子 Action 管理；
- `voice_scenario_node`（561 行）：语音/文本场景、搜索 Action、播报、取消、急停。

遇到非找物 mission 时，场景节点发布 `/center/mission_request` 交给 `task_manager_node`。
一个用户指令可能横跨两个编排器，取消/超时/状态各维护一套
（`_generation` 与 `_mission_lock`），容易出竞态。

**v4 的边界：** 交互式、可打断、多轮播报的场景（找物/跟随/取物）归 L3
`scenario_node`；一次性长任务（建图/探索/导航/回家）继续归 `task_manager_node`；
场景层通过 `mission` 效果显式转交。

**P4：`edge_server_node` 是 L1/L4 混合的“上帝节点”。**

`ros_nodes/edge_server_node.py` 2068 行，同时承担 HTTP/Web API、场景/语音入口、
STM32 串口、`/cmd_vel` 到地盘、遥测到 `/odom`、音箱/TTS、麦克风、电源、MJPEG、
雷达快照、模块注册表、参数在线修改、健康代理；`edge_web.py` 另有 1704 行路由。
任何上层场景/网页改动都可能触碰底盘链路。

**v4 不重写这个节点**（风险高、收益低），但明确：新增场景只依赖
`/edge/scenario_command` 和 `/center/scenario_status`，不直接改 `edge_server_node`
的运动/串口逻辑；后续可把 HTTP 路由、图传、音箱拆成独立模块。

**P5：跟随/取物的能力缺口没有被建模。**

- `person` 只是 `instruction.object_labels` 的一个检测 label；
- 没有“持续跟踪人”的组合能力，只有 `target_detector_node` 的 `TargetList`；
- 机械臂只有 `/arm/trajectory` 发布点，没有 `/arm/joint_states` 发布者、
  没有 pick/place Action、没有夹爪反馈；
- `health.devices.arm` 明确报 `unknown`。

v4 把这些缺口变成能力目录里的**显式 unavailable**，场景启动前检查并降级，
而不是在场景里写一条永远不成功的抓取链路。

**P6：可观测性是“各写各的 JSON”。**

`/center/scenario_status` 是自由 JSON，搜索/导航/任务各有
`SearchStatus`/`NavStatus`/`MissionStatus`。v4 保留 JSON（兼容 dashboard/
`GET /api/scenario`），但约定统一字段：`scenario / state / active /
target_label / display_name / detail / elapsed_sec / confidence /
last_command / last_source / last_dispatch / calls[] / available_skills[] /
emergency_stop / updated_ms`。

**P7：配置/启动是“节点清单”，不是“场景/能力注册表”。**

公共节点名集中在 `edge_server/launch_nodes.py` 的清单里，组件 launch 与 profile
launch 都从清单取节点，只有 `start_*` 开关和组合关系不同；新增场景要同时改
`setup.py`、节点清单、config、health expected_nodes。v4 增加
`scenario.enabled`、`scenario.follow.*`、`scenario.fetch.*`、
`skills.<id>.{enabled,endpoint,timeout_sec}`，以 `SkillCatalog` 为唯一查询入口。

### 1.3 设计原则

1. **原子能力稳定，组合向上。** 传感器/执行器/导航/检测的接口不因场景变化而改；
   新场景只写编排。
2. **场景只输出效果，不直接调用 ROS。** 纯逻辑场景不 import rclpy，不发布
   `/cmd_vel`，不解析串口，不调用 OpenCV。
3. **能力可用性显式声明。** 缺失能力返回失败或降级，不伪造成功。
4. **生命周期由运行时统一管理。** 启动、取消、抢占、超时、急停、状态发布不再
   每个场景复制一遍。
5. **安全链路独立。** 场景可以取消任务，但急停/障碍/低电量/定位丢失仍由
   `safety_manager_node` + `velocity_mux_node` 兜底。
6. **兼容优先。** 既有 HTTP、Topic、Action、启动参数和 dashboard 行为不变；
   重构以“新增适配层 + 旧入口转发”的方式落地。
7. **先可测，再可跑。** 新场景先写纯逻辑单测，再接 ROS 适配。

---

## 2. 分层架构、能力契约与场景编排

### 2.1 四层模型（L2 内再分 atomic / composite）

沿用项目既有编号：L1 平台/驱动、L2 能力、L3 场景、L4 接入。v4 没有新增
顶层编号，而是把 L2 **拆成两个子层**，让“原子能力”和“组合能力”的边界显式化。

```text
┌──────────────────────────────────────────────────────────────────────┐
│ L4 接入/交互层：统一命令层（Command）                                 │
│  /cmd、/api/command、index/dashboard 文本、ROS /edge/command         │
│  语音/自然语言先解析成 command，再路由；本地原子命令 or 转 L3          │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ CommandRequest / 文本 / JSON / 状态
┌───────────────────────────────▼──────────────────────────────────────┐
│ L3 场景编排层（scenario_node + core/scenarios/*）                     │
│  IntentRouter → ScenarioRuntime → Scenario（纯状态机）→ ScenarioEffect │
│  找物 / 跟随 / 取物；负责“下一步做什么、说什么、何时取消”              │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ ScenarioEffect: call/cancel/speak/mission
┌───────────────────────────────▼──────────────────────────────────────┐
│ L2 能力层（capability）                                               │
│  ┌ L2b 组合能力（composite）──────────────────────────────────────┐   │
│  │ search.object（探索+确认+接近）、search.explore、navigate_to、│   │
│  │ follow_target（待接入）、arm.pick/place（待接入）              │   │
│  └───────────────────────────────────────────────────────────────┘   │
│  ┌ L2a 原子能力（atomic）─────────────────────────────────────────┐   │
│  │ 底盘运动、定位、建图控制、目标检测/测距/跟踪、播报、电源、      │   │
│  │ 安全、健康；core/* 纯逻辑 + ros_nodes/* 薄适配                  │   │
│  └───────────────────────────────────────────────────────────────┘   │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ ROS Action / Service / Topic
┌───────────────────────────────▼──────────────────────────────────────┐
│ L1 平台与驱动层                                                       │
│  ROS 2 Humble、slam_toolbox、Nav2、EKF、相机/雷达/IMU 驱动、           │
│  STM32 固件、Linux、蓝牙、systemd                                      │
└──────────────────────────────────────────────────────────────────────┘
```

| 层 | 职责 | 主要位置 |
|---|---|---|
| L4 交互/接入 | 统一命令层（两层命令、参数校验、路由）；网页/语音/文本只是输入适配 | `core/command.py`、`edge_server/edge_web.py`、`web/` |
| L3 场景编排 | 解析意图、推进场景状态机、决定“说什么/下一步做什么” | `core/scenarios/`、`ros_nodes/scenario_node.py`、`skill_executor.py` |
| L2b 组合能力 | 搜索、导航、探索等通用组合，可被任意场景复用 | `core/object_search.py`、`core/nav_supervisor.py` 等 + `ros_nodes/*_node.py` |
| L2a 原子能力 | 底盘、定位、建图控制、检测、播报、安全、健康 | `core/*.py` + `ros_nodes/*_node.py` |
| L1 平台/驱动 | ROS 2、传感器驱动、STM32 固件、蓝牙、Linux | `drivers/`、`launch/`、`software/body_control` |

### 2.2 依赖规则与目录映射

| 规则 | 说明 |
|---|---|
| 只允许向下依赖 | L3 → L2b → L2a → L1；L2 不允许依赖 L3 |
| L3 不 import rclpy | `core/scenarios/*` 全部可 pytest 直接实例化 |
| L3 不发布 `/cmd_vel` | 速度只能由导航/动作生成器/安全层发布 |
| L2b 不知道用户语义 | `search.object` 只认 label，不认“拖鞋/找东西场景” |
| L2a 不知道场景 | `object_search_node` 不判断“是不是语音触发” |
| 安全永远最高优先级 | 场景取消 ≠ 安全急停；急停由 `safety_manager` 直接覆盖 |
| 能力缺失显式失败 | `SkillCatalog` 声明，`skill.result(ok=false)` 回传 |
| 契约变更走消息 | 高频/强类型接口用 `custom_msgs`，低频状态用 JSON |

```text
software/edge_server/
├── edge_server/core/
│   ├── skills.py                  # L2 能力目录（atomic/composite）
│   ├── scenarios/
│   │   ├── framework.py           # L3 运行时/意图/效果/事件
│   │   ├── find_object.py         # 找物场景（v3 行为兼容）
│   │   ├── follow_person.py       # 跟随场景
│   │   ├── fetch_object.py        # 取物场景
│   │   └── voice_intent.py        # 文本 -> find/cancel
│   ├── object_search.py           # L2b 搜索组合决策
│   └── ...
├── ros_nodes/
│   ├── scenario_node.py           # L3 ROS 适配（取代 voice_scenario_node）
│   ├── skill_executor.py          # L3→L2 效果执行器
│   ├── voice_scenario_node.py     # 兼容入口（18 行）
│   ├── object_search_node.py      # L2b 搜索能力
│   └── ...
└── config/
    ├── robot.yaml                 # 实车完整基线
    ├── debug.yaml                 # 桌面调试薄覆盖（extends robot.yaml）
    └── sim.yaml                   # 仿真薄覆盖（extends robot.yaml）
```

### 2.3 能力目录（SkillCatalog）

#### 2.3.1 描述符

```python
@dataclass(frozen=True)
class SkillDescriptor:
    skill: str          # search.object
    layer: str          # atomic / composite
    transport: str      # action / service / topic / stream
    endpoint: str       # /center/search_object
    description: str
    enabled: bool
    timeout_sec: float
```

`SkillCatalog` 提供：

```python
catalog.has("search.object")                    # 是否可用
catalog.missing(("search.object", "arm.pick"))  # ['arm.pick']
catalog.available_skills()                      # 状态发布用
catalog.as_dict()                               # 调试/API 用
```

endpoint 解析优先级：`scenario.*` 显式配置 > `skills.<id>.endpoint` > 代码默认值。
这样既能让能力目录成为单一来源，也不破坏 v3 已经写好的 `scenario.*` 配置。

#### 2.3.2 当前能力清单

| skill id | 层 | 传输 | endpoint | 可用 | 使用场景 |
|---|---|---|---|---|---|
| `speech.say` | atomic | topic | `/body/say` | ✅ | 找物/跟随/取物 |
| `mapping.control` | atomic | service | `/center/map_control` | ✅ | 建图场景 |
| `search.object` | composite | action | `/center/search_object` | ✅ | 找物/跟随/取物 |
| `search.explore` | composite | action | `/center/explore` | ✅ | 探索/建图 |
| `navigation.navigate_to` | composite | action | `/center/navigate_to` | ✅ | 跟随/取物/回家 |
| `task.mission` | atomic | topic | `/center/mission_request` | ✅ | 建图/探索/导航 |

> 目录只声明 `RosSkillExecutor` 有执行分支的能力。`/center/target_detections`、
> `/center/pose`、`/center/map_info` 作为事件/状态 topic 直接消费；
> `safety.emergency_stop` 在独立安全链路中处理。`arm.pick/place` 未接入前不
> 在默认目录声明，只有配置显式启用并补齐执行适配器后才可用，否则明确失败降级。

#### 2.3.3 能力实现映射

| 能力 | 纯逻辑 | ROS/进程适配 | 对外契约 |
|---|---|---|---|
| 文字/语音输入 | 浏览器文字指令输入框（原 Web Speech 已移除）/ 外部 ASR | `command.js` → `POST /api/command`（与 dashboard 统一）；或外部节点发布 | `/edge/command`（主入口）；`/edge/voice_command`、`/edge/scenario_command` 为兼容层 |
| 意图解析 | `instruction_parser.py`、`scenarios/framework.py` | `scenario_node` 内调用 | `Intent` / `MissionSpec` |
| 语音播报/音箱 | `speaker.py` | `edge_server_node` | `/body/say`、`/api/speaker/*`、`/body/audio_status` |
| 麦克风录音 | `microphone.py` | `edge_server_node` | `/api/microphone/*`、`/edge/audio`、`/body/mic_status` |
| 电源监控 | `power.py` | `edge_server_node` | `/api/power`、`/body/power_status` |
| 目标检测 | `object_detector.py` | `target_detector_node` | `/center/target_detections` |
| 测距/定位投影 | `target_localizer.py` | 同上 | `TargetDetection.position` |
| 目标跟踪 | `target_tracker.py` | 同上 | `track_id` / `hits` / `stable()` |
| 建图/前沿 | `occupancy_map.py` | `map_manager_node` | `/map`、`/center/frontiers`、`/center/map_info` |
| 定位 | `imu_monitor.py`、`pose_utils.py` | `localization_node`、EKF/AMCL | `/center/pose`、`/center/localization_status` |
| 导航 | `nav_supervisor.py` | `navigation_node` | `/center/navigate_to`（Action） |
| 搜索/探索 | `object_search.py` | `object_search_node` | `/center/search_object`、`/center/explore`（Action） |
| 安全 | `safety_checker.py` | `safety_manager_node` | `/center/safety_state` |
| 速度仲裁/底盘 | `velocity_mux.py`、`body_drive.py` | `velocity_mux_node`、`edge_server_node` | `/cmd_vel`、STM32 UART |
| 场景编排 | `scenarios/*`、`skills.py` | `scenario_node`、`skill_executor.py` | `/center/scenario_status`、`/edge/scenario_command` |

### 2.4 能力缺口与接入契约

| 缺口 | 现状 | 接入时需要的契约 | 场景侧变化 |
|---|---|---|---|
| 人的持续跟踪 | 只有 `TargetList`，无稳定 track 状态 | `perception.targets` 提供稳定 track_id/位置；`follow_target` Action 或场景继续用 navigate 复规划 | 跟随场景可切换到 `follow_target` 组合能力 |
| 机械臂抓取 | 只有 `/arm/trajectory` 发布点 | `arm.pick` Action：Goal(label, pose, approach_pose)，Result(ok, info)，Feedback(state) | 打开 `skills.arm.pick.enabled`；注册 handler |
| 机械臂放置 | 无 | `arm.place` Action：Goal(label, delivery_pose) / Result | 打开 `skills.arm.place.enabled`；注册 handler |
| 递物给移动中的人 | 无 owner pose 跟踪 | `delivery_pose` 可动态更新（人当前位置 + standoff） | 取物场景 delivery pose 由跟随能力提供 |

> **原则：** 能力没接上时，场景的 `required_skills` 检查或降级路径必须让用户听到
> 真实原因，而不是“任务成功”。

### 2.5 场景编排模型

#### 2.5.1 一次指令的完整链路

```text
用户说“跟着我”
  │
  ▼
POST /api/command（L4，edge_server_node）
  │  publish /edge/scenario_command JSON
  ▼
scenario_node.on_scenario_command
  │  ScenarioRuntime.handle_text
  ▼
IntentRouter.resolve
  │  Intent(kind="follow", target_label="person")
  ▼
ScenarioRuntime._start_scenario
  │  检查 enabled / required_skills
  ▼
FollowPersonScenario.start
  │  effects: [speak("好的，我来跟着你。"), call(search.object, person)]
  ▼
RosSkillExecutor.execute
  │  ActionClient /center/search_object
  ▼
object_search_node（L2b）
  │  feedback: search.status
  │  result:   search.result
  ▼
ScenarioNode._on_skill_event
  │  ScenarioRuntime.handle_event
  ▼
FollowPersonScenario.handle_event / tick
  │  effects: call(navigation.navigate_to, standoff)
  ▼
navigation_node → /nav/cmd_vel → velocity_mux → /cmd_vel → STM32
```

#### 2.5.2 四类对象

| 对象 | 位置 | 职责 |
|---|---|---|
| `Intent` | `core/scenarios/framework.py` | 文本归一化后的意图：find/follow/fetch/cancel/map/... |
| `Scenario` | `core/scenarios/*.py` | 纯状态机：输入事件，输出效果 |
| `ScenarioEffect` | 同上 | 效果：say / call skill / cancel skill / mission |
| `ScenarioEvent` | 同上 | 能力回灌：search.status/result、nav.result、targets、pose、safety |

#### 2.5.3 效果协议

```python
# 播报
speak("好的，我来跟着你。")

# 调用能力（参数由技能适配器解释）
call_skill("search.object", target_label="person", explore_if_not_found=True)
call_skill("navigation.navigate_to", x=1.2, y=0.8, yaw=0.0, frame_id="map")

# 取消某类能力的所有在途调用
cancel_skill("search.object", "person seen")
cancel_skill("navigation.navigate_to", "replan")

# 转交长任务给 task_manager
forward_mission(spec, text="建图", source="voice")
```

| effect | 执行器动作 |
|---|---|
| `speak` | 发布 `/body/say` |
| `start_search` | 兼容旧找物场景，转成 `search.object` |
| `cancel_search` | 取消 `search.object` 调用 |
| `call` | 按 `skill` 分发 Action/Service/Topic |
| `cancel` | 取消该 skill 的在途调用 |
| `mission` | 组装 `TaskRequest` 发布 `/center/mission_request`，回传 `mission.dispatched` |

#### 2.5.4 事件协议

| event | 来源 | 关键字段 | 使用场景 |
|---|---|---|---|
| `search.started` | Action accepted | target_label, call_id | 找物/跟随 |
| `search.status` | Action feedback | state, detail, explored_ratio, best_confidence, task_id | 找物/跟随/取物 |
| `search.result` | Action result | found, info, confidence, target_pose, approach_pose, distance_m, task_id | 找物/跟随/取物 |
| `search.start_failed` | Action 不可用/拒绝 | reason, task_id | 找物/跟随/取物 |
| `nav.result` | NavigateTo result | success, info, final_pose, goal_id | 跟随/取物 |
| `skill.result` | Service/其他 Action | skill, ok, detail | 取物/建图 |
| `targets` | `/center/target_detections` | observations[]（label/track_id/x/y/frame_id/confidence） | 跟随 |
| `pose` | `/center/pose` | x/y/yaw/frame_id | 跟随 |
| `safety` | `/center/safety_state` | emergency_stop, reason | 全局 |
| `mission.dispatched` | 执行器发布后 | online, text, source | 建图/导航转交 |

#### 2.5.5 调用代际

`search.object` 用 `task_id`，`navigate_to` 用 `goal_id` 标记一次调用；
场景只接受“当前代”的结果，旧调用迟到的 result 不会污染新状态。
这是跟随/取物能够安全取消、重规划的前提。

### 2.6 场景协议与运行时

#### 2.6.1 场景协议

```python
class Scenario(Protocol):
    name: str
    required_skills: Sequence[str]
    optional_skills: Sequence[str]
    emergency_speech: str

    @property
    def active(self) -> bool: ...
    def start(self, intent, now, ctx) -> List[ScenarioEffect]: ...
    def handle_event(self, event, now) -> List[ScenarioEffect]: ...
    def tick(self, now) -> List[ScenarioEffect]: ...
    def cancel(self, reason, now, speech="") -> List[ScenarioEffect]: ...
    def status(self, now) -> Dict[str, Any]: ...
```

`ScenarioRuntime` 统一处理：

- `enabled` 场景白名单；
- `required_skills` 缺失时播报并拒绝启动；
- 新场景抢占旧场景：先 `cancel` 旧场景，再 `start` 新场景；
- 同一场景再次收到指令：交给场景自己决定“切换目标/重启”；
- 急停：取消当前场景并播报该场景的 `emergency_speech`；
- 每次事件/定时 tick 后刷新终态，终态场景不再接收事件；
- 统一状态输出。

#### 2.6.2 时序：取消/抢占

```text
用户：“跟着我”（当前在找拖鞋）
  runtime._start_scenario(follow)
    ├─ find_object.cancel("superseded", speech="好的，切换任务。")
    │    -> [cancel_search, speak]
    └─ follow_person.start(intent)
         -> [speak("好的，我来跟着你。"), call(search.object, person)]
  executor 先取消旧 search goal，再发新的 person search goal
```

### 2.7 三类场景编排配方

#### 2.7.1 找拖鞋（`find_object`）

**目标：** 用户说“帮我找一下拖鞋”，机器人建图/探索、检测、接近，播报结果。

**能力组合：**

```text
search.object("slipper", explore_if_not_found=true)
  = 前沿探索 + 目标检测 + 候选确认 + 导航接近（L2b 内部完成）
+ speech.say
```

**状态机：**

```text
IDLE ──“找拖鞋”──► SEARCHING ──found──► SUCCEEDED
  ▲                    │  │
  │                    │  └── failed/timeout ──► FAILED
  │                    └── “别找了”/急停/切换 ──► CANCELED
  └──────────────────── 下一次指令
```

**配置：** `scenario.max_duration_sec / min_confidence / standoff_distance /
explore_if_not_found / save_map / announce_*`。

**保持兼容：** 状态值仍为 `idle/searching/succeeded/failed/canceled`；
`/body/say` 文案不变；`/api/command`、`/api/scenario` 不变。

**SLAM 的关系：** 找物前如果地图未就绪，`search.object` 的
`explore_if_not_found=true` 会先通过 map 能力启动建图/探索；建图本身仍由
`slam_toolbox` + `map_manager_node` 完成，场景不直接操作 SLAM。要单独建图时，
用户说“建图”，场景层转交 `task_manager`。

#### 2.7.2 跟着我（`follow_person`）

**目标：** 用户说“跟着我”，机器人找到人并保持跟随；跟丢后搜索，找到后继续。

**能力组合：**

```text
search.object("person")           找到人（探索/确认/接近）
perception.targets                持续收到人的 map 系观测
navigation.navigate_to            每次导航到“人前方 standoff 米”
speech.say                        开始/看到/跟丢/恢复/停止播报
```

**状态机：**

```text
IDLE ──“跟着我”──► SEARCHING ──看到人（map 系，连续 confirm_hits）──► FOLLOWING
                      │                                                │  │
                      │ 搜索超时                                        │  │ 人 > lost_timeout 未更新
                      ▼                                                │  ▼
                    FAILED ◄── 搜索超时 ──────────────────────────── LOST
                                                                       │
                                                重新看到人 ◄───────────┘
```

**跟随控制（L3 暂时承担）：**

```text
person P, robot R, standoff d
目标 G = P + d * unit(R - P)      # 机器人站在人与自己连线上，距人 d
if |G - 上次目标| > replan_distance:
    取消旧 nav goal，等 result 后发新 goal
if 人距机器人 <= stop_distance:
    取消 nav，保持距离，不反复发 goal
```

关键参数：

| 参数 | 默认 | 作用 |
|---|---|---|
| `standoff_distance` | 1.2 m | 跟随时与人保持的距离 |
| `stop_distance` | 0.8 m | 小于此距离不再前进 |
| `lost_timeout_sec` | 3.0 s | 多久没看到人判定跟丢 |
| `nav_restart_distance` | 1.0 m | 目标点移动多少后取消重规划 |
| `nav_max_age_sec` | 8.0 s | 单次 nav goal 最长执行时间 |
| `cancel_grace_sec` | 3.0 s | 取消旧 goal 后等待 result 的宽限 |
| `replan_distance` | 0.5 m | 目标点变化小于此值保持不动 |
| `search_timeout_sec` | 60 s | 跟丢后重新搜索的最长时间 |
| `max_duration_sec` | 1800 s | 单次跟随总时长 |

**并发安全：** 同一时刻最多一个 nav goal；重规划时先 `cancel` 并等待
`nav.result`，再发新 goal，避免两个导航目标同时写 `/nav/cmd_vel`。
`task_id/goal_id` 代际过滤保证旧结果不影响新状态。

**当前限制：**

- 人的位置依赖 `target_detector_node` 的 map 系投影；如果定位/相机不稳，会频繁
  lost → search；
- 人检测需要 YOLO/YOLO-World 输出 `person` label；
- 控制循环目前放在 L3（便于快速验证）。当策略稳定后，应提升为 L2b 组合能力
  `follow_target`（Action），L3 只负责说“跟着我/别跟了”和播报。

#### 2.7.3 拿给我（`fetch_object`）

**目标：** 用户说“把桌上的矿泉水拿给我”，机器人找到、抓取、带回、放下/递出。

**能力组合：**

```text
search.object(目标)                 找到并接近
arm.pick                            抓取（当前未接入）
navigation.navigate_to(delivery)    返回主人/投放点
arm.place                           放下/递出（当前未接入）
speech.say                          开始/拿到/送达/失败播报
```

**状态机：**

```text
IDLE ──“把杯子拿给我”──► SEARCHING ──found──► AT_OBJECT
                                                │
                    ┌───────────────────────────┴──────────────────┐
                    │ arm 不可用                                    │ arm 可用
                    ▼                                               ▼
                  FAILED ◄── pick 失败 ───────────────────────── PICKING
                                                                    │ ok
                                                                    ▼
                  FAILED ◄── nav 失败 ───────────────────────── RETURNING
                                                                    │ ok
                                                                    ▼
                  FAILED ◄── place 失败 ─────────────────────── PLACING
                                                                    │ ok
                                                                    ▼
                                                                SUCCEEDED
```

**降级路径（当前实车）：**

```text
skills.arm.pick.enabled=false
  -> 找到目标后播报：“找到杯子了，但机械臂还没接入，我先停在它旁边。”
  -> state=failed, detail="arm.pick unavailable"
```

这比“任务成功”更诚实，也给机械臂接入留下明确接口：打开配置、实现
pick/place Action 后，场景编排无需改动。

**接入机械臂后需要补：**

1. `arm_node`：订阅 `/arm/trajectory`，发布 `/arm/joint_states`；
2. `arm.pick` Action：Goal 带目标 label/pose/approach_pose，Result 带 ok/info；
3. `arm.place` Action：Goal 带 delivery_pose；
4. 配置：
   ```yaml
   skills:
     arm.pick:  {enabled: true, endpoint: "/arm/pick"}
     arm.place: {enabled: true, endpoint: "/arm/place"}
   ```
5. 在 `RosSkillExecutor` 中补齐 `arm.pick/arm.place` 的 Action 适配分支，并把
   Action Result 回传为
   `ScenarioEvent("skill.result", {"skill": "arm.pick", "ok": ...})`。
   （原 `register_handler()` 半成品注册接口已删除，不保留假契约。）
6. 场景侧已实现，无需改 `fetch_object.py`。

**投放点：** `scenario.fetch.delivery_pose` 为空时使用 `instruction.home_pose`。
未来“递到人手里”可通过跟随能力动态更新 delivery pose。

### 2.8 场景状态契约

`/center/scenario_status` 是 `std_msgs/String`（JSON），1 Hz + 变化即发，
TRANSIENT_LOCAL。`GET /api/scenario` 返回最近一帧。

```json
{
  "ok": true,
  "scenario": "follow_person",
  "state": "following",
  "active": true,
  "target_label": "person",
  "display_name": "你",
  "detail": "following to (0.80, 0.00)",
  "elapsed_sec": 12.4,
  "confidence": 0.92,
  "target": [2.0, 0.0],
  "distance_m": 2.0,
  "nav_active": true,
  "search_active": false,
  "last_command": "跟着我",
  "last_source": "voice",
  "last_request_id": "scenario_voice_1760000000000",
  "last_dispatch": "follow",
  "emergency_stop": false,
  "calls": [
    {"call_id": "navigation_navigate_to_3", "skill": "navigation.navigate_to", "state": "active", "age_sec": 1.2, "canceled": false}
  ],
  "available_skills": ["speech.say", "search.object", "navigation.navigate_to"],
  "updated_ms": 1760000000000
}
```

状态含义：

| 场景 | state |
|---|---|
| 找物 | `idle/searching/succeeded/failed/canceled` |
| 跟随 | `idle/searching/following/lost/failed/canceled` |
| 取物 | `idle/searching/at_object/picking/returning/placing/succeeded/failed/canceled` |

配置片段：

```yaml
edge_server:
  scenario:
    enabled: ["find_object", "follow_person", "fetch_object"]
    status_rate_hz: 1.0
    tick_rate_hz: 5.0
    follow:
      target_label: "person"
      standoff_distance: 1.2
      lost_timeout_sec: 3.0
    fetch:
      arm_pick_skill: "arm.pick"
      arm_place_skill: "arm.place"
      delivery_pose: []
  skills:
    arm.pick:  {enabled: false, endpoint: ""}
    arm.place: {enabled: false, endpoint: ""}
```

### 2.9 硬件与部署拓扑

```text
┌──────────────────────────────────────────────────────────────┐
│ 云端 / PC（可选）                                             │
│   Center Server：SmolVLA 推理；Edge 可远程做任务编排/HMI/日志 │
└──────────────────────────┬───────────────────────────────────┘
                           │ DDS / Wi-Fi（建议 5GHz 或有线）
┌──────────────────────────▼───────────────────────────────────┐
│ 机载 Linux（Pi 4B/5 或 Orin Nano）                             │
│   Edge Server :80/:8080（网页/API/图传 + STM32 串口）           │
│   ROS2 Humble：激光/相机驱动、EKF、slam_toolbox、Nav2、          │
│   scenario_node + 导航/搜索/定位/检测节点                      │
└───────┬──────────────────┬──────────────────┬────────────────┘
        │ USB/UART         │ USB/CSI          │ I2C
┌───────▼────────┐ ┌───────▼────────┐ ┌───────▼────────┐
│ LD19/LD06 激光  │ │ USB/CSI 相机    │ │ ICM-45686      │
└────────────────┘ └────────────────┘ └────────────────┘
        │
┌───────▼──────────────────────────────────────────────────────┐
│ STM32F103RCT6/F411：4 路编码器 + 4 路 PWM + 轮速 PID + 看门狗  │
└───────┬──────────────────────────────────────────────────────┘
        │
┌───────▼──────────────────────────────────────────────────────┐
│ TB6612/DRV8871/BTS7960 + 12V 电池 + 5V/5A + 6V/5A + 急停      │
└──────────────────────────────────────────────────────────────┘
```

| 选项 | 车上 | 云端/PC | 说明 |
|---|---|---|---|
| A（推荐） | Pi 跑驱动/EKF/SLAM/Nav2/搜索/场景 | VLA 可远程 | 实时闭环在车上，网络差也可用 |
| B | Orin Nano 跑全部 | 无 | 本地 VLA，成本高 |
| C | 仅 Pi + STM32 | edge_server 远程 | 降级演示；Web/底盘仍在 Pi 本地闭环 |

代码对 A/B/C 相同；区别只是节点放在哪台机器、DDS 网络怎么配。网络方面，
Pi 可用 hostapd/dnsmasq 提供 `RUSH-MOG` AP（`${EDGE_SERVER_IP}`），也可接入现有局域网；
手机/PC 直接访问 Pi 的 80 端口。

### 2.10 Edge Server 与 ROS 的边界

网页/手柄、底盘串口与 ROS 节点已合并到**一台树莓派 Edge Server**：

- `edge_server_node` 在 Pi 上提供 80 端口网页/API、8080 MJPEG；
- 直接通过 Pi UART 连接 STM32 USART3（115200 8N1），发送 ASCII 方向+PWM 命令，
  解析 `$B,...` 编码器/悬崖遥测；
- 网页手柄/摇杆手动控制与 ROS `/cmd_vel` 共用同一个串口出口：**网页手动优先**，
  松开/停止后 ROS 导航恢复；ROS raw 命令保留第二字节并带 1s 租约；
- ROS 侧仍由 `edge_server` 的 VLA/SLAM/导航/搜索/场景节点组成，与 Edge Server 同机运行；
  `health_monitor_node` 的 HTTP `:8090` 由 Edge Server 同机代理；
- 旧的 `base_bridge_node`（二进制串口）仅作为历史兼容保留，
  `robot.yaml` 默认 `base.transport=edge_serial`。

### 2.11 交互/接入层（L4）：统一命令（Command）

#### 2.11.1 一条原则：所有控制入口都是 command

改造前有多条并行入口（手柄 `/cmd`、`/api/voice`、`/api/scenario/execute`），
各自解析、各自发布 topic，参数校验和错误码不统一。现已收敛为 `/cmd` +
`/api/command` 一条链路（旧 `/api/voice`、`/api/scenario/execute` 已删除）：

```text
网页手柄 /cmd ─────┐
POST /api/command ─┼─> CommandRequest(command, args, source, request_id)
index/dashboard 文本 ┤            │
ROS /edge/command ─┘            ▼
                        CommandRouter（本地 atomic / 转发 scenario）
                                │
              ┌─────────────────┴──────────────────┐
         Edge 本地能力                        scenario_node（L3）
   move / vision / camera / speech / system   scenario.* / nav.* / map.* / arm.*
```

- 语音/自然语言**不再是独立通道**：`CommandParser` 先把文本解析成 command
  （例如“帮我找一下拖鞋” → `scenario.find {target:"slipper"}`），再走同一个
  router；解析不出具体命令时退化为 `scenario.text`。
- 解析结果带 `parsed` 字段，网页/日志能直接看到“这句话被理解成了哪条命令”。
- 手柄按键（`button:up:down`）也先变成 `move.button` 再执行，旧协议只是适配器。

#### 2.11.2 命令信封与响应

`POST /api/command` 与 ROS `/edge/command` 支持单条、批量、文本三种形态：

```json
{"command": "move.forward", "args": {"level": 3, "duration_ms": 1500}, "source": "web"}
{"commands": [{"command": "move.stop"}, {"command": "scenario.cancel"}]}
{"text": "帮我找一下拖鞋", "source": "voice"}
```

响应（批量时 `results` 有多条）：

```json
{
  "ok": true, "accepted": true, "status": "ok",
  "request_id": "cmd-...", "source": "voice", "text": "...", "parsed": "scenario.find",
  "commands": [{"command": "scenario.find", "args": {"target": "slipper"}}],
  "results": [{
    "request_id": "cmd-...-1", "command": "scenario.find", "layer": "scenario",
    "ok": true, "status": "forwarded", "message": "已转交场景节点", "data": {}
  }],
  "scenario_online": true
}
```

- `status`：`ok / forwarded / skipped / unavailable / rejected / failed`；
  批量另有 `partial`；
- `scenario_online=false` 时 remote 命令明确失败；但 `scenario.cancel` /
  `nav.cancel` 视为**幂等跳过**（`skipped`，`ok=true`），避免场景节点没起时
  “停”这一条反而报错；
- 每条命令有独立 `request_id`：`GET /api/command/{id}` 查最近状态，
  场景节点用 `/edge/command_result` 回执回填；`GET /api/command` 列最近 N 条。

#### 2.11.3 两层命令

| 层 | 命令域 | 执行位置 | 说明 |
|---|---|---|---|
| 一层 atomic | `move.*` | Edge 本地（STM32 串口） | 前进/后退/横移/转向/斜向/速度/raw/按键/摇杆/停车 |
|  | `vision.*` | Edge 本地（YoloService） | 开关识别、状态、最近目标 |
|  | `camera.*` | Edge 本地 | 图传状态、抓帧（base64） |
|  | `nav.*` | Edge 缓存 + scenario_node | `nav.goto/nav.cancel` 转发；`nav.status` 读 `/center/nav_status` |
|  | `map.control` | scenario_node | 建图 start/stop/save/load/reset |
|  | `arm.*` | scenario_node（未接入） | 返回 `unavailable`，不伪造成功 |
|  | `speech.say` / `system.status` | Edge 本地 | TTS / 状态快照 |
| 二层 scenario | `scenario.find/fetch/follow/mission/cancel/status/text` | scenario_node（status 读 Edge 缓存） | 场景编排，沿用 L3 状态机与技能目录 |

完整参数、枚举、默认值以 `edge_server/core/command.py::CATALOG` 为准；运行时用
`GET /api/command/catalog` 取（含 `available` 与 `args` schema）。

约定：

- 命令 id 为 `<domain>.<verb>[.<qualifier>]`；
- 参数在目录里声明类型/范围/枚举/默认值，**未知参数直接 400**；
- 运动命令 `level` 0..9（0=固件默认速度）、`duration_ms` 到点自动停车；
  语音说“前进”默认 2000 ms，避免一句话让车一直跑；
- 一层/二层是**语义**划分：`nav.goto` 是一层原子能力，
  `scenario.mission{navigate}` 是二层的长任务编排。

#### 2.11.4 自然语言 → command（语音适配）

`CommandParser.parse_text` 的优先级（先安全、后语义）：

1. 裸停车词（停/停下/停止/全部停止/停止所有/急停/stop/stop all）→ **全局 stop 批**：
   `move.stop` + `nav.cancel` + `scenario.cancel`；
2. `选择` / `select`（实车 select 键）→ 同一个全局 stop 批，不再当普通 `move.button`；
3. 取消短语（别找了/停止跟随/取消寻找/stop searching）→ 同一个全局 stop 批；
3. 按键口令（三角/方块/开始/选择…）→ `move.button`；
4. 方向词（前进/后退/左转/右转/左移/右移）→ `move.*`（2 s）；
5. 加速/减速 → `move.speed`；
6. `IntentRouter`：找物/取物/跟随 → `scenario.find/fetch/follow`；
   建图/探索/去某地/回家 → `scenario.mission`；
7. 兜底 → `scenario.text`（原样交给 L3 回答“不是场景任务”）。

**全局 stop 语义**：停车词不再依赖“当前是否有活动场景”的状态回灌，固定下发
`move.stop`（底盘立即停）→ `nav.cancel`（取消独立导航）→ `scenario.cancel`
（场景节点取消活动场景，并 `cancel_all` 搜索/导航/建图等技能调用、向
task_manager 发取消请求）。`/cmd` 的 `button:select:down` / `button:select:press`
（实车习惯：**select 键就是 stop**）走同一条全局批；`button:stop:down`（页面
加载/隐藏兜底）只做普通停车，不取消场景。直接调 `move.stop` 也只停车。

入口兼容矩阵：

| 入口 | 现在怎么处理 |
|---|---|
| `POST /cmd`（button/stick/raw） | `legacy_request()` → `move.button/stick/raw`，仍走同一 router |
| `POST /api/command` | 新规范入口（JSON/表单/纯文本均可） |
| index/dashboard 文本输入 | 统一走 `/api/command`，body `{text,source}` |
| ROS `/edge/voice_command`、`/edge/scenario_command` | scenario_node 继续订阅（外部 ASR/旧脚本兼容） |
| ROS `/edge/command` | 新规范入口（JSON 批量命令） |

> 手柄页已改为常驻“文字指令”输入框（不再依赖 Web Speech / HTTPS）；
> 需要语音时用手机键盘自带听写或外部 ASR 把文本发到 `/api/command`，最终都归一化成 command（见 README §5.10）。

#### 2.11.5 为什么这样分层

- **入口统一**：新增终端（HTTP/ROS/语音/脚本）不用再写一套解析；
- **校验集中**：参数范围/枚举/默认值只在 `CATALOG` 维护，错误码统一；
- **语音可测**：文本 → command 是纯函数，不需要音频/ROS 就能单测；
- **异步边界清晰**：本地能力同步返回；场景/导航/机械臂转发给 L3，用
  `request_id` + `/edge/command_result` + `GET /api/command/{id}` 追踪；
- **安全兜底**：停车/取消优先、语音运动 2 s、`duration_ms` 到期自动停车。

当前限制：

- `arm.*` 尚未接入机械臂，目录中 `available=false`，命令返回 `unavailable`；
- `nav.goto` / `map.control` 的完成状态目前靠 `/center/nav_status` 与场景状态
  观察，`GET /api/command/{id}` 只保证“已转发/已受理”；
- `/cmd` 的高频按键/摇杆仍逐条变成 command，额外开销只有一次 dict 查表。

---

## 3. 能力边界

### 3.1 输入

| 类型 | 话题 | 说明 |
|---|---|---|
| 激光 | `/scan` 或 `/edge/radar` | 2D LaserScan，10Hz+ |
| 图像 | `/camera/color/image_raw` 或 `/edge/video` | bgr8，目标检测/VLA；Astra RGB |
| 音频 | `/edge/audio` 或 `/audio/raw` | 可选，缺失不阻塞 |
| 里程计 | `/odom` 或 `/robot/odometry` | 轮式/EKF |
| IMU | `/imu/data` | ICM-45686，100Hz |
| 关节 | `/joint_states` | 机械臂/轮子 |
| 电池 | `/battery_state` | 电压/百分比 |
| 地图 | `/map` | OccupancyGrid |
| 定位 | `/amcl_pose`、TF | map→odom→base_link |
| 任务 | `/center/execute_task`、`/center/execute_mission`、`/center/mission_request` | 用户/HMI/语音 |
| 场景 | `/edge/scenario_command`、`/edge/voice_command` | 文本/语音场景入口；`source=text/voice` |

### 3.2 输出

| 类型 | 话题/动作 | 说明 |
|---|---|---|
| 底盘速度 | `/cmd_vel` | 唯一最终速度出口 |
| VLA 原始速度 | `/cmd_vel_raw` | 经 mux 仲裁 |
| 导航速度 | `/nav/cmd_vel` | Nav2/直航 |
| 反向速度 | `/reverse/cmd_vel` | 回退/手动 |
| 安全覆盖 | `/safety/cmd_vel_override` | 最高优先级 |
| 机械臂 | `/arm/trajectory` | JointTrajectory |
| 任务请求 | `/task/request`、`/center/mission_request` | 内部/外部 |
| 状态 | `/center/status`、`/center/mission_status`、`/center/nav_status`、`/center/search_status`、`/center/localization_status`、`/center/safety_state`、`/center/velocity_status`、`/center/map_info`、`/center/frontiers`、`/center/target_detections`、`/center/scenario_status` | 可观测性 |
| 健康 | `/center/health`、`/center/healthcheck`、HTTP `:8090/ros/health` | 系统/设备健康 |
| 位姿 | `/center/pose` | map 系，供导航/搜索/目标投影 |

---

## 4. 软件结构

### 4.1 仓库目录

```text
software/
├── edge_server/
│   ├── docs/
│   │   ├── DESIGN.md              # 本文档（分层 + 场景 + 模块 + 接口）
│   │   ├── DEPLOY.md              # 部署与运维
│   │   └── HEALTHCHECK.md         # 健康检查契约
│   ├── edge_server/               # Python 库（尽量不依赖 ROS）
│   │   ├── edge_control.py        # 命令映射 / MotionState / 遥测解析
│   │   ├── edge_web.py            # HTTP 服务器 / 路由 / 静态文件 / 模块代理
│   │   ├── http_health.py         # 健康接口数据组装
│   │   ├── core/                  # 业务核心与纯逻辑
│   │   ├── core/scenarios/        # L3：framework、find/follow/fetch、voice_intent
│   │   ├── sim/                   # 无硬件仿真：body、body_sim、world
│   │   ├── drivers/icm45686.py    # ICM-45686 6 轴寄存器级 I2C 驱动
│   │   ├── utils/                 # 配置、时钟、日志
│   │   └── config/                # robot.yaml（基线）、debug.yaml、sim.yaml
│   ├── ros_nodes/                 # ROS 节点入口（scenario_node / skill_executor / ...）
│   ├── web/                       # 手柄页 / dashboard / JS / CSS
│   ├── launch/                    # 组件(astra/lidar/imu/slam/nav2/ekf) + profile(deploy/autonomy/robot/sim/desktop)
│   ├── tests/                     # pytest + 端到端 / 联调脚本
│   └── setup.py                   # entry_points + launch/config/web 安装清单
├── custom_msgs/                   # 消息 / 服务 / Action（v0.2.0）
├── body_control/                  # STM32F103 固件（FreeRTOS）
│   ├── src/                       # main / controller / ps2_receiver / task_manager / ...
│   └── inc/command.h              # 协议常量、波特率、命令枚举
├── center_server/                 # PC 侧上位机（独立部署）
└── tools/                         # 联调脚本
```

`core/` 中的纯逻辑：`action_planner`、`data_preprocessor`、`body_drive`、`health_monitor`、`imu_monitor`、`instruction_parser`、`nav_supervisor`、`object_detector`、`object_search`、`occupancy_map`、`odometry`、`pose_utils`、`reverse_handler`、`safety_checker`、`speaker`、`microphone`、`power`、`state_machine`、`target_localizer`、`target_tracker`、`velocity_mux`、`vla_engine`、`skills`，以及 `scenarios/`（framework / find_object / follow_person / fetch_object / voice_intent）。

### 4.2 进程形态

**当前部署（systemd）**：`edge_server.service` 常驻 `edge_server_node` + `health_monitor_node`。`lidar_node` 不在该服务内，由可选的 `rush-mog-lidar.service`（`ConditionPathExists=/dev/rush_lidar`）或全栈 launch 启动。

| 进程 | 入口 | 作用 | 端口 |
|---|---|---|---|
| `edge_server_node` | `ros_nodes/edge_server_node.py:main` | 网页/API、串口、`/cmd_vel`→STM32、STM32→`/odom`、蓝牙音箱/语音播报、HFP 麦克风录音、电源监控 | 80、8080 |
| `health_monitor_node` | `ros_nodes/health_monitor_node.py:main` | 话题/设备健康检查 | 127.0.0.1:8090 |
| `scenario_node`（全栈） | `ros_nodes/scenario_node.py:main` | L3 场景编排：意图路由、`ScenarioRuntime`、技能调用、状态发布 | 无 |
| `lidar_node`（可选服务/全栈） | `ros_nodes/lidar_node.py:main` | LD19/D6 UART → `/scan`、静态 TF、`/lidar/status` | 无 |

**两层 launch + 一个公共节点清单**：公共节点名集中在 `edge_server/launch_nodes.py`
（`DEPLOY_NODES` / `VLA_NODES` / `AUTONOMY_NODES` / `CORE_NODES` 等），组件 launch 只起
单一子系统，profile launch 只负责组合与 `start_*` 开关。

| 组件 launch | 内容 |
|---|---|
| `astra.launch.py` | Astra 相机驱动 + `base_link→camera_link` |
| `lidar.launch.py` | `lidar_node` |
| `imu.launch.py` | `imu_node` |
| `slam.launch.py` | 只起 `slam_toolbox`（参数在 `robot.yaml` 的 `slam_toolbox` 段） |
| `nav2.launch.py` | 只起 Nav2 navigation + localization + `/nav/cmd_vel` remap |
| `ekf.launch.py` | 只起 `robot_localization` `ekf_node` |

| profile launch | 内容 |
|---|---|
| `deploy.launch.py` | systemd 最小栈：`edge_server_node` + `health_monitor_node` |
| `autonomy.launch.py` | systemd 自主栈：业务节点 + 可选 `start_slam` / `start_ekf` / `start_nav2` / `start_depth_scan` |
| `robot.launch.py` | 实车手动全栈：基础节点 + 驱动组件（lidar/imu/astra）+ autonomy 业务（可选 slam/ekf/nav2） |
| `sim.launch.py` | 无硬件仿真：body_sim + sim_sensors + 基础节点 + autonomy 业务 + slam |
| `desktop.launch.py` | 桌面假数据联调（配合 `fake_edge_publisher.py`），默认 `debug.yaml`，可裁剪 `start_*` 开关 |

**全栈（可选）**：`robot.launch.py` 会自己起一个 `edge_server_node`，所以和 systemd
的 `deploy.launch.py` 服务二选一，不能同时跑（80 端口冲突）。

### 4.3 节点总览

| # | 节点 | 职责 | 关键输入/输出 |
|---|---|---|---|
| 1 | `center_bridge_node` | 图像/激光/里程计软同步，缓存音频/关节/IMU | → `/center/synced_data`、`/center/robot_state` |
| 2 | `vla_inference_node` | 多模态预处理 + Center SmolVLA（规则桩兜底，异步单飞） | → `/center/action_intent`、`/center/inference_result` |
| 3 | `action_generator_node` | 单步意图 → `/cmd_vel_raw`，发布前安全校验 | → `/arm/trajectory` |
| 4 | `reverse_operation_node` | 急停/回退/机械臂复位/任务撤销/手动接管 | → `/reverse/cmd_vel` |
| 5 | `safety_manager_node` | 障碍/数据/电量/定位/急停 | → `/center/safety_state`、`/safety/cmd_vel_override` |
| 6 | `task_manager_node` | 状态机、VLA 任务、建图/导航/搜索任务编排 | → `/center/status`、`/center/mission_status` |
| 7 | `velocity_mux_node` | 多源速度仲裁 | → `/cmd_vel`、`/center/velocity_status` |
| 8 | `localization_node` | 位姿选择、定位健康度、初始位姿 | → `/center/pose`、`/center/localization_status` |
| 9 | `map_manager_node` | 地图消费、前沿、存取、建图控制 | → `/center/map_info`、`/center/frontiers` |
| 10 | `navigation_node` | `/center/navigate_to`，Nav2/直航后端 | → `/nav/cmd_vel`、`/center/nav_status` |
| 11 | `target_detector_node` | 颜色/YOLO 检测、测距、map 投影、跟踪 | → `/center/target_detections` |
| 12 | `object_search_node` | 前沿探索、目标确认、接近 | → `/center/search_status` |
| 12a | `scenario_node` | 场景编排（L3）：意图路由 + 运行时，组合找物/跟随/取物；`voice_scenario_node` 为兼容别名 | ↔ `/edge/scenario_command`、`/center/scenario_status`、`/body/say`、`/center/{search_object,navigate_to,explore}` |
| 13 | `edge_server_node` | Pi Edge Server：80 网页/API、8080 MJPEG、STM32 ASCII 串口、运动仲裁、悬崖遥测 | ↔ `/cmd_vel`、`/odom`、`/joint_states`、`/base/status`、`/body/cliff_status`、`/center/safety_state`、`/api/command` |
| 13a | `lidar_node` | LD19/D6 UART 驱动，47 字节帧解析/分箱 | → `/scan`、`/lidar/status`、`base_link→laser_link` TF |
| 13b | `base_bridge_node` | 旧版二进制串口桥（legacy） | ↔ `/odom`、`/imu/data`、`/battery_state` |
| 14 | `imu_node` | Pi I2C 直连 ICM-45686 | → `/imu/data` |
| 15 | `health_monitor_node` | 节点/设备健康、HTTP 网关 | → `/center/health`、`/center/healthcheck`、`:8090` |
| 16 | `sim_sensors_node`（仅仿真） | 2D 世界射线/相机/IMU/真值目标、静态 TF | → `/scan`、`/camera/*`、`/imu/data`、`/center/target_detections` |

### 4.4 启动命令

```bash
# 桌面调试（默认 debug.yaml，extends robot.yaml）
ros2 launch edge_server desktop.launch.py

# 实车（robot.yaml + 底盘串口）
ros2 launch edge_server robot.launch.py

# 无硬件仿真
ros2 launch edge_server sim.launch.py

# systemd 自主栈 / 单独外部组件
ros2 launch edge_server autonomy.launch.py config_file:=/opt/edge_server/config/deploy.yaml
ros2 launch edge_server slam.launch.py
ros2 launch edge_server nav2.launch.py map:=/path/to/map.yaml
ros2 launch edge_server ekf.launch.py
```

> 实机启停、systemd 单元、发布与排障见[部署与运维手册](DEPLOY.md)。

---

## 5. 模块详细设计

### 5.1 通信与软同步（`center_bridge_node`）

v1 用 5 路严格/近似同步，真实机器人没有麦克风时会阻塞整条链路。v2 改为：

- `image + laser + odom` 三路 `ApproximateTimeSynchronizer`（窗口 100–120 ms）；
- `audio / joint_states / imu` 采用最近值缓存，缺失时填空消息；
- 以图像帧为主参考，发布 `SyncedSensorData`；
- `RobotState` 单独发布 odom + joint。

QoS：

- 传感器流 `SensorDataQoS`（best effort），兼容真实驱动；
- `/center/status`、`/center/safety_state` 用 TRANSIENT_LOCAL，后启动节点也能拿到最后状态；
- `/map` 发布 TRANSIENT_LOCAL，订阅 VOLATILE（兼容 slam_toolbox 与 map_server）。

### 5.2 多模态预处理（`data_preprocessor.py`）

- 图像：BGR/RGB/gray → 224×224 → float32 CHW [0,1]；
- 激光：`LaserScan.ranges` → float32 一维；
- 音频：PCM s16le → log-mel（numpy 实现，避免 librosa 依赖）；
- 状态：odom `x/y/yaw`、关节字典；
- 打包为 `SyncedDTO` 给 VLA。

### 5.3 VLA 推理（`vla_engine.py`）

- 规则桩：停止/前进/后退/左转/右转/左移/右移；
- 任务意图：建图/探索/搜索/导航/回家；
- `predict(data) -> ActionIntentDTO`，字段：`task_id, target, intent, value, confidence, reverse_request, task_type, object_label, goal_x/y/yaw, waypoint, source, arm_joint_names, arm_positions`；
- 真实模型替换 `_load_model()` 与 `predict()` 即可，接口不变；
- 置信度 < `confidence_threshold` → `needs_confirmation` → `PAUSED`。

**远程 VLA（v3）**：真实 SmolVLA 推理由 `software/center_server` 提供，`vla_engine.backend` 三档：

| backend | 行为 |
|---|---|
| `auto` | 发现 Center 则远程推理；超时/报错/未发现时回退规则桩 |
| `remote` | 只走 Center；`remote.fallback_to_rules=false` 时失败发 `stop`（confidence 0） |
| `stub` | 只用规则桩，不访问网络 |

- **地址发现**：Center 启动/心跳时 `POST /api/center/handshake`（JSON 或表单）上报 IP、端口、`infer_url`；Edge 记录快照，`vla_inference_node` 每 `remote.discovery_interval_sec`（默认 5s）从 `remote.discovery_url`（默认 `http://127.0.0.1/api/center`）拉取地址，调用 Center 的 `/v1/infer`；
- Center 返回 `base_cmd`（第一步速度）→ 按幅值映射成单个底盘意图：前进/后退/左移/右移/左转/右转/停止；
- Center `action.mode=hybrid` 时同时返回 `arm_cmd`（第一步关节目标）→ 填入 `ActionIntentDTO.arm_joint_names/arm_positions` → `custom_msgs/ActionIntent` → `action_generator_node` 经关节限位校验后发布 `/arm/trajectory`；`ActionIntentDTO.source` 标记 `stub`/`remote`；
- 远程调用在 `vla_inference_node` 的 `ThreadPoolExecutor(1)` 里执行：单飞 + 只保留最新帧，不阻塞 ROS 定时器；急停/切模式后丢弃过期结果；
- 失败后进入 `retry_after_sec`（默认 5s）降级窗口并告警；`auto` 在恢复后自动回到远程推理；
- 配置：`vla_engine.remote.*`（`timeout_sec`、`max_rate_hz`、`api_key`、`image_key`、`confidence`、`fallback_to_rules` 等）；握手字段与部署见 `software/edge_server/README.md` §5.5.1 和 `software/center_server/deploy/DEPLOY.md`。

### 5.4 指令解析与任务编排（`instruction_parser.py` + `task_manager_node`）

文本 → `MissionSpec`：

| 关键词 | mission_type | 说明 |
|---|---|---|
| 建图/地图/slam/map | `map` | 建图 + 探索 + 保存 |
| 探索/巡检/explore | `explore` | 前沿探索到覆盖率 |
| 找/寻找/搜索/find | `search` | 目标标签从 `object_labels` 提取 |
| 导航/前往/去/navigate | `navigate` | 命名航点或 `x=.. y=.. yaw=..` |
| 回家/返回/home | `return_home` | `home_pose` |
| 其它 | `vla` | 单步动作 |

航点支持别名：

```yaml
instruction:
  waypoints:
    kitchen: {x: 1.2, y: 0.8, yaw: 0.0, aliases: ["厨房", "kitchen"]}
```

任务入口：

- `ExecuteTask`：VLA 单步；指令命中任务关键词时自动转长任务（已验证“找杯子”）；
- `ExecuteMission`：显式 `map/explore/search/navigate/return_home`；
- `/center/mission_request`：HMI/语音后台任务，`TaskRequest` 带 `task_type`/目标字段。

状态机（`state_machine.py`）：

```text
IDLE ──recv_data──> RECEIVING_DATA ──start_infer──> INFERENCING ──infer_ok──> EXECUTING
  │                       │                              │
  │                       └──── start_mapping/nav/search ─────> MAPPING / NAVIGATING / SEARCHING
  │                                                                   │
  └────────────── reverse_req ────────────────────────────────────────┴──> REVERSING
                                                                          │
                                              task_done/task_failed ──────┴──> TASK_SUCCESS / TASK_FAILED
```

- `MAPPING/NAVIGATING/SEARCHING` 与 `EXECUTING` 互斥；
- 反向操作/急停/模式切换可抢占；
- 任务超时/低置信度/数据超时 → `ERROR`/`PAUSED`/`IDLE`。

### 5.5 SLAM 与地图（`map_manager_node`）

- 订阅 `/map`（slam_toolbox/cartographer/map_server 均可）；
- 每秒发布 `MapInfo`（分辨率、尺寸、原点、known_ratio、frontier_count、map_file）；
- 提取 frontier：free 与 unknown 的 8 邻域边界，BFS 聚类，按 `size/(distance+0.5)` 选点；大图自动下采样（`frontier_max_cells`）；
- `MapControl` 服务：
  - `start`：进入建图状态；
  - `stop`：停止建图；
  - `save`：优先 slam_toolbox `SaveMap`，失败回退内置 PGM+YAML；
  - `load`：读 PGM+YAML，发布 `/map` 供 AMCL/Nav2；
  - `reset`：清空并调用 slam_toolbox `Reset`（若可用）。
- PGM/YAML 与 map_server 兼容：occupied=0、free=254、unknown=205；YAML 含 resolution/origin/thresholds；
- 地图目录：`map_manager.map_dir`（默认 `~/.ros/rush_mog/maps`，实车 `~/rush_mog/maps`）。

### 5.6 定位与 ICM-45686（`localization_node` + `imu_node` + EKF）

#### 5.6.1 坐标树

```text
map ──(AMCL / slam_toolbox)──> odom ──(robot_localization EKF)──> base_link
                                                                  ├── laser_link
                                                                  ├── camera_link
                                                                  └── imu_link
```

- 建图阶段：slam_toolbox 发布 `map→odom`；
- 定位阶段：AMCL 发布 `map→odom`；
- EKF 发布 `odom→base_link`，融合 `/odom` + `/imu/data`；
- 两者不要同时发布 `map→odom`。

#### 5.6.2 EKF 配置（`robot.yaml` 的 `ekf_filter_node.ros__parameters`）

- `two_d_mode: true`，`world_frame: odom`；
- `odom0`：`x,y,yaw,vx,vy,vyaw`；
- `imu0`：`yaw,vyaw`，`imu0_relative: true`；
- ICM-45686 无磁力计；EKF 只使用 yaw + yaw rate，航向由陀螺积分，长期漂移由 AMCL 校正。

#### 5.6.3 ICM-45686 驱动（`drivers/icm45686.py`）

- I2C 地址 0x68/0x69，WHO_AM_I 在 0x72，ICM-45686 固定 0xE9；
- 配置寄存器：PWR_MGMT0=0x10（低噪声 0x0F）、ACCEL_CONFIG0=0x1B、
  GYRO_CONFIG0=0x1C（FS + ODR 位域）；
- 数据寄存器：加速度 0x00..0x05、陀螺 0x06..0x0B、温度 0x0C/0x0D；16 位 little-endian；
- 6 轴，无 AK09916 磁力计，不做 bank 切换；
- 单位：accel m/s²、gyro rad/s、temp °C；
- 校准：`accel_bias/gyro_bias`；
- 输出 `sensor_msgs/Imu`，`orientation_covariance[0] = -1`，
  `magnetic_field_covariance[0] = -1`（交给 EKF）。

#### 5.6.4 定位健康度

`ImuMonitor` 计算：

- 频率/gap、加速度模长、陀螺饱和；
- 静止时估计 z 轴零偏；
- 平面航向：陀螺积分（可选未来外接磁力计的慢速校正）；
- `quality` 0..1、`mag_present/mag_ok`、`online`、`yaw_variance`。

`localization_node`：

- 位姿来源优先级：`/amcl_pose`（<1s）→ TF `map→base_link` → `/odom`（降级）；
- 发布 `/center/pose`、`/center/localization_status`；
- `quality`：amcl 0.95、tf 0.75、odom 0.35，按 IMU/odom 频率扣分；
- 导航 goal 要求 `quality >= navigation.min_localization_quality`（默认 0.35）；
- `/center/set_initial_pose` → 转发 `/initialpose`，重置航向估计。

#### 5.6.5 无磁力计与航向策略

- ICM-45686 只有陀螺 + 加速度，航向由陀螺积分提供，长期漂移由 EKF/AMCL 校正；
- 默认不读取 `/imu/data.magnetic_field`，`LocalizationStatus.mag_ok=false`；
- 如未来外接磁力计，可设置 `imu.has_magnetometer=true`，再由 `ImuMonitor`
  判断 `mag_ok` 后做慢速互补，不硬切 yaw；
- 不再使用 AK09916 的 bypass/CNTL2 寄存器，也不做硬铁/软铁校准。

### 5.7 导航（`navigation_node` + `nav_supervisor.py`）

Action：`/center/navigate_to`（`NavigateTo`）。

| backend | 行为 |
|---|---|
| `nav2` | 转发到 Nav2 `/navigate_to_pose`，反馈/取消/超时 |
| `direct` | 内置直航，发布 `/nav/cmd_vel`；带目标校验、障碍减速、停滞检测 |
| `auto` | Nav2 可用则 Nav2，否则 direct |

直航控制：

```text
dx,dy = goal - pose
dist = hypot(dx,dy)
yaw_err = wrap(atan2(dy,dx) - yaw)
if |yaw_err| > 0.8: 原地转
else:
  body = R(-yaw) * (dx,dy)
  vx = k*body.x*scale, vy = k*body.y*scale (holonomic)
  wz = k_ang*yaw_err
  近距离减速；前方障碍停车/减速
```

安全：

- goal 非有限、容差非法、地图外、占据栅格 → 拒绝；
- map 系 goal 要求 `map_ready` 且定位质量达标；
- 目标落在障碍附近时吸附到最近自由栅格；
- 停滞（`progress_monitor`）、超时、急停、取消 → 回零；
- 无激光数据且 `require_scan` → 拒绝运动。

Nav2 集成：

- `nav2_msgs` 是可选依赖（懒加载）；未安装时自动 direct；
- Nav2 最终速度必须重映射到 `/nav/cmd_vel`（`launch/nav2.launch.py` 用 `SetRemap`），否则会和 mux 抢 `/cmd_vel`；
- `robot.yaml` 顶层的 Nav2 节点块为麦轮/2D 激光起步配置，需实车调参。

### 5.8 目标检测与定位（`target_detector_node`）

```text
图像 -> 检测器（颜色/YOLO） -> bbox
     -> 相机模型：bearing = atan((u-cx)/fx)
     -> 距离：激光方位窗口最近值 / bbox 高度估距
     -> 目标点 base_link -> 用 /center/pose 投影到 map
     -> IoU 跟踪器 -> track_id + 稳定性
     -> TargetList
```

- 颜色检测：HSV 阈值 + 形态学 + 轮廓；无模型依赖；
- YOLO：`ultralytics` 可选，`model_path` 配置；
- 激光窗口默认 ±3°；取最近有效距离（目标更近时优先目标，可能被前景遮挡）；
- bbox 高度估距：`d = fy * real_height / bbox_height_px`；
- 目标位置方差：激光 0.05²、bbox 0.20²、无距离 1.0²；
- 跟踪器：IoU 匹配、`max_age`、`hits`、位置历史；用于“确认不是闪烁检测”。

### 5.9 目标搜索与自主探索（`object_search_node` + `object_search.py`）

Action：

- `/center/search_object`：搜索指定标签；
- `/center/explore`：纯探索到覆盖率阈值。

状态机：

```text
WAITING_MAP
    │ map ready
    ▼
EXPLORING ──候选──> CONFIRMING ──确认──> APPROACHING ──到达──> FOUND
    │                   │                    │
    │ 无前沿/超时        └──丢失──> EXPLORING  └──不可达──> FAILED / 重试
    ▼
FAILED
```

规则：

- 前沿选择：`size/(distance+0.5)`；过滤太远/太小/黑名单；
- 确认：同一 track `hits >= confirm_hits` 且持续 `confirm_time`，位置稳定；
- 发现候选先取消探索导航，停车确认，避免开过去错过；
- 接近点：目标沿“目标→机器人”方向退 `standoff_distance`，朝向目标；
- 导航失败的前沿进入黑名单（`blacklist_sec`），换点；
- 目标丢失超过 `target_lost_timeout` → 回到探索；
- 到达距离 ≤ `standoff + approach_tolerance` → FOUND；
- 覆盖率 ≥ `explore_coverage` 或超时 → FAILED/FOUND；
- 支持 `explore_if_not_found`：无地图时先调用 `map_control start`。

### 5.10 速度仲裁（`velocity_mux_node`）

| 优先级 | 源 | 话题 | 超时 |
|---|---|---|---|
| 0 | 安全覆盖 | `/safety/cmd_vel_override` | 0.6s |
| 1 | 反向/手动 | `/reverse/cmd_vel` | 0.6s |
| 2 | 遥控 | `/teleop/cmd_vel` | 0.5s |
| 3 | Nav2/直航 | `/nav/cmd_vel` | 0.6s |
| 4 | VLA 单步 | `/cmd_vel_raw` | 0.6s |

- 同一时刻只有最高优先级活跃源生效；
- 所有源超时 → 零速度；
- 急停状态直接零速度，源名 `emergency`；
- 输出限幅（`max_linear/max_angular`），防御上游绕过 SafetyChecker；
- 发布 `/center/velocity_status` 便于调试。

### 5.11 安全（`safety_manager_node`）

| 检查 | 触发 | 处理 |
|---|---|---|
| 前方/后方/侧向障碍 | 最近距离 < `obstacle_stop_distance` | 急停，持续覆盖零速度 |
| 传感器超时 | `/center/synced_data` 或 `/scan` 超时 | `data_ok=false`，拒绝运动 |
| 低电量 | `battery_percent < battery_low_percent` | 急停 |
| 定位丢失 | 导航/搜索阶段 `localization_ok=false` 超过 grace | 急停 |
| 手动急停 | `/center/emergency_stop` | 急停/解除 |

- 障碍恢复有滞回：`obstacle_clear_distance > obstacle_stop_distance`；
- 急停覆盖发布到 `/safety/cmd_vel_override`，由 mux 以最高优先级执行；
- `SafetyState` 带给 `task_manager`/`action_generator`/`velocity_mux` 门控。

### 5.12 反向操作（`reverse_operation_node`）

| operation_type | 行为 |
|---|---|
| 0 EMERGENCY_STOP | 零速度 + 机械臂保持 |
| 1 REVERSE_MOVE | 按距离/速度回退，定时停止 |
| 2 ARM_RESET | 发布回 home 的 JointTrajectory |
| 3 TASK_CANCEL | 零速度 + 任务取消 |
| 4 MANUAL_OVERRIDE | 切换手动，暂停自动 |

- 优先级高于 Nav2/VLA；
- 回退期间按 10Hz 重复发布，覆盖普通速度；
- `task_manager` 收到反向操作会取消当前 mission 的 sub-action。

### 5.13 底盘桥（`edge_server_node` + STM32 ASCII）

Pi 上的 `edge_server_node` 直接经 UART 连接 STM32 USART3（115200 8N1）。主机侧逻辑在 `edge_server/edge_control.py`（纯逻辑，可单测）：

- 按钮/摇杆消息映射与 `software/api.yaml` 完全一致（映射表见 §8.2）；
- 网页手动命令按下后保持，`edge_server_node` 每 `motion_keepalive_ms`（100–600ms）重发；摇杆只重发方向字节，避免覆盖速度/微调；`edge.motion.resend_manual=true` 可恢复旧的周期性重发；
- ROS `/cmd_vel` 量化为方向+PWM（`body_drive.twist_to_body_command`），保留第二字节并带 1s 租约；调用方停止续租后自动发 `0`；
- 网页手动控制优先于 ROS `/cmd_vel`，网页松开/停止后导航恢复；
- 急停/安全状态、串口断开、遥测超时都会回零；
- 遥测经麦轮正运动学积分发布 `/odom`、`/joint_states`、`/base/status`。

MJPEG 在 8080 端口，订阅 ROS `/camera/color/image_raw`，由 `cv_bridge` 转 JPEG；相机未就绪返回 503。80 端口 `/stream` 返回 302 到 8080。协议细节见 §8，HTTP 路由见 §7.5。

### 5.14 健康检查（`health_monitor_node` + `health_monitor.py`）

目标：给同机 Edge Server/dashboard 一个只读接口，回答“ROS/设备是否健康、能否继续接任务”。

```text
/scan /camera /imu /audio /joint_states /odom /base/status /battery_state
        │
        ▼
health_monitor_node
  ├─ 设备注册表（health.devices）→ 订阅/超时/频率/指标校验
  ├─ ROS graph：get_node_names() + count_publishers()
  ├─ /center/safety_state（TRANSIENT_LOCAL）→ 急停/安全超时
  ├─ /center/health（HealthStatus，1 Hz，TRANSIENT_LOCAL）
  ├─ /center/healthcheck（HealthCheck 服务）
  └─ HTTP :8090（/ros/health 等，stdlib ThreadingHTTPServer）
```

状态语义：

- 设备：`ok` / `degraded` / `error` / `unknown` / `disabled`；
- 整体：`ok` / `starting` / `degraded` / `error` / `disabled`；
- 判定优先级：必需设备 error > 期望节点缺失 > 安全状态超时 > 宽限期 > 设备 degraded > 可选设备 error > 急停 > `strict_unknown` > ok；
- `ready = (ok|degraded) && !emergency_stop`；
- 启动宽限期避免“节点刚启动还没来得及发布”被误报。

关键设计：

1. **纯逻辑与 ROS 解耦**：`core/health_monitor.py` 不 import rclpy，29 项单测覆盖状态机；
2. **配置驱动**：设备 topic/message_type/频率/超时/required 全部在 YAML，新增设备无需改代码；
3. **诚实报告 unknown**：机械臂当前无反馈话题报 `unknown`；音箱已发布 `/body/audio_status`，`online=false` 报 `degraded`，不伪造 `ok`；
4. **HTTP 线程安全**：节点按 1 Hz 预计算 JSON 快照，HTTP 线程只读快照，不调用 rclpy；
5. **失败降级**：HTTP 端口占用只记录 `http.bound=false`，ROS 话题/服务仍工作；单次快照异常不退出节点；
6. **默认安全**：代码和 `robot.yaml` 默认监听 `127.0.0.1`，由同机 Edge Server 代理；跨机监控才改 `0.0.0.0` 并启用 `api_key`；
7. **晚加入兼容**：健康话题/安全状态均用 TRANSIENT_LOCAL，后启动的 HMI 也能拿到最后一帧；
8. **参数可调**：`/ros/params` 暴露健康频率/宽限期/设备频率/超时/required，修改在运行时生效，重启回 YAML。

接口契约、JSON 字段、设备反馈协议和 Edge Server/dashboard 接入示例见[健康检查契约](HEALTHCHECK.md)。

### 5.15 场景运行时（`scenario_node` + `core/scenarios/`）

本节只写 v4 的实现落点；分层、能力契约、效果/事件与三类场景配方见 §2.3–§2.8。

**纯逻辑模块（不 import rclpy）：**

| 模块 | 职责 |
|---|---|
| `core/skills.py` | `SkillDescriptor` / `SkillCatalog`：能力是否存在、传输方式、endpoint、超时 |
| `core/scenarios/framework.py` | `IntentRouter`、`ScenarioRuntime`、`ScenarioEffect`、`ScenarioEvent`、`Intent` |
| `core/scenarios/find_object.py` | 找物状态机（v3 行为兼容） |
| `core/scenarios/follow_person.py` | 跟随状态机（搜索/锁定/导航保持/跟丢/恢复） |
| `core/scenarios/fetch_object.py` | 取物状态机（搜索/抓取/返航/放置/降级） |
| `core/scenarios/voice_intent.py` | 文本 → find/cancel/ignore（v3 兼容） |

**ROS 适配：**

| 模块 | 职责 |
|---|---|
| `ros_nodes/scenario_node.py` | 订阅命令/位姿/目标/安全，调用 `ScenarioRuntime`，发布状态；5 Hz tick + 1 Hz status |
| `ros_nodes/skill_executor.py` | 唯一把 `ScenarioEffect` 翻译成 Action/Service/Topic 的地方；管理在途调用、取消与代际 |
| `ros_nodes/voice_scenario_node.py` | 18 行兼容壳，指向 `scenario_node.main` |

**订阅与发布：**

| 方向 | 接口 | 说明 |
|---|---|---|
| 订阅 | `/edge/scenario_command` | 通用场景文本（JSON `{text, source, request_id}` 或纯文本） |
| 订阅 | `/edge/voice_command` | 兼容外部 ASR / 旧接口 |
| 订阅 | `/center/pose` | 跟随/取物的位姿事件；找到目标后的距离播报 |
| 订阅 | `/center/target_detections` | 跟随的 map 系目标观测（base_link 观测被忽略） |
| 订阅 | `/center/safety_state` | 急停取消当前场景 |
| 发布 | `/body/say` | TTS 播报 |
| 发布 | `/center/scenario_status` | 统一 JSON 状态，1 Hz + 变化即发，TRANSIENT_LOCAL |
| 发布 | `/center/mission_request` | 建图/探索/导航/回家转交 `task_manager_node` |
| Action | `/center/search_object` | 找物/跟随/取物的搜索能力 |
| Action | `/center/navigate_to` | 跟随/取物的导航能力 |
| Service | `/center/map_control` | 可选建图控制，由能力目录配置 |

> 与 v3 的差异：v3 节点显式订阅 `/center/search_status`；v4 由
> `skill_executor` 消费 `SearchObject` Action feedback 并转成 `search.status`
> 事件，避免“topic + feedback”两套进度源。`/center/search_status` 仍由
> `object_search_node` 发布，供其它消费者使用。

**生命周期实现：**

- 同一时刻只有一个活动场景；新场景启动前先取消旧场景（`ScenarioRuntime`）；
- 每个 Action goal 带 `task_id`/`goal_id`，旧调用迟到的 result 被过滤；
- 急停：`ScenarioRuntime` 取消当前场景并播报 `emergency_speech`，随后
  `skill_executor.cancel_all()` 兜底；
- 终态场景不再接收事件；状态保留在 `_last`，直到下一次指令。

**HTTP 与网页：**

- `POST /api/command` 为统一命令入口（`/api/voice`、`/api/scenario/execute` 已删除）；
- `GET /api/scenario` 返回 `/center/scenario_status` 最近一帧；
- `web/command.js`、`web/dashboard.js` 已识别 `following/lost/at_object/picking/
  returning/placing` 等新状态；只改显示，不改接口。

**配置：** `scenario.*`（topic、时长、standoff、播报开关、`follow.*`、`fetch.*`、
`enabled`）与 `skills.*`（能力开关/endpoint）。完整片段见 §2.8。

**失败与降级**见 §10.2。

---

## 6. 关键链路与数据流

### 6.1 按钮点击（网页 → STM32）

以按住“↑”为例，消息是 `button:up:down`：

| 步骤 | 位置 | 做什么 |
|---|---|---|
| 1 | `web/index.html` `pressButton()` → `sendRawCmd()` | `fetch('/cmd', {method:'POST', body:'button:up:down'})`，纯文本 |
| 2 | `edge_server/edge_web.py` `do_POST()` | 识别 `/cmd`，调 `app.control(text)` |
| 3 | `EdgeHttpApp.control()` | 长度校验，调 `runtime.handle_command(text)` |
| 4 | `ros_nodes/edge_server_node.py` `handle_command()` | 急停检查，`command.legacy_request()`（兼容层）转 `CommandRequest` |
| 5 | `CommandRouter` → `_command_move()` | 拆 `button:key:event` 并经统一命令路由 |
| 6 | `BodyProtocol.button_command()` | `up → "1"`；松开 `up → "0"` |
| 7 | `MotionState.apply_manual()` | 记录持续运动状态；松开时清状态并发 `"0"` |
| 8 | `EdgeServerNode._send_command()` | 0.15s 内相同命令去重；`force=True` 时跳过 |
| 9 | `SerialLink.write()` | `serial.write("1\n")`；端口未打开直接返回 False |
| 10 | STM32 `ps2_receiver.c` `USART3_IRQHandler()` | 收字节，遇 `\n`/`\r` 组帧，`send_to_queue_isr()` |
| 11 | `task_manager.c` `exe_task_from_queue()` | 从队列取命令 |
| 12 | `controller.c` `execute_command()` | **`LED = !LED`**，查命令表，调对应执行器 |

关键点：

- 命令是 **ASCII + 换行**，不是二进制帧；`SerialLink.write()` 负责补 `\n`；
- 网页按钮/摇杆**按下时只发一次**，松开/停止时再发一次；STM32 会锁存运动状态，按住期间不需要重发；
- 松开方向键发 `"0"`；`square/circle` 松开发 `"I"`（直行）；页面隐藏用 `sendBeacon('/cmd', 'button:stop:down')` 兜底；
- `handle_command()` 只在急停时返回空；**串口没打开也会返回命令**（HTTP 仍回 `ok`），所以“接口 200”不等于“STM32 收到了”；
- 每条命令、串口连接/断开、急停、租约超时都会写入节点内的 120 条环形缓冲（`_record_event`），dashboard 通过 `/api/events` 展示；服务重启后清空。

### 6.2 遥测 / 里程计（STM32 → ROS）

| 步骤 | 位置 | 说明 |
|---|---|---|
| 1 | `encoder_sensor.c` `encoder_telemetry_task()` | 每 50ms（20Hz）组一帧 |
| 2 | `encoder_uart_write()` | USART3 PB10 阻塞发送，115200 约 4~5ms |
| 3 | `SerialLink._loop()` | `readline()` 收行，UTF-8 解码 |
| 4 | `_on_serial_line()` | `parse_body_line()` 校验 |
| 5 | `_update_odom()` | 四轮 mm/s → `WheelOdometry` |
| 6 | `on_odom_timer()` / `on_status_timer()` | 发布 `/odom`、`/joint_states`、`/base/status` |

当前固件每帧 9 段：

```text
$B,<seq>,<uptime_ms>,<fl_mm_s>,<fr_mm_s>,<rl_mm_s>,<rr_mm_s>,<distance_mm>,<cliff_mask>\n
```

- 兼容旧 8 段帧（无 `cliff_mask`，`cliff_available=false`）；
- 解析失败（段数不对、数字非法、速度越界 ±5000、悬崖掩码越界）整帧丢弃；`/status` 里 `encoder_ok=true` 表示最近 2 秒收到过合法帧。

里程计几何在 `edge_server/core/odometry.py`，参数来自 `robot.yaml`：

- `wheel_radius`、`wheelbase_x`、`track_y`、`encoder_cpr`；
- `sign_fl/fr/rl/rr` 修正轮子安装方向；
- `publish_tf` 默认 false（由 EKF 发 `odom→base_link`）。

### 6.3 VLA 单步

```text
edge/Pi sensors → bridge_node → /center/synced_data
    → vla_inference_node → /center/action_intent
    → action_generator_node → /cmd_vel_raw
    → velocity_mux_node → /cmd_vel → edge_server_node → STM32
```

### 6.4 建图

```text
/scan + /odom + /imu/data → slam_toolbox → /map
    → map_manager_node → /center/map_info + /center/frontiers
    → task_manager (map) → object_search (explore) → navigation_node → /nav/cmd_vel
    → mux → /cmd_vel → edge_server_node → STM32
```

### 6.5 目标搜索

```text
/camera/color/image_raw + /camera/depth/image_raw + /scan + /center/pose
    → target_detector_node → /center/target_detections
    → object_search_node (SearchCoordinator)
        ├─ /center/frontiers + /center/map_info → 探索目标
        ├─ /center/navigate_to → navigation_node → /nav/cmd_vel
        └─ 确认目标 → 接近 → SearchObject.Result(target_pose)
    → task_manager → ExecuteTask/ExecuteMission.Result
```

### 6.6 急停

```text
急停按钮/服务/障碍/低电量/定位丢失
    → safety_manager_node → /center/safety_state + /safety/cmd_vel_override
    → velocity_mux_node → /cmd_vel=0
    → task_manager/action_generator 门控
```

安全链路始终独立存在：

```text
safety_manager_node → /safety/cmd_vel_override → velocity_mux_node → /cmd_vel
```

场景层不能绕过它；急停时场景节点也会收到 `/center/safety_state` 并取消搜索。

### 6.7 找东西端到端（文字/语音入口）

```text
手柄页文字输入（手机键盘 🎤 听写可选）
  │ POST /api/command  "帮我找一下拖鞋"
  ▼
edge_server_node ──publish──► /edge/command
  │
  ▼
scenario_node（兼容名 voice_scenario_node）
  ├─ InstructionParser：找 → search，拖鞋 → slipper
  ├─ FindObjectScenario：SEARCHING
  ├─ publish /body/say "好的，我去找拖鞋"
  └─ Action /center/search_object(target_label=slipper)
        │
        ▼
object_search_node
  ├─ 无地图 → /center/map_control(start) + 建图
  ├─ /center/frontiers + /center/pose → 选前沿
  ├─ /center/navigate_to → navigation_node → /nav/cmd_vel
  ├─ /center/target_detections ← target_detector_node ← camera + depth + lidar
  ├─ 候选确认 → 接近
  └─ Result(found=true, target_pose, confidence)
        │
        ▼
scenario_node（兼容名 voice_scenario_node）
  ├─ publish /body/say "找到拖鞋了，就在前面大约0.6米"
  └─ publish /center/scenario_status → Edge /api/scenario → 网页状态
```

### 6.8 跟随端到端

```text
“跟着我”
  → IntentRouter: follow
  → FollowPersonScenario.start
      ├─ /body/say “好的，我来跟着你。”
      └─ search.object(person)
            → 搜索 Action 找到人 / 或 targets 事件连续确认
  → FOLLOWING
      ├─ /center/target_detections（map 系 person）
      ├─ /center/pose
      ├─ 计算 standoff 目标 G
      └─ navigation.navigate_to(G)
            → /nav/cmd_vel → velocity_mux → /cmd_vel
  → 人移动 > replan_distance：取消旧 goal，等 nav.result 后发新 goal
  → 3 s 没有 map 系目标：LOST → search.object(person) 重搜
  → “别跟了”/急停：取消 search/nav，播报并回 IDLE
```

### 6.9 取物端到端

```text
“把桌上的矿泉水拿给我”
  → IntentRouter: fetch, label=bottle, display=矿泉水
  → FetchObjectScenario.start
      ├─ search.object(bottle)
      └─ 找到后：
          ├─ arm.pick 不可用 → /body/say “找到了，但机械臂还没接入”，state=failed
          └─ arm.pick 可用 → PICKING
                → arm.pick 成功 → RETURNING → navigate_to(delivery_pose)
                → 到达 → PLACING → arm.place
                → SUCCEEDED → /body/say “矿泉水拿来了。”
```

机械臂缺失时不会伪造成功；这是 v4 的显式降级路径。

---

## 7. 接口设计

### 7.1 话题

**传感器与外部输入**

| 话题 | 类型 | 方向 | 说明 |
|---|---|---|---|
| `/scan`、`/edge/radar` | `sensor_msgs/LaserScan` | 发布/订阅 | 激光；实车由 `lidar_node` 发布 |
| `/lidar/status` | `std_msgs/String` | 发布 | LD19/D6 串口、CRC、扫描状态（1 Hz） |
| `/camera/color/image_raw` | `sensor_msgs/Image` | 发布/订阅 | Astra RGB / MJPEG / 目标检测 |
| `/camera/depth/image_raw` | `sensor_msgs/Image` | 发布/订阅 | Astra 深度 / 目标测距 |
| `/edge/video` | `sensor_msgs/Image` | 发布/订阅 | 兼容旧图像入口 |
| `/edge/audio` | `custom_msgs/AudioData` | 发布/订阅 | HFP 录音时 10 Hz PCM（s16le/8k/mono） |
| `/odom`、`/robot/odometry` | `nav_msgs/Odometry` | 订阅 | 里程计 |
| `/imu/data` | `sensor_msgs/Imu` | 订阅 | IMU |
| `/joint_states` | `sensor_msgs/JointState` | 订阅 | 关节 |
| `/battery_state` | `sensor_msgs/BatteryState` | 订阅 | 电池 |
| `/map` | `nav_msgs/OccupancyGrid` | 订阅/发布 | 地图 |
| `/amcl_pose` | `geometry_msgs/PoseWithCovarianceStamped` | 订阅 | AMCL |
| `/initialpose` | `geometry_msgs/PoseWithCovarianceStamped` | 发布 | 初始位姿 |

**内部状态与任务**

| 话题 | 类型 | 方向 | 说明 |
|---|---|---|---|
| `/center/synced_data` | `custom_msgs/SyncedSensorData` | 发布 | 软同步 |
| `/center/robot_state` | `custom_msgs/RobotState` | 发布 | 状态 |
| `/center/action_intent` | `custom_msgs/ActionIntent` | 发布 | 意图 |
| `/center/inference_result` | `custom_msgs/InferenceResult` | 发布 | 推理结果 |
| `/center/status` | `custom_msgs/SystemStatus` | 发布 | 状态机 |
| `/center/mission_status` | `custom_msgs/MissionStatus` | 发布 | 长任务进度 |
| `/center/safety_state` | `custom_msgs/SafetyState` | 发布 | 安全 |
| `/center/map_info` | `custom_msgs/MapInfo` | 发布 | 地图摘要 |
| `/center/frontiers` | `custom_msgs/FrontierList` | 发布 | 前沿 |
| `/center/pose` | `geometry_msgs/PoseWithCovarianceStamped` | 发布 | map 位姿 |
| `/center/localization_status` | `custom_msgs/LocalizationStatus` | 发布 | 定位健康 |
| `/center/nav_status` | `custom_msgs/NavStatus` | 发布 | 导航状态 |
| `/center/target_detections` | `custom_msgs/TargetList` | 发布 | 目标 |
| `/center/search_status` | `custom_msgs/SearchStatus` | 发布 | 搜索状态 |
| `/center/velocity_status` | `custom_msgs/VelocityMuxStatus` | 发布 | 速度源 |
| `/center/health` | `custom_msgs/HealthStatus` | 发布 | 系统/设备健康（1 Hz，TRANSIENT_LOCAL） |
| `/task/request` | `custom_msgs/TaskRequest` | 发布/订阅 | 内部任务 |
| `/center/mission_request` | `custom_msgs/TaskRequest` | 订阅 | 外部任务 |

**底盘、交互与执行器**

| 话题 | 类型 | 方向 | 说明 |
|---|---|---|---|
| `/base/status` | `std_msgs/String` | 发布/订阅 | STM32 遥测 JSON（底盘/健康，含 cliff） |
| `/body/cliff_status` | `std_msgs/String` | 发布 | 悬崖左右/触发状态 JSON（1 Hz） |
| `/arm/joint_states` | `sensor_msgs/JointState` | 订阅 | 机械臂回读（待接入） |
| `/body/say` | `std_msgs/String` | 订阅 | 文本 → TTS → 蓝牙音箱 |
| `/edge/scenario_command` | `std_msgs/String` | 订阅 | 通用场景指令 JSON `{text, source, request_id}`；文本/语音统一入口 |
| `/edge/voice_command` | `std_msgs/String` | 订阅 | 兼容：语音文本 → 场景编排层；外部 ASR/旧接口 |
| `/center/scenario_status` | `std_msgs/String` | 发布 | 场景状态 JSON（1 Hz，TRANSIENT_LOCAL）；`GET /api/scenario` 数据源 |
| `/body/audio_status` | `std_msgs/String` | 发布 | 音箱状态 JSON（1 Hz） |
| `/body/mic_status` | `std_msgs/String` | 发布 | HFP 麦克风状态 JSON（1 Hz） |
| `/body/power_status` | `std_msgs/String` | 发布 | 树莓派电源状态 JSON（1 Hz） |
| `/cmd_vel` | `geometry_msgs/Twist` | 发布 | 最终速度 |
| `/cmd_vel_raw` | `geometry_msgs/Twist` | 发布 | VLA 原始 |
| `/nav/cmd_vel` | `geometry_msgs/Twist` | 发布 | 导航速度 |
| `/reverse/cmd_vel` | `geometry_msgs/Twist` | 发布 | 反向速度 |
| `/safety/cmd_vel_override` | `geometry_msgs/Twist` | 发布 | 安全覆盖 |
| `/teleop/cmd_vel` | `geometry_msgs/Twist` | 订阅 | 遥控 |
| `/arm/trajectory` | `trajectory_msgs/JointTrajectory` | 发布 | 机械臂 |

### 7.2 服务

| 服务 | 类型 | 说明 |
|---|---|---|
| `/center/set_mode` | `custom_msgs/SetMode` | auto/manual/reverse |
| `/center/emergency_stop` | `custom_msgs/EmergencyStop` | 急停/解除 |
| `/center/map_control` | `custom_msgs/MapControl` | start/stop/save/load/reset |
| `/center/set_initial_pose` | `custom_msgs/SetInitialPose` | 设置初始位姿 |
| `/center/healthcheck` | `custom_msgs/HealthCheck` | 全部/指定设备健康快照 |

### 7.3 Action

| Action | Goal | Result |
|---|---|---|
| `/center/execute_task` | task_id, instruction, task_type, target_* | success, info, target_pose, approach_pose, confidence, elapsed |
| `/center/execute_mission` | mission_id, mission_type, target_*, max_duration, save_map, target_coverage | success, info, target_pose, approach_pose, confidence, elapsed |
| `/center/navigate_to` | target_pose, tolerance, timeout, goal_id, avoid_obstacles | success, info, final_pose, elapsed |
| `/center/explore` | mission_id, max_duration, target_coverage | success, info, coverage, elapsed |
| `/center/search_object` | task_id, target_label, min_confidence, max_duration, standoff, explore_if_not_found, save_map | found, info, target_pose, approach_pose, confidence, elapsed |

### 7.4 消息

`AudioData`、`SyncedSensorData`、`RobotState`、`TaskRequest`、`ActionIntent`、`ReverseOperation`、`InferenceResult`、`SafetyState`、`SystemStatus`、`MapInfo`、`Frontier`、`FrontierList`、`TargetDetection`、`TargetList`、`LocalizationStatus`、`NavStatus`、`SearchStatus`、`MissionStatus`、`VelocityMuxStatus`、`DeviceHealth`、`HealthStatus`。

### 7.5 HTTP / Web 层

80 端口（完整契约见 `software/api.yaml`）：

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/cmd` | 纯文本 `button:...` / `stick:...` / `raw:...` |
| GET | `/status` | 运行状态（含 `motion` 当前指令） |
| GET | `/api/body` | 遥测详情 + `motion` 当前指令/来源/持续时长 |
| GET | `/api/radar` | 雷达地图快照：降采样 `/map` + `/scan` + `/center/pose`（dashboard 实时监控） |
| GET | `/api/events?limit=N` | 最近 N 条运行事件（命令/串口/急停/超时） |
| GET | `/api/speaker` | 蓝牙音箱/TTS/播放状态 |
| POST | `/api/speaker/{connect,say,play,volume,stop}` | 连接/TTS/播放文件/音量/停止 |
| GET | `/api/microphone` | HFP 麦克风/录音状态 |
| POST | `/api/microphone/{start,stop,play,volume,list}` | 录音/回放/音量/列表 |
| GET | `/api/microphone/recordings[/{name}]` | 录音列表/WAV 下载 |
| GET | `/api/power` | 树莓派欠压/降频/温度/核心电压状态 |
| POST | `/api/command` | 统一命令入口（文本/结构化命令，含场景命令） |
| GET | `/api/scenario` | 场景状态（只读）+ `/center/scenario_status` 最近一帧 |
| GET | `/api/modules` | 模块注册表 |
| GET | `/api/modules/edge/params` | 可调参数（含 `speaker_volume`） |
| POST | `/api/modules/edge/params` | 改参数（keepalive/fps/speaker_volume） |
| GET | `/api/modules/ros/health` | 代理 8090 健康接口 |
| POST | `/api/center/handshake` | Center 启动/心跳握手，记录 IP、端口、`infer_url` |
| GET | `/api/center` | 最近一次 CENTER 握手快照（VLA 节点据此发现推理地址） |
| GET | `/stream` | 302 跳到 `:8080/stream` |
| GET | 其他 | `web/` 静态文件 |

前端文件：

| 文件 | 作用 |
|---|---|
| `web/index.html` | 手柄页；按钮/摇杆事件、`/cmd` 发送、stop beacon、文字指令输入框 |
| `web/ps2.js` / `ps2.css` | 手柄视觉与交互 |
| `web/dashboard.html` / `dashboard.js` | 数字孪生：EDGE + ROS 2 合并节点、BOM 硬件矩阵、蓝牙音箱/语音播报/麦克风录音面板 |
| `web/command.js` | 文字指令输入（与 dashboard 统一走 `/api/command`，状态轮询 `/api/scenario`） |
| `web/yolo.html` / `yolo-page.js` / `yolo.css` | `/yolo` 识别页：图传 + 叠框 + 阈值/帧率/模型信息 |
| `web/yolo-common.js` | 页面共用的 `/api/yolo` 客户端与画框（手柄页 🦞 也复用） |
| `web/yolo.js` | 手柄页 🦞 快捷开关：调用服务端 ONNX 推理并叠框（不再依赖 tfjs/COCO-SSD） |

注意：`/cmd` 只接受**纯文本**，不要发 JSON；页面改动后要 `colcon build` + `systemctl restart`，浏览器再 Ctrl-F5。

### 7.6 健康检查接口

对外主接口是 HTTP（供同机 Edge Server/dashboard），ROS 原生接口同时保留：

| 接口 | 类型 | 说明 |
|---|---|---|
| `GET /ros/health` | HTTP | 详细健康快照（别名 `/v1/health`、`/health`、`/healthcheck`） |
| `GET /ros/health/devices/{id}` | HTTP | 单设备健康 |
| `GET/POST /ros/params` | HTTP | 健康监控参数查看/运行时修改 |
| `GET /ros/healthz`、`GET /ros/readyz` | HTTP | 存活/就绪探针（readyz 503 表示未就绪） |
| `/center/health` | `custom_msgs/HealthStatus` | 1 Hz，TRANSIENT_LOCAL |
| `/center/healthcheck` | `custom_msgs/HealthCheck` | 全部/指定设备，支持 `include_metrics` |

整体状态：`ok` / `starting` / `degraded` / `error` / `disabled`；设备状态：`ok` / `degraded` / `error` / `unknown` / `disabled`。

代码与 `robot.yaml` 默认监听 `127.0.0.1:8090`，由同机 Edge Server 代理；跨机监控再改 `0.0.0.0` 并设置 `api_key`。完整字段、设备清单、反馈协议和接入示例见[健康检查契约](HEALTHCHECK.md)。

### 7.7 场景状态接口

| 接口 | 类型 | 说明 |
|---|---|---|
| `/edge/scenario_command` | `std_msgs/String` | 通用场景文本；JSON `{text, source, request_id}` 或纯文本 |
| `/edge/voice_command` | `std_msgs/String` | 兼容语音入口 |
| `/center/scenario_status` | `std_msgs/String` | 场景状态 JSON，1 Hz + 变化即发，TRANSIENT_LOCAL |
| `POST /api/command` | HTTP | 统一命令入口（文本/结构化命令） |
| `GET /api/scenario` | HTTP | 返回最近一帧场景状态 + `scenario_online` |

状态值按场景区分：

| 场景 | state |
|---|---|
| 找物 | `idle/searching/succeeded/failed/canceled` |
| 跟随 | `idle/searching/following/lost/failed/canceled` |
| 取物 | `idle/searching/at_object/picking/returning/placing/succeeded/failed/canceled` |

完整 JSON 字段、示例和配置片段见 §2.8；设置/取消/急停行为见 §2.6、§2.7。

---

## 8. 底盘协议与 STM32 固件

### 8.1 ASCII 协议

当前 `body_control` 固件使用 **ASCII 命令 + 行遥测**，Pi 经 UART 连接 STM32 USART3（115200 8N1）。

**接线：** Pi GPIO4 → STM32 PB11，Pi GPIO5 → STM32 PB10，**必须共地**。Pi 侧设备是 `/dev/ttyAMA1`（`dtoverlay=uart3`），不是 `/dev/ttyUSB0`。

| 方向 | 格式 | 说明 |
|---|---|---|
| Pi→STM32 | `1`..`9` / `A`..`C` / `D`..`J` | 方向/转向/变速/微调/测试/复位，`\n` 结束 |
| Pi→STM32 | 两位命令，如 `15` / `95` | 方向/转向 + PWM 档位 1~9 |
| STM32→Pi | `$B,<seq>,<uptime_ms>,<fl>,<fr>,<rl>,<rr>,<distance_mm>,<cliff_mask>` | 四轮 mm/s、总里程 mm、悬崖掩码，约 10Hz |

命令必须以 `\n` 或 `\r\n` 结尾，否则会一直留在接收缓冲里。

### 8.2 网页/摇杆映射与命令字

| 命令 | 网页/摇杆入口 | 含义 | 松开 | 模块 |
|---|---|---|---|---|
| `0` | `stop` / 松开方向 | 停 | — | MOTOR_DIRECT |
| `1`~`4` | `up` / `down` / `left` / `right` | 前/后/左/右 | `0` | MOTOR_DIRECT |
| `5`~`8` | 左摇杆斜向 | 四斜向 | `0` | MOTOR_DIRECT |
| `9` / `A` | `l1` / `r1` | 左/右原地转 | `0` | MOTOR_DIRECT |
| `B` / `C` | `l2` / `r2` | 左/右大转弯 | `0` | MOTOR_DIRECT |
| `D` | `start` | 测试序列 | 不发 | MOTOR_DIRECT |
| `E` / `F` | `triangle` / `cross` | 加速 / 减速 | 不发 | MOTOR_PWM |
| `G` / `H` | `square` / `circle` | 左/右微调 | `I` | MOTOR_PWM |
| `I` | 微调松开 | 直行（微调回正） | — | MOTOR_PWM |
| `J` | `select` | 复位（清队列、停电机） | 不发 | RESET |
| `K`~`P` | — | 音频（当前固件未启用） | — | AUDIO |

- 摇杆示例：`stick:left-analog:uple:5` → `"55"`（方向 5 + PWM 5 档）；
- 第二位可选 `0`~`9` 表示 PWM 档位，例如 `15` = 前进 5 档。

**Twist 量化**（`core/body_drive.py`）：

- 平移按方向分 8 个扇区（1/5/3/7/2/8/4/6），按速度大小取 1~9 档；
- 原地转向 `wz>0 → 9`，`wz<0 → A`；
- 同时有平移和转向：默认 `priority` 取归一化后更大的一项；`time_share` 按 `arc_period_sec` 交替（近似弧线，抖动更大）。

### 8.3 固件结构

**启动顺序**（`main.c` → `controller.c`）：

```text
clock_init / delay_init
init_protocols()       → LED(PC13) 初始化
init_modules()
  ├─ audio_receiver.init()       USART2（JQ6500，音频已停用）
  ├─ ps2_receiver.init()         USART3 115200 + RXNE 中断   ← Pi 链路
  ├─ motor_direct_executor.init()
  ├─ init_freertos()             命令队列 + 消费任务
  ├─ motor_pwm_executor.init()   TIM3 PWM
  ├─ encoder_sensor_init()       PA0~PA7 EXTI + 遥测任务
  └─ cliff_sensor_init()         PB3/PB4，关闭 JTAG 保留 SWD
LED = !LED
vTaskStartScheduler()
```

**任务/中断：**

| 名称 | 位置 | 优先级 | 作用 |
|---|---|---|---|
| `USART3_IRQHandler` | `ps2_receiver.c` | 3 | 收 Pi 命令，按 `\n` 分帧入队 |
| `CONSUMER_TASK` | `task_manager.c` | 2 | 出队并 `execute_command()` |
| `ENC_TLM` | `encoder_sensor.c` | 1 | 50ms 发 `$B` 遥测 |
| 悬崖任务 | `cliff_sensor.c` | — | 10ms 采样，触发即封运动 |

**LED 的含义：** `execute_command()` 第一行就是 `LED = !LED`（PC13）。

- 每成功出队一条命令，LED 翻转一次；
- 上电初始化后 LED 先亮再灭，之后只由命令驱动；
- **LED 不闪 = 命令没到 `execute_command()`**，问题在 USART3 接收/队列，不在电机；
- 网页“按一下”会发两条命令（按下 `1`、松开 `0`），LED 翻转两次；按住期间不再重发，所以不会连闪；
- 固件里留了三个可直接用 ST-Link watch 的计数器（`ps2_receiver.c`）：

| 变量 | 含义 |
|---|---|
| `g_ps2_rx_bytes` | 收到的字节数；不涨 = 接线/波特率/引脚复用问题 |
| `g_ps2_rx_frames` | 完整帧数；bytes 涨而它不涨 = 没收到换行 |
| `g_ps2_rx_last_byte` | 最后一个字节，正常应是 `0x0A`/`0x0D` 或命令字符 |

> 从浏览器到 LED 的分层排查步骤与最小验证命令见[部署与运维手册](DEPLOY.md)。

### 8.4 旧二进制协议（legacy）

`base_protocol.py` / `base_bridge_node.py` 保留 v1 二进制帧/CRC 实现，用于未来 STM32 固件升级；当前 ASCII 固件不支持，`base_transport` 默认 `edge_serial`，不要启用 `serial_binary`。

---

## 9. 配置系统

### 9.1 加载优先级

```text
ROS 参数 config_file  >  环境变量 EDGE_SERVER_CONFIG（兼容旧 CENTER_SERVER_CONFIG）
                      >  install/.../config/debug.yaml
```

所有节点共享 `edge_server:` 顶层命名空间；日志用 `rclpy`/stdlib logging，不依赖 loguru。

本机 deployment：

```text
/etc/systemd/system/edge_server.service
  Environment=EDGE_SERVER_CONFIG=/opt/edge_server/config/deploy.yaml
  ExecStart=bash -lc '... ros2 launch edge_server deploy.launch.py'
```

### 9.2 配置文件

| 文件/位置 | 用途 |
|---|---|
| `config/robot.yaml` | **唯一完整基线**；`edge_server.ros__parameters`（`/scan`、`/camera/color/image_raw`、`/camera/depth/image_raw`、Edge Web 80/8080）+ 顶层 `ekf_filter_node` / `slam_toolbox` / Nav2 各节点块 |
| `config/debug.yaml` | 桌面调试薄覆盖（`extends: robot.yaml`）；`/edge/*` 话题、`perception.enabled=false`、`base.enabled=false` |
| `config/sim.yaml` | 无硬件仿真薄覆盖（`extends: robot.yaml`）；PTY 底盘、仿真传感器；端口由 `sim.launch.py` env 设置 |
| `/opt/edge_server/config/deploy.yaml` | 本机运行配置，远程专用，**不随 rsync 更新**；`extends` 安装目录 `robot.yaml`，只写本机差异 |

| 配置项 | 本机值/说明 |
|---|---|
| 串口 | `base.port` / `base.baud` = `/dev/ttyAMA1` / `115200` |
| 手动控制重发 | `edge.motion.resend_manual` = `false`（按下只发一次；`true`=旧行为） |
| 手动/raw 刷新周期 | `edge.motion.keepalive_ms` = `200` |
| Web / MJPEG | `edge.web` = `0.0.0.0:80` / `8080` |
| 遥测状态文件 | `edge.state_file` = `/var/lib/edge_server/edge_params.json` |
| 健康网关 | `health.http` = `127.0.0.1:8090` |

改 `deploy.yaml` 后必须 `systemctl restart edge_server`；改仓库 `robot.yaml` 需重新同步并
`colcon build` 更新安装目录里的继承源后才会影响这台机器。

### 9.3 关键参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `vla_engine.inference_rate` | 10 | 推理频率 |
| `vla_engine.confidence_threshold` | 0.6 | 低置信度确认 |
| `vla_engine.backend` | auto | auto/remote/stub；Center 不可用时降级 |
| `vla_engine.remote.discovery_url` | http://127.0.0.1/api/center | Edge 注册表（实车 80；仿真 8081） |
| `vla_engine.remote.timeout_sec` / `max_rate_hz` | 1.5 / 5.0 | 远程推理超时与频率上限 |
| `vla_engine.remote.fallback_to_rules` | true | 失败是否回退规则桩 |
| `safety.obstacle_stop_distance` | 0.5/0.35 | 障碍急停距离 |
| `safety.data_timeout_sec` | 2.0 | 传感器超时 |
| `safety.battery_low_percent` | 15 | 低电量 |
| `localization.min_quality` | 0.35 | 定位健康门限 |
| `navigation.min_localization_quality` | 0.35 | 导航 goal 的定位门限 |
| `map_manager.frontier_min_size` | 5 | 前沿最小尺寸 |
| `navigation.backend` | auto | nav2/direct/auto |
| `navigation.stuck_timeout_sec` | 6.0 | 停滞判定 |
| `search.standoff_distance` | 0.6 | 目标前停距 |
| `search.confirm_hits` | 3 | 目标确认次数 |
| `velocity_mux.priorities` | safety>reverse>teleop>nav>vla | 仲裁 |
| `task_manager.execution_hold_sec` | 1.0 | VLA 成功保持窗口 |
| `scenario.status_rate_hz` / `tick_rate_hz` | 1.0 / 5.0 | 场景状态发布/决策 tick |
| `scenario.enabled` | find/follow/fetch | 场景白名单 |
| `scenario.follow.standoff_distance` | 1.2 | 跟随保持距离 |
| `scenario.follow.stop_distance` | 0.8 | 小于此距离不再前进 |
| `scenario.follow.lost_timeout_sec` | 3.0 | 跟丢判定 |
| `scenario.follow.max_duration_sec` | 1800 | 单次跟随上限 |
| `scenario.fetch.delivery_pose` | []（=home_pose） | 取物投放点 |
| `scenario.fetch.search_timeout_sec` | 120 | 取物搜索上限 |
| `skills.arm.pick/place.enabled` | false | 机械臂能力开关 |
| `health.publish_rate` | 1.0 | 健康话题/HTTP 快照频率 |
| `health.startup_grace_sec` | 5.0/8.0 | 启动宽限期（仿真/实车） |
| `health.min_rate_ratio` | 0.5 | 低于期望频率比例判 degraded |
| `health.strict_unknown` | false | 可选设备 unknown 是否降级整体 |
| `health.http.host/port` | 127.0.0.1/8090 | HTTP 网关绑定（Edge Server 同机代理） |
| `base.transport/port/baud` | edge_serial//dev/ttyUSB0/115200 | Pi 直连 STM32（实车覆盖为 ttyAMA1） |
| `edge.web.port/stream_port` | 80/8080 | Edge Web 与 MJPEG |
| `edge.motion.keepalive_ms` | 200 | 手动/raw 命令重发周期 |
| `edge.radar.enabled` | true | dashboard 雷达地图（`/map` + `/scan` + `/center/pose`） |
| `edge.radar.max_cells` | 240 | 地图降采样上限（宽/高） |
| `health.devices.<id>.required` | 按设备 | 缺失是否 error |

---

## 10. 异常处理与降级

### 10.1 运行期异常

| 异常 | 检测 | 处理 |
|---|---|---|
| 图像为空/损坏 | 预处理异常 | 停止推理，发布 error |
| 雷达缺失 | `data_ok=false` / scan 超时 | 停止输出/拒绝运动 |
| IMU 掉线/跳变 | `ImuMonitor` | 降低定位质量；不阻塞 AMCL |
| 外接磁力计受扰（可选） | 模长偏差 >35% | `mag_ok=false`，不参与校正 |
| 定位质量低 | `LocalizationStatus.quality` | 拒绝 map 系目标；导航回零 |
| 目标点被占 | 栅格/代价地图 | 吸附最近自由点或拒绝 |
| 导航停滞 | 进度监控 | 取消、失败、重新规划 |
| 目标丢失 | 跟踪超时 | 回探索，清空确认 |
| 前沿不可达 | 导航失败 | 黑名单，换点 |
| 急停 | 服务/障碍/电量/定位 | 零速度覆盖，任务取消 |
| 地图保存失败 | 服务/IO | 返回失败，保留内存地图 |
| 串口断开 | 读写异常 | 2s 重连，底盘看门狗回零 |
| 设备掉线 | 健康检查超时/无发布者 | `HealthStatus` 报 `error/degraded`，Edge Server 禁止派发新任务 |
| 设备无反馈 | 可选设备从未收到数据 | 报 `unknown`，不伪造 `ok`；`strict_unknown` 可升级为 degraded |
| 期望节点缺失 | ROS graph 发现 | 宽限期后整体 `error`，`ros.missing_nodes` 给出名单 |
| 健康 HTTP 端口占用 | bind 异常 | ROS 话题/服务继续，`http.bound=false`，不影响运动控制 |
| Center 不可用 | discovery/infer 超时/报错 | `auto` 回退规则桩；`remote`+`fallback_to_rules=false` 发 stop；恢复后自动重连 |

### 10.2 能力降级

| 情况 | 行为 |
|---|---|
| 没有地图 | `search_object.explore_if_not_found=true` → 自动开始建图/探索 |
| 没装 Nav2 | `navigation.backend=auto` → 内置直航 |
| 检测器未配置/模型缺失 | 搜索超时 → 播报“没有找到拖鞋”，网页显示 failed |
| 搜索 Action 未启动 | 2 s 等待后播报“寻找功能还没准备好”，不进入 searching |
| 场景 `required_skills` 缺失 | `ScenarioRuntime` 拒绝启动并播报缺少的能力，不进入场景 |
| 机械臂 `arm.pick/place` 缺失 | 取物场景找到目标后播报“机械臂还没接入”，state=failed，不伪造成功 |
| 跟随目标没有 map 系位置 | 视为未看到，超过 `lost_timeout` 进入 LOST 并重搜 |
| 跟随导航 Action 未启动/持续失败 | `nav.result` 失败 → 按 `retry_after` 重试；超时进入失败/重搜 |
| 场景节点未启动 | `GET /api/scenario` 返回 `scenario_online=false`，指令只入队不执行 |
| TTS/音箱不可用 | 仍发布状态；网页显示结果，日志记录失败 |
| 急停（任意场景） | 立即取消当前场景并播报该场景的 `emergency_speech`（找物为“已急停，停止寻找”） |
| 需要语音输入 | 手柄页文字框 + 手机键盘听写，或外部 ASR 把文本 POST 到 `/api/command` |
| 浏览器语音需要联网 | 可改用外部离线 ASR（Vosk/Whisper）发布 `/edge/voice_command`，场景层无需改动 |
| 找不到 label | 使用支持该 label 的检测器（YOLO 自定义模型/YOLO-World），并保持 `instruction.object_labels` 的 canonical label 与检测输出一致 |

---

## 11. 实时性、安全与性能

- **速度闭环在车上**：`velocity_mux` + `edge_server_node` + STM32 看门狗；远程 edge_server 断线时底盘自动回零。
- **急停优先级最高**：安全覆盖 > 反向 > 遥控 > 导航 > VLA。
- **超时**：每个速度源 0.5–0.6s 超时；STM32 自 0.5s 看门狗。
- **QoS**：状态用 TRANSIENT_LOCAL；传感器用 best effort；地图发布 TRANSIENT_LOCAL。
- **dashboard 底盘实时性**：STM32 20Hz 遥测经 `/api/body/stream`（SSE）直推浏览器；页面按帧刷新轮速/车速/里程，孪生图限 4Hz。SSE 不可用时自动降级为 250ms `/api/body` 轮询，再退化为 1s 安全轮询。
- **不要在 Wi-Fi 上跑底盘闭环**：Nav2 建议在 Pi/Orin 上运行，edge_server 远程只做高层任务。
- **硬件急停**：软件之外必须有常闭急停切断电机驱动。

| 指标 | 目标 |
|---|---|
| VLA 推理 | 5–20 Hz |
| 端到端控制延迟 | < 200 ms（车上闭环） |
| 激光 | ≥ 10 Hz，360° |
| IMU | 100 Hz |
| 编码器/里程计 | 30–50 Hz（当前 STM32 固件 20Hz） |
| dashboard 底盘遥测 | SSE 20Hz；断线回退 4Hz 轮询 |
| 场景 tick / 状态 | 5 Hz / 1 Hz（变化即发） |
| 建图 | 室内 30 m²，5–10 分钟 |
| 导航到点 | 1–5 m，误差 < 0.2 m |
| 目标检测 | 5–10 Hz（颜色/YOLO-lite） |
| 目标搜索 | 30–300 s（场景相关） |
| 急停响应 | < 100 ms（软件）/ 硬件更快 |
| 健康快照 | 1 Hz；HTTP 响应 < 10 ms（本地） |
| 设备故障发现 | ≤ timeout_sec（典型 0.5–3 s） |

---

## 12. 启动顺序（摘要）

实车按“电源 → 传感器 → Edge Server → 定位/建图 → 导航 → 健康检查”顺序启动，完整命令与验证见[部署与运维手册](DEPLOY.md)。

| 顺序 | 启动项 | 确认 |
|---|---|---|
| 1 | 上电，确认 12V/5V/6V、共地、急停释放 | 电压正常，急停未按下 |
| 2 | 激光驱动（`lidar_node` 或厂商 launch） | `/scan` 10Hz |
| 3 | Astra 深度相机 | `/camera/color/image_raw`、`/camera/depth/image_raw` |
| 4 | `robot.launch.py`（含 `edge_server_node`） | `http://<pi-ip>/`、8080 有图、`/odom`、`/base/status` |
| 5 | EKF | `odom→base_link` |
| 6 | 建图（`slam.launch.py` + `execute_mission` map） | `/map`、`/center/frontiers`、保存成功 |
| 7 | 定位/导航（`nav2.launch.py` + AMCL） | `/center/pose`、`/center/navigate_to` |
| 8 | 导航/搜索 Action | 结果成功，误差 < 0.2 m |
| 8b | `scenario_node`（`desktop.launch.py` 默认启动） | `/center/scenario_status`、`GET /api/scenario` 的 `scenario_online=true` |
| 9 | 健康检查 | `/ros/health`、`/ros/readyz` |

> `deploy.launch.py`（systemd 默认）只启动网页 + 健康检查，
> 不含 `scenario_node` 及其依赖的搜索/导航/感知节点；场景功能需要完整栈
> （`robot.launch.py` / `desktop.launch.py`）。

仿真/桌面：

```bash
ros2 launch edge_server desktop.launch.py
python3 tests/fake_edge_publisher.py
python3 tests/end_to_end_check.py       # 7/7
```

SLAM/导航/搜索联调：

```bash
ros2 launch edge_server desktop.launch.py \
  config_file:=<repo>/software/edge_server/tests/config_test.yaml \
  start_perception:=false start_localization:=false
python3 tests/fake_slam_robot.py
python3 tests/slam_nav_check.py          # 6/6
```

> 注意：`fake_slam_robot` 自己发布 `/center/localization_status`，因此联调时关闭 `localization_node`，避免两个源覆盖质量值。

---

## 13. 测试策略与结果

### 13.1 单元测试

> WSL/容器/沙箱中若 DDS 发现不稳定，测试和节点都加：
> `ROS_DOMAIN_ID=77 ROS_LOCALHOST_ONLY=1 FASTDDS_BUILTIN_TRANSPORTS=UDPv4`。

```bash
cd software/edge_server
PYTHONPATH=.:$PYTHONPATH python3 -m pytest tests -q
# 215 passed
```

健康检查专项：

```bash
PYTHONPATH=.:$PYTHONPATH python3 -m pytest \
  tests/test_health_monitor.py tests/test_health_http.py -q
# 29 passed
```

覆盖：

- 状态机、安全校验、动作规划、预处理、VLA、反向操作（v1）；
- 指令解析、栅格/前沿/存图、相机/激光定位、跟踪、搜索协调器、导航校验/直航、IMU 监控/航向、速度仲裁、麦轮里程计、串口协议 CRC/分帧、ICM-45686 驱动（v2）；
- 远程 VLA 地址发现/握手、请求构造、`auto` 回退、`remote` 失败停车、degraded 窗口（v3）；
- 语音场景解析/状态机/播报、`/api/command` 请求体、音箱/麦克风/电源监控、雷达解析、底盘映射（v3）；
- v4 场景框架：能力目录、意图路由、运行时抢占/急停/缺能力、跟随重规划/跟丢/代际过滤、取物降级/完整流程、`/api/scenario`（v4）；
- 仿真：body 协议/运动学/遥测、2D 世界射线/遮挡、sim.yaml 继承（v4）；
- 设备健康状态机、启动宽限期、频率/超时/非法数据、节点缺失、急停、设备过滤、HTTP 存活/就绪/鉴权/单设备/metrics 开关（healthcheck）。

### 13.2 VLA/安全端到端

```bash
python3 tests/end_to_end_check.py
# RESULT: 7/7 passed
```

覆盖：前进、左转、低置信度、手动模式、急停、障碍物、反向回退。

### 13.3 SLAM/导航/搜索联调

```bash
python3 tests/slam_nav_check.py
# RESULT: 6/6 passed
```

覆盖：

1. `NavigateTo` 到点；
2. `Explore` 覆盖率；
3. `SearchObject` 找到 cup；
4. `MapControl` 保存/加载；
5. `ExecuteTask "找杯子"` 自动转长任务；
6. `ExecuteMission map` 建图+保存。

`fake_slam_robot.py` 模拟地图、激光、位姿、定位状态和目标检测，不依赖真实硬件。

### 13.4 语音找东西联调（v3 基线）

> v4 重构未改动该脚本；找物链路在 v4 下的端到端覆盖见 §13.5。

```bash
python3 tests/voice_scenario_check.py
# RESULT: 3/3 passed
```

覆盖：

1. 语音“找杯子” → `SearchObject` → `/body/say` “找到杯子了”；
2. 语音“别找了” → 取消 Action → `/body/say` “好的，停止寻找”；
3. `/center/scenario_status` 的 `searching/succeeded/canceled` 状态链。

前置：`fake_slam_robot.py` + `desktop.launch.py`（见 §12）。`tests/test_voice_scenario.py` 另有 9 项纯逻辑单测，覆盖解析、状态机、播报文案；`/api/command` 的 raw/form/JSON 请求体在 `test_command_web.py` 覆盖。

### 13.5 场景链路无硬件检查

```bash
python3 tests/scenario_chain_check.py
# RESULT: 8/8 passed
```

覆盖：

1. 找物：文本 → `search.object` → “找到拖鞋了”；
2. 跟随：`search.object(person)` → map 系目标观测 → `navigate_to`；
3. 急停：跟随中急停 → 取消 + “已急停，停止跟随”；
4. 取物降级：机械臂未接入 → “找到了，但机械臂还没接入”；
5. mission 转交：无 `task_manager` 时提示离线。

脚本自带假 `SearchObject` / `NavigateTo` Action server 与假传感器发布器，
不需要真车/相机/雷达/Nav2；不要与完整栈同时运行（节点名/话题冲突）。

---

## 14. 当前限制与后续工作

### 14.1 当前限制

1. **VLA 依赖 Center Server**：仓库不带权重；`backend: auto` 由 Center 提供真实 SmolVLA，离线自动回退规则桩；`remote` + `fallback_to_rules: false` 时失败发 stop（需人工确认）。
2. **STM32 固件未升级**：主机侧二进制协议已实现，固件仍 ASCII；需按 §8 实现编码器/IMU 回传。
3. **Nav2 参数是起步值**：`robot_radius`、速度、膨胀半径、DWB critics 需实车调参。
4. **深度相机可选**：接入 Astra Pro 后优先深度测距，未接入/深度无效时回退激光/bbox 高度。
5. **ICM-45686 为 6 轴无磁力计**：航向靠陀螺 + EKF/AMCL；外接磁力计时再校准硬铁/软铁。
6. **单地图/单楼层**：未实现多地图切换/电梯/多层。
7. **动态目标**：搜索假设目标基本静止；移动目标跟踪需扩展预测/重规划。
8. **目标检测模型**：颜色检测只适合演示；YOLO 需模型/算力；可接 Orin Nano。
9. **地图保存回退**：slam_toolbox 不可用时 PGM/YAML 精度取决于当前 `/map`。
10. **未做硬件在环**：`fake_slam_robot` 验证了软件链路，真实串口/IMU/激光需实车联调。
11. **健康反馈缺口**：机械臂 `/arm/joint_states` 尚未发布，健康接口报 `unknown`；音箱已发布 `/body/audio_status`，接入新设备仍无需改 `health_monitor_node`。
12. **健康 HTTP 无 TLS/限流**：默认仅回环；跨机需 `api_key` + 防火墙/反向代理。
13. **跟随依赖人员检测与 map 投影**：需要 YOLO/YOLO-World 稳定输出 `person`，且定位/相机能给出 map 系位置；否则会频繁 LOST。
14. **跟随控制暂在 L3**：参数（standoff、lost_timeout、重规划距离）需实车调；策略稳定后应下沉为 L2b `follow_target` Action。
15. **机械臂未接入**：`arm.pick/place` 只有契约和降级路径，真实抓取/递物未验证。
16. **场景单活动/无队列**：同一时刻只执行一个场景；并行/排队/多机器人隔离未实现。
17. **VLA 尚未路由到场景**：当前 VLA 主要输出单步动作；把高层意图交给 `IntentRouter` 仍属 Phase 3。

### 14.2 后续优先级

1. 实车验证找物 + 建图闭环，确认 `search.object` 的探索/接近参数；
2. 跟随实车调参：人员检测、standoff/lost_timeout/replan，记录跟丢恢复率；
3. 机械臂：`arm_node` + `/arm/joint_states` + `arm.pick/place` Action，打开 `skills.arm.*`；
4. VLA 高层意图接入 `IntentRouter`（find/follow/fetch/navigate），不直接写 `/cmd_vel`；
5. STM32 固件（4 路编码器/PWM/PID/二进制协议）、实车 TF/标定、Nav2 调参；
6. 多地图/动态目标/远程 HMI；场景调度器（优先级/队列）。

### 14.3 设计决策记录（ADR）

| 决策 | 理由 | 代价 |
|---|---|---|
| 用 `ScenarioEffect` 而不是场景直接调 ROS | 纯逻辑可测、可组合、可替换传输 | 多一层执行器 |
| 保留 `start_search/cancel_search` 旧效果名 | 找物场景/测试/状态兼容 | 执行器多两个分支 |
| 跟随控制暂时放 L3 | 先验证策略与参数，避免过早固化 L2 接口 | L3 逻辑偏重，后续需下沉 |
| 不新增自定义消息 | 降低构建/部署风险，现有 Action 足够 | 状态仍用 JSON，强类型化留待后续 |
| 不重写 `task_manager_node` | 长任务逻辑已验证，重写风险高 | 双编排中心仍在，边界靠“场景转交 mission”约束 |
| 机械臂缺失时取物失败而非跳过 | 不伪造能力，用户知道真实原因 | 演示时“拿不到”，但可解释 |
| `scenario_node` 改名 + `voice_scenario_node` 别名 | 名称反映通用职责，同时不破坏部署 | health expected_nodes 需同步 |

---

## 15. v4 重构落地、兼容与迁移

### 15.1 新增文件

| 文件 | 作用 |
|---|---|
| `edge_server/core/skills.py` | 能力描述符/目录/可用性 |
| `edge_server/core/scenarios/framework.py` | Intent/Event/Effect/Router/Runtime |
| `edge_server/core/scenarios/follow_person.py` | 跟随纯状态机 |
| `edge_server/core/scenarios/fetch_object.py` | 取物纯状态机 |
| `ros_nodes/scenario_node.py` | 通用 L3 ROS 适配节点 |
| `ros_nodes/skill_executor.py` | 效果 → ROS Action/Service/Topic |
| `tests/test_scenario_framework.py` | 目录/路由/运行时测试 |
| `tests/test_follow_scenario.py` | 跟随/重规划/跟丢/代际测试 |
| `tests/test_fetch_scenario.py` | 取物/降级/失败测试 |
| `tests/scenario_chain_check.py` | 无硬件端到端检查（假 Action server） |

### 15.2 修改文件

| 文件 | 变化 |
|---|---|
| `core/scenarios/find_object.py` | 改用 `framework.ScenarioEffect`，增加 `start/handle_event/tick` 协议适配；行为不变 |
| `core/scenarios/__init__.py` | 导出框架与三类场景 |
| `core/scenarios/voice_intent.py` | 增加“别跟了/停止跟随/别拿了”等取消短语 |
| `core/instruction_parser.py` | `bottle` 增加“矿泉水”等别名，服务取物场景 |
| `ros_nodes/voice_scenario_node.py` | 561 行 → 18 行兼容壳 |
| `setup.py` | 新增 `scenario_node`，`voice_scenario_node` 指向同一 main |
| `launch/desktop.launch.py` | executable 改 `scenario_node`，参数名不变 |
| `config/robot.yaml` / `config/debug.yaml` | 增加 scenario.follow/fetch/skills，更新 expected_nodes |
| `web/dashboard.js` / `web/command.js` | 识别 following/lost/picking/returning 等新状态；只改显示，不改接口 |

### 15.3 兼容性

| 旧入口 | 现在 |
|---|---|
| `POST /api/voice` | ❌ 已删除，改用 `POST /api/command` |
| `POST /api/scenario/execute` | ❌ 已删除，改用 `POST /api/command` |
| `/edge/voice_command` | ✅ 仍然订阅 |
| `/edge/scenario_command` | ✅ 仍然订阅 |
| `/center/scenario_status` | ✅ 字段兼容，新增字段只增不改 |
| `voice_scenario_node` executable | ✅ 别名到 `scenario_node` |
| `start_voice_scenario` launch 参数 | ✅ 保留 |
| 找物播报文案/状态值 | ✅ 不变 |
| `custom_msgs` | ✅ 无变化，不需要重建 |

### 15.4 部署

```bash
# 只改了 Python，不需要重建 custom_msgs
cd <ros2_ws>
colcon build --packages-select edge_server
source install/setup.bash
ros2 launch edge_server robot.launch.py
```

> `deploy.launch.py`（systemd 默认）只启动网页 + 健康检查，
> 不含 `scenario_node` 及其依赖的搜索/导航/感知节点。场景功能需要完整栈
> （`robot.launch.py` 或 `desktop.launch.py`）；否则
> `GET /api/scenario` 会显示 `scenario_online=false`。

验证：

```bash
# 找拖鞋
curl -X POST -H 'Content-Type: text/plain' -d '帮我找一下拖鞋' http://${EDGE_SERVER_IP}/api/command

# 跟随
curl -X POST -H 'Content-Type: application/json' \
  -d '{"text":"跟着我","source":"text"}' \
  http://${EDGE_SERVER_IP}/api/command

# 看场景状态
curl http://${EDGE_SERVER_IP}/api/scenario

# 停止跟随
curl -X POST -H 'Content-Type: text/plain' -d '别跟了' http://${EDGE_SERVER_IP}/api/command
```

无硬件联调（假 Action server，覆盖找物/跟随/急停/取物降级/mission）：

```bash
cd software/edge_server
PYTHONPATH=.:$PYTHONPATH python3 tests/scenario_chain_check.py
# RESULT: 8/8 passed
```

---

## 16. 仿真与无硬件调试

真车不在身边时，用**协议级 SIL（software-in-the-loop）**替代 STM32 和传感器：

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

### 16.1 三个仿真层级

| 层级 | 做法 | 能验证什么 | 当前状态 |
|---|---|---|---|
| **Tier 0 协议级 SIL** | `edge_server.sim.body_sim` 用 PTY 模拟 STM32；`sim_sensors_node` 用 2D 世界生成传感器 | 网页/API、串口协议、odom、SLAM、导航、找物/跟随/取物、安全降级 | ✅ 已实现 |
| **Tier 1 固件逻辑** | 将 `command.c`/`motor_direct_executor.c` 的纯映射抽到 host 测试，或 Renode 跑 STM32F103 ELF | 固件内部命令表、队列、PWM/编码器逻辑 | 📋 规划（Tier 0 已覆盖对外协议） |
| **Tier 2 物理仿真** | Gazebo + `ros2_control`/差速插件、真实相机/激光插件 | 动力学、碰撞、真实传感器噪声 | 📋 可选；本机未安装 Gazebo |

> Tier 0 是“把 STM32 当成一个会回遥测的黑盒”，**不编译固件 C 代码**；
> 因此它验证的是主机侧协议/应用链路。固件改命令表时，需要同步更新
> `edge_server/sim/body.py`（或后续补 Tier 1 的 host 测试）。

### 16.2 body_sim（STM32 协议替身）

- 创建 PTY，软链接 `/tmp/rush-mog-body`；`edge_server_node` 用普通 pyserial 打开；
- 解析 `0`/`1…9`/`A`/`B`/`C`/`E`/`F`/`G`/`H`/`I`/`J`，支持两位方向+PWM；
- 麦克纳姆轮运动学 + 一阶惯性；生成四轮原始编码器速度（左轮镜号为负）；
- 20 Hz 输出 `$B,<seq>,<uptime_ms>,<fl>,<fr>,<rl>,<rr>,<distance_mm>,<cliff_mask>`；
- `--cliff-x` 可模拟越过某位置触发悬崖，用于验证 `safety_manager`/`cliff_status`。

```bash
ros2 run edge_server body_sim --link /tmp/rush-mog-body --verbose
```

### 16.3 sim_sensors（传感器替身）

- `/scan`：8m×6m 房间 + 隔断/家具的 360° 射线投射，10 Hz；
- `/camera/color/image_raw` + `camera_info`：目标色块，供 MJPEG/dashboard；
- `/imu/data`：由位姿 yaw 生成，100 Hz；
- `/center/target_detections`：map 系目标真值，带 80° FOV 与遮挡判断，5 Hz；
- 静态 TF：`base_link→laser_link/camera_link/imu_link`；
- 位姿优先 `/center/pose`，超时回退 `/odom`。

世界与目标在 `edge_server/sim/world.py`：`cup`、`bottle`、`slipper`（藏在矮墙后）、
`person`（绕圈移动）；`sim.person_omni=true` 时人目标 360° 可见，便于调跟随。
改目标位置/新增 label 只改这个文件。

### 16.4 一键启动与端口

```bash
# 在已 colcon build 的工作区
source /opt/ros/humble/setup.bash
source install/setup.bash
ros2 launch edge_server sim.launch.py
```

| 服务 | 默认端口 | 说明 |
|---|---|---|
| PS2 手柄 | 8081 | `http://localhost:8081/` |
| dashboard | 8081 | `http://localhost:8081/dashboard.html` |
| MJPEG | 8082 | `http://localhost:8082/stream` |
| 健康检查 | 8091 | `http://127.0.0.1:8091/ros/health` |
| 场景状态 | 8081 | `GET /api/scenario` |

不建图：`start_slam:=false`；无传感器：`start_sensors:=false`。
仿真端口与 systemd 真车的 80/8080/8090 分离，**不要同时启动真车实例**。

### 16.5 配置继承

`config/sim.yaml` 通过 `extends: robot.yaml` 只覆盖仿真项（PTY、端口、SLAM、
健康 expected_nodes、speaker/power 关闭等），不需要复制整份 600 行配置。
加载规则见 `edge_server/utils/config.py`：字典深合并，列表整体覆盖。

### 16.6 已知边界

- `sim_sensors` 的目标是**真值**，用于场景/导航联调，不验证 YOLO/颜色检测；
  要验证检测器，把 `sim.publish_targets: false` 并启动 `target_detector_node`；
- 没有轮胎打滑/碰撞/坡度；只适合应用逻辑，不适合动力学参数辨识；
- 固件 C 代码本身未被仿真（见 Tier 1）；
- Gazebo 未安装；若需要真实物理，按 Tier 2 另建 Gazebo 世界；
- 仿真使用 wall clock，不发布 `/clock`，`use_sim_time=false`。

详细操作、故障排查和检查脚本见[仿真与无硬件调试](SIMULATION.md)。

---

## 附录 A：代码地图（v4）

```text
L4 接入
  web/dashboard.html / web/command.js
  edge_server/edge_web.py（HTTP 路由）
  ros_nodes/edge_server_node.py（/api/command、/api/scenario）
        │ /edge/scenario_command
L3 场景
  ros_nodes/scenario_node.py
  ros_nodes/skill_executor.py
  edge_server/core/scenarios/
    framework.py        IntentRouter / ScenarioRuntime / Effect / Event
    find_object.py      FindObjectScenario
    follow_person.py    FollowPersonScenario
    fetch_object.py     FetchObjectScenario
    voice_intent.py     文本 -> find/cancel
        │ skill calls
仿真（无硬件）
  edge_server/sim/
    body.py             STM32 协议/运动学/遥测模型
    body_sim.py         PTY 入口
    world.py            2D 世界/射线/目标可见性
  ros_nodes/sim_sensors_node.py
        │ 替换真实串口/传感器
L2 能力
  L2b 组合能力
    ros_nodes/object_search_node.py  + core/object_search.py
    ros_nodes/navigation_node.py     + core/nav_supervisor.py
  L2a 原子能力
    ros_nodes/map_manager_node.py    + core/occupancy_map.py
    ros_nodes/target_detector_node.py + core/object_detector.py / target_localizer.py
    ros_nodes/{velocity_mux,safety_manager,localization,imu,lidar,edge_server}_node.py
    core/{velocity_mux,safety_checker,imu_monitor,odometry,body_drive,...}.py
        │
L1 平台与驱动
  launch/*.launch.py、slam_toolbox、Nav2、EKF、STM32 固件、systemd
```

## 附录 B：新增测试覆盖点

| 测试 | 覆盖 |
|---|---|
| `test_skill_catalog_defaults_and_overrides` | 默认能力/配置覆盖/缺失检测 |
| `test_intent_router_find_follow_fetch_cancel_mission` | 找物/跟随/取物/取消/建图/导航/忽略 |
| `test_runtime_find_flow_and_status` | 找物状态链、播报、终态 |
| `test_runtime_cancel_supersede_and_emergency` | 场景抢占、急停、急停中拒绝 |
| `test_runtime_cancel_without_active_and_mission` | 空取消、mission 转交 |
| `test_runtime_ignore_hint_and_disabled_scenario` | 文本提示、场景白名单 |
| `test_runtime_missing_required_skill` | 缺能力拒绝启动 |
| `test_runtime_empty_enabled_list_disables_all` | 空 enabled 列表语义 |
| `test_follow_start_search_and_confirm_target` | 搜索→锁定、base_link 观测过滤 |
| `test_follow_nav_goal_hold_and_replan` | 到点保持、移动重规划 |
| `test_follow_lost_reacquire_and_cancel` | 跟丢→重搜→恢复→取消 |
| `test_follow_close_distance_and_timeout` | 停止距离、总超时 |
| `test_follow_ignores_stale_search_and_nav_results` | task_id/goal_id 代际 |
| `test_fetch_without_arm_degrades_honestly` | 机械臂缺失降级 |
| `test_fetch_full_flow_with_arm` | 抓取→返航→放置 |
| `test_fetch_missing_target_and_no_delivery_pose` | 缺目标、缺投放点 |
| `test_fetch_missing_target_does_not_drop_active_task` | 缺目标不丢当前任务 |
| `test_fetch_cancel_and_failure` | 取消、搜索失败 |
| `scenario_chain_check.py` | 找物/跟随/急停/取物降级/mission 端到端（假 Action server） |
| `sim_http_check.py` | 对运行中的 sim.launch.py 做 HTTP 冒烟（8 项） |
| `test_sim_body.py` | body 协议/运动学/PWM/遥测/悬崖 |
| `test_sim_world.py` | 世界射线/遮挡/目标可见性/人员运动 |
| `test_config_extends.py` | sim.yaml 深合并/列表覆盖/循环检测 |
| `sim_http_check.py` | 对运行中的 sim.launch.py 做 HTTP 冒烟 |

## 附录 C：常用命令

```bash
# 纯逻辑测试
cd software/edge_server && python3 -m pytest tests -q

# 只跑场景层
python3 -m pytest tests/test_scenario_framework.py \
  tests/test_follow_scenario.py tests/test_fetch_scenario.py -q

# 无硬件端到端（需要先 source 已构建的 custom_msgs）
PYTHONPATH=.:$PYTHONPATH python3 tests/scenario_chain_check.py

# 查看当前可用能力（节点运行后）
ros2 topic echo /center/scenario_status --once | grep available_skills

# 手动发场景指令
ros2 topic pub --once /edge/scenario_command std_msgs/msg/String \
  "{data: '{\"text\":\"跟着我\",\"source\":\"text\"}'}"
```
