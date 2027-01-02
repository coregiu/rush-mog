<p align="center">
  <img src="images/rush-mog.png" alt="RUSH-MOG 智能万向轮小车" width="760">
</p>

<h1 align="center">RUSH-MOG</h1>

<p align="center"><strong>一台听得懂、看得见、会找目标、能干活的 VLA 万向轮小车</strong></p>
<p align="center">Raspberry Pi 4B · ROS 2 Humble · SmolVLA · 4WD Mecanum · Digital Twin</p>

<p align="center">
  <img alt="ROS 2 Humble" src="https://img.shields.io/badge/ROS%202-Humble-22314E">
  <img alt="Python 3.10+" src="https://img.shields.io/badge/Python-3.10%2B-3776AB">
  <img alt="SmolVLA" src="https://img.shields.io/badge/VLA-SmolVLA-7C3AED">
  <img alt="License Apache-2.0" src="https://img.shields.io/badge/License-Apache%202.0-blue">
</p>

<p align="center">中文 | <a href="README.md">English</a></p>

RUSH-MOG 是一台致敬 Unimog 的开源智能万向轮小车。它不是“遥控车加一块屏幕”，而是把
**车端 Edge、ROS 2 自主导航、SmolVLA 推理中心、数字孪生控制台** 串成一条完整链路：
手机可以开，语音可以找，地图可以建，状态可以看，策略可以换；
再下一步，它还要用机械臂把找到的东西拿给你。

无论你是想做一台能听指令的移动机器人，还是研究 VLA / 具身智能的工程平台，
RUSH-MOG 都提供了一套可拆、可换、可扩展的参考实现：4WD 麦克纳姆轮底盘、
STM32 实时控制、树莓派 Edge Server、ROS 2 SLAM/导航、远程 VLA 推理，以及一块
能把整车状态实时摊开的 dashboard。

> **VLA-ready，而不是“假装会开车”**：推理中心、HTTP 契约、动作映射和降级链路都已打通；
> 要让它真正理解本车，请用本车演示数据微调 SmolVLA，并把动作空间对齐到 `[vx, vy, wz]`。

---

## 为什么是 RUSH-MOG

- **三种控制，一台车**：手机 PS2 手柄、语音/文本指令、VLA 自主策略。手动模式不依赖
  Center，也不依赖 ROS 节点，网页打开就能开。
- **从找到到拿到**：目标搜索 + 导航 + 深度测距 + 机械臂抓取/递物，正在把
  “把桌上的水拿给我”变成一条完整任务链。
- **Edge 原生**：网页、MJPEG 图传、底盘串口、ROS 2 节点、健康监控都跑在树莓派上；
  没有云端也能完成建图、导航和状态监控。
- **Center / Edge 解耦**：SmolVLA 推理可以跑在局域网 GPU 主机或 Docker 里；Center
  启动后自动握手，机载 `vla_inference_node` 自动发现，失败自动回退规则桩。
- **数字孪生不是装饰**：20Hz 底盘遥测、轮速/车速/里程、模块健康、参数在线修改，
  都在 `dashboard.html` 里实时呈现。
- **全栈开源**：硬件 BOM/装配、STM32 固件、ROS 2 包、Center 推理服务、
  Windows / Linux Docker 部署文档，全部在仓库里。
- **安全边界清晰**：VLA 只输出高层动作，必须经过 `velocity_mux`、`safety_manager`、
  速度看门狗；急停和底盘闭环始终留在车上。

---

## 一眼看懂

| 你想要 | RUSH-MOG 怎么给 |
|---|---|
| **立刻上手** | 手机连上 Wi-Fi，浏览器打开就是 PS2 手柄；八方向、旋转、实时图传 |
| **看见世界** | Astra Pro 深度相机 + MJPEG 图传 + 颜色/YOLO 目标检测 + 激光测距 |
| **自己走** | 2D 激光 + 轮式编码器 + ICM-45686 → SLAM / AMCL / EKF / Nav2 |
| **找东西，也干活** | 语音/文本 → 探索/确认/接近 → 机械臂抓取/递送 → TTS 播报（机械臂场景完善中） |
| **看懂整车** | 数字孪生 dashboard：底盘、传感器、模块、健康、参数一屏掌握 |
| **换大脑** | SmolVLA HTTP 推理中心，机载自动发现；CPU/stub 可先联调，GPU 再上真实模型 |

---

## 核心能力

### 🕹️ 手机就是手柄

打开 Edge Server 的网页，手机立刻变成一台 PS2 手柄：前进、后退、左转、右转、
左右横移、斜向移动，全部通过网页操作；相机画面实时显示在手柄页上。

<p align="center">
  <img src="software/edge_server/ps2.png" alt="手机 PS2 手柄页面" width="620">
</p>

- 无需安装 App，浏览器即用；
- 网页/摇杆/ROS `/cmd_vel` 共用同一个 STM32 串口出口；
- ROS 未启动时，手动驾驶依然可用。

### 🗺️ 建图、定位、自主导航

RUSH-MOG 用 **2D 激光雷达 + 轮式编码器 + ICM-45686 六轴 IMU** 建立占据栅格地图，
用 AMCL/EKF 做定位，用 Nav2 或内置直航控制器到达目标点。

- 支持建图任务、地图保存/加载、探索任务；
- 支持目标点导航、定位健康度门控、停滞检测和超时保护；
- 所有速度源统一经过 `velocity_mux` 仲裁，安全层永远有最终否决权。

### 🎯 说一句“找拖鞋”

语音不是噱头，而是一条完整的场景链路：

```text
手机语音 / HTTP 文本
  → 场景编排层（找什么、去哪找、找不到怎么办）
  → 前沿探索 + 目标检测 + 激光测距
  → 确认目标、接近到设定距离
  → TTS 播报“找到拖鞋了”
```

输入“别找了”可以取消；找不到会继续探索或安全退出。指令在手柄页的文字输入框里
输入（也可以由外部 ASR 调用 `/api/command`），树莓派只接收文本，电机噪声不影响识别。

### 🧠 VLA 推理中心

Center Server 是一个独立的 SmolVLA HTTP 推理服务：

- 输入语言指令 + 多路图像 + 本体状态；
- 输出动作块、第一步 `base_cmd` / `arm_cmd` 和动作映射结果；
- Center 启动后自动向 Edge 握手，机载节点通过 `/api/center` 自动发现；
- 推理失败/超时，机载自动回退规则桩或停车，不会“拿着旧动作继续跑”。

> 默认的 `lerobot/smolvla_base` 是通用 checkpoint，适合验证推理链路和接口；
> 真正控制本车需要在本车数据上微调，并把动作空间与 `action.mode` 对齐。
> 详见 [Center Server 设计与 API](software/center_server/README.md)。

### 📊 数字孪生监控

`/dashboard.html` 不是静态仪表盘，而是一块整车级控制台：

- 以车辆数字孪生为中心的 EDGE / ROS / CENTER 模块状态；
- 摄像头、雷达、IMU、麦克风、音箱、机械臂、底盘、电池健康；
- 20Hz 底盘遥测：轮速、车速、里程、电机转向；
- 雷达地图、MJPEG 视频、运行事件、场景指令；
- 模块参数在线修改，部分参数即时生效。

<p align="center">
  <img src="software/edge_server/twin.png" alt="数据孪生页面" width="860">
</p>

### 🦾 场景：把桌上的水拿给主人

想象一下：你坐在沙发上说一句“把桌上的水拿给我”。小车自己出发，绕开茶几，
在桌边找到那瓶水，伸出机械臂抓住，再回到你面前递上来——
不是只会说“找到了”，而是把东西送到你手边。

```text
“把桌上的矿泉水拿给我”
  → 听懂目标：矿泉水 / 桌子
  → 自主导航到桌边
  → 深度相机 + 激光定位瓶子
  → 机械臂 IK、抓取、夹稳
  → 返回主人身边，递出 / 放下
  → TTS：“水拿来了。”
```

目前语音、场景编排、SLAM/导航、视觉检测、深度测距和 TTS 已经打通；
机械臂 IK、抓取/递物轨迹，以及“回到主人身边”的返航/人跟随策略仍在完善——
这是 RUSH-MOG 下一阶段最值得期待的部分。

---

## 系统架构

<p align="center">
  <img src="images/system-arch.png" alt="RUSH-MOG 系统架构" width="860">
</p>

```text
手机 / PC 浏览器
      │ HTTP
      ▼
┌───────────────────────┐        HTTP/JSON        ┌───────────────────────┐
│ Edge Server（树莓派）  │ ◄─────────────────────► │ Center Server（GPU）   │
│ 网页 / MJPEG / 串口    │   /v1/infer · 握手      │ SmolVLA + 动作映射     │
│ ROS 2 / SLAM / Nav2   │                         │ /v1/health · /v1/model │
└──────────┬────────────┘                         └───────────────────────┘
           │ UART                         HTTP 长连接（命令流/遥测）
           ▼                              ▼
┌───────────────────────┐      ┌───────────────────────────┐
│ STM32 + L298N + 底盘   │      │ 独立 ESP32 + PCA9685 机械臂 │
│ 电机 / 编码器 / 悬崖    │      │ 众灵科技 3D 打印 6 自由度   │
└───────────────────────┘      └───────────────────────────┘
```

- **终端**只访问 Edge Server，不直接连 Center；
- **Edge** 负责实时控制、感知、导航和网页；
- **Center** 负责重推理，可独立部署、独立升级；
- 两侧通过 HTTP 解耦，Center 掉线不影响手动驾驶和底盘安全。

---

## 硬件栈

| 模块 | 选型 | 作用 |
|---|---|---|
| 机载计算 | Raspberry Pi 4B / Pi 5 / Jetson Orin Nano | Edge Server、ROS 2、SLAM/导航 |
| 实时控制 | STM32F103C8T6 | 电机 PWM、编码器、悬崖传感器、串口协议 |
| 底盘 | 4× JGB37-520 + 125mm 麦克纳姆轮 + L298N | 四驱全向运动 |
| 感知 | Astra Pro RGB-D、D6/LD19 2D 激光、ICM-45686 | 图像、深度、扫描、姿态 |
| 交互 | 手机浏览器、NewMine / HONOR AM510 蓝牙音箱/麦克风 | 手柄、图传、语音播报与录音 |
| 机械臂 | 众灵科技 3D 打印 6 自由度机械臂 + 独立 ESP32 控制器 + PCA9685（6 路 PWM 舵机） | 手动关节/夹爪控制、HTTP 长连接、VLA 轨迹桥接、与底盘双向互锁 |
| 电源 | 12V / 5V / 3.3V 电源及转换板 | 整车供电 |

<p align="center">
  <img src="hardware/integrate_archetecture.png" alt="RUSH-MOG 硬件集成" width="860">
</p>

目标架构、BOM、PCB、装配、电源/安全、接线和标定建议见
[硬件架构与 SLAM/导航方案](hardware/README.md)。

---

## 软件栈

| 层 | 技术 / 模块 | 说明 |
|---|---|---|
| 车端 Edge | Python 标准库 HTTP、MJPEG、SSE、STM32 串口桥 | 网页/API、图传、底盘遥测、健康代理 |
| ROS 2 | Humble、slam_toolbox、Nav2、EKF、custom_msgs | 建图、定位、导航、目标搜索、速度仲裁 |
| 健康监控 | `health_monitor_node`、`:8090/ros/health` | ROS 节点 + 设备健康统一快照 |
| 推理中心 | SmolVLA、LeRobot、HTTP/JSON | 多模态动作块推理，自动握手/发现 |
| Web UI | 原生 HTML/CSS/JS | PS2 手柄、数字孪生 dashboard |
| 部署 | Windows 计划任务、Linux systemd、Docker Compose | 现场部署、离线镜像、GPU/CPU 两种形态 |

详细参照软件架构设计：[software/README.md](software/README.md)

---

## 快速开始

**1. 准备硬件**：按 [硬件设计说明](hardware/README.md) 组装底盘、传感器和电源，
刷入 [STM32 固件](software/body_control/README.md)。

**2. 启动 Edge（树莓派）**：

```bash
# 树莓派上由 systemd 服务启动（deploy.launch.py + autonomy.launch.py + 相机/雷达驱动服务）
# 安装与启停见 software/edge_server/docs/DEPLOY.md
sudo systemctl start edge_server
sudo systemctl start rush-mog-autonomy   # 可选：自主找人/找物栈
```

**3. 打开网页**：

```text
http://<edge-ip>/                 # 手机 PS2 手柄
http://<edge-ip>/dashboard.html   # 数字孪生 dashboard
```

**4. 没有硬件？先仿真**：

```bash
cd <ros2_ws>
colcon build --packages-select custom_msgs edge_server
source /opt/ros/humble/setup.bash && source install/setup.bash
ros2 launch edge_server sim.launch.py
# http://localhost:8081/dashboard.html  （8081/8082/8091，避开真车端口）
```

body_sim（PTY 模拟 STM32）+ sim_sensors（激光/相机/IMU/目标真值）+ 完整
edge_server/slam_toolbox，详见
[仿真与无硬件调试](software/edge_server/docs/SIMULATION.md)。

**5. 可选：启动 VLA 推理中心**（Windows 计划任务 / Linux Docker 均可）：

```text
软件中心部署与运维：software/center_server/deploy/DEPLOY.md
```

> 没有 Center 也能手动驾驶、建图和导航；VLA 是增强项，不是安全链路的一部分。
> 模型、GPU 显存、Windows/Docker 部署和排障，全部收在
> [Center Server 部署与运维手册](software/center_server/deploy/DEPLOY.md)。

---

## 版本说明
本项目有两种硬件选型，以上为树莓派版本。同时还有早期的esp32版本。esp32版本可实现小车控制，视觉监控，YOLO识别功能，成本低廉。 虽然本项目最终选型为树莓派版本，但esp32版本亦可作为一个低成本可玩版本尝试。参照[hardware/README_esp32.md](hardware/README_esp32.md)和[software/edge_server_esp32](software/edge_server_esp32/README.md)。

## 仓库地图

| 目录 | 内容 |
|---|---|
| [`software/body_control`](software/body_control) | STM32 固件：电机、编码器、悬崖、串口协议（不含机械臂） |
| [`software/arm_esp32`](software/arm_esp32) | 独立 ESP32 机械臂控制器：PCA9685 + 6 舵机，HTTP 长连接 |
| [`software/edge_server`](software/edge_server) | 树莓派 Edge Server + ROS 2：网页、图传、SLAM/导航/搜索 |
| [`software/edge_server_esp32`](software/edge_server_esp32) | ESP32的Edge Server：网页、图传、SLAM/导航/搜索 |
| [`software/center_server`](software/center_server) | SmolVLA HTTP 推理中心 |
| [`software/custom_msgs`](software/custom_msgs) | ROS 2 自定义消息/服务/Action |
| [`hardware`](hardware) | 目标架构、BOM、PCB、装配、接线、电源/安全 |
| [`models`](models) | 模型权重目录（权重不随仓库分发） |
| [`images`](images) | 项目图片与架构图 |

---

## 文档

| 文档 | 内容 |
|---|---|
| [硬件架构与 SLAM/导航方案](hardware/README.md) | 目标架构、BOM、PCB、装配、接线、电源/安全、标定 |
| [软件架构说明](software/README.md) | 各子系统与代码地图 |
| [Edge Server / ROS 2](software/edge_server/README.md) | 网页、图传、SLAM、导航、目标搜索、健康检查 |
| [Edge 设计文档](software/edge_server/docs/DESIGN.md) | 分层架构、能力契约、找物/跟随/取物编排、接口、模块与部署 |
| [Edge 仿真与无硬件调试](software/edge_server/docs/SIMULATION.md) | body_sim、sim_sensors、场景/SLAM 调试、排障 |
| [Center Server 设计与 API](software/center_server/README.md) | SmolVLA 推理、HTTP 契约、动作映射、配置 |
| [Center 部署与运维](software/center_server/deploy/DEPLOY.md) | Windows / Linux Docker、GPU、日志、升级回滚 |
| [ROS 健康检查契约](software/edge_server/docs/HEALTHCHECK.md) | 设备健康字段与状态语义 |
| [OpenAPI](software/api.yaml) | Edge / Center / Body Control HTTP 接口归档 |

---

## 项目状态与路线图

**✅ 已落地**

- 手机 PS2 网页手柄、MJPEG 图传、数字孪生 dashboard；
- STM32 串口桥、编码器遥测、里程计、速度仲裁、急停/看门狗；
- 车载机械臂（众灵科技 3D 打印机械臂，独立 ESP32 + PCA9685 控制）：与树莓派 HTTP 长连接通信、独立关节/夹爪控制、`/arm/trajectory` 桥接、`/arm/joint_states` 遥测、dashboard 机械臂面板，以及与底盘的双向互锁（小车行驶时禁止操作机械臂，机械臂动作/卸力时禁止行驶）；
- ROS 2 建图、定位、Nav2/直航、目标检测与目标搜索；
- 场景编排框架（找物/跟随/取物可组合，自动抓取/放置未接入时显式降级）；
- 蓝牙音箱/麦克风、TTS 播报、健康监控；
- SmolVLA Center Server、自动握手/发现、CPU/stub 与 GPU 部署；
- Windows 计划任务、Linux Docker/Compose、离线镜像。

**🚧 进行中**

- 用本车数据微调 SmolVLA，让动作空间真正对齐底盘；
- 跟随策略实车调参（人员检测稳定性、重规划手感、跟丢恢复）；
- 机械臂自动抓取/放置 IK、递物轨迹与“把桌上的水拿给我”端到端场景（手动臂控与互锁已落地）；
- 多机器人/多会话隔离、异步推理队列；
- 实车 Wi-Fi、相机断流、GPU 降频等压力测试。

**⚠️ 注意**

- 通用 `lerobot/smolvla_base` 只用于链路验证，不能直接当本车策略；
- 4GB 显存可以跑 float16 推理，但余量很小，不要再叠加其他 GPU 任务；
- VLA 输出必须经过车端安全链路，不能绕过 `safety_manager` 和硬件急停。

---

## 安全边界

RUSH-MOG 把“会思考”和“能安全停车”分开：

- **Center 只做推理**：输出动作块/速度建议，不直接控制 STM32；
- **Edge 做仲裁**：`velocity_mux` 统一多源速度，`safety_manager` 拥有最高优先级；
- **STM32 做兜底**：串口超时、急停、看门狗都会让底盘回零；
- **硬件急停** 永远独立于软件，是最后一道物理防线。

---

## 参与贡献

欢迎提交 Issue、PR、硬件改装、部署踩坑记录和新场景。
无论是让小车多认识一个物体，还是把 VLA 策略迁移到新底盘，都是 RUSH-MOG 想看到的方向。

如果这个项目对你有启发，欢迎点一个 ⭐ Star，让更多人看到这台小车。

---

## 许可证

[Apache License 2.0](LICENSE)

---

## 致谢

感谢 LeRobot / SmolVLA、ROS 2、Nav2、slam_toolbox、Raspberry Pi 社区，
以及所有在具身智能和开源硬件路上分享经验的人。
