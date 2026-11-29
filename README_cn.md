# Rush Mog

[English Version](README.md)

![](images/rush-mog.png)


Rush Mog是一款致敬Unimog的VLA控制的智能万向轮小车。基于树莓派 + 深度相机 + stm32f103 + L298N + IMU传感器 + 激光雷达 + 机械臂 + VLA推理，实现支持手机WIFI的PS2模拟器、语音控制和VLA智能控制三种模式，并支持机械臂操作的智能小车。同时提供动作编程，可自定义组合效果的动作指令。

## 功能说明
#### （1）手机模拟PS2控制小车行驶
可通过手机模拟PS2控制小车前进、后退、左转、右转、向左横向行驶，向右横向行驶，向左前、右前、左后、右后方向行驶。

#### （2）摄像头监控及自动识别物体
通过车载摄像头监控和自动识别、分类物体。并将画面实时在手机模拟的PS2控制器上查看。

#### （3）SLAM建图、自主导航与自动寻找目标
通过 2D 激光 + 轮式编码器 + ICM-20948 建立占据栅格地图，使用 AMCL/EKF 定位；通过 Nav2 或内置直航导航到目标点；通过相机检测 + 激光测距 + 前沿探索搜索目标物体，返回目标位姿并保持设定距离接近。支持地图保存/加载、建图任务、探索任务和目标搜索任务。支持语音发起“找拖鞋”：网页/HTTP 文本进入场景编排层，调用搜索能力自主探索、确认、接近，找到后通过 TTS 播报“找到拖鞋了”，说“别找了”可取消。分层设计见 [edge_server 设计文档](software/edge_server/docs/DESIGN.md)。

#### （4）搬运物体
使用VLA模型控制车体移动，可以根据目标物体进行搜索、锁定，并对移动目标物体进行跟踪。使用机械臂对物体进行夹起、转移、放下到指定范围区域等动作，实现物体搬运。搬运路径可规划也可自动学习。

#### （5）数字孪生监控与配置
访问 `http://${edge_server}/dashboard.html`（或点击手柄页的 **RUSH-MOG TWIN**），查看以车辆数字孪生为中心的 EDGE / ROS / CENTER 模块状态、设备健康（摄像头、雷达、IMU、麦克风、音箱、机械臂、底盘、电池）和运行时参数修改。ROS 2 与 CENTER 自动向 `${edge_server}` 上报；页面只访问树莓派 Edge Server，由同机代理模块接口。


## 设计说明
#### 总体系统架构
![](images/system-arch.png)

**核心模块：**
| 模块 | 位置 | 功能 |
| --- | --- | --- |
| **Edge Server** | 车载模块 | 基于 树莓派 4B：提供上位机网页、模拟 PS2/语音控制、BodyControl 串口桥、相机 MJPEG、整车配置与状态监控，以及 ROS2 SLAM/导航/搜索。ROS 未启动时仍可用网页手动控制小车。 附带模块有： 深度相机、激光雷达、NewMine / HONOR AM510 音箱/麦克风一体（默认 NewMine）。|
| **BodyControl** | 车载模块 | 基于 STM32F103C8T6，连接 L298N 驱动小车 JGB37-520 电机，并连接电机编码器实现 EKF 位姿估计。 |
| **Union Power Supply** | 车载模块 | 提供 12V / 5V / 3.3V 稳定电压源；纯硬件，无软件模块。 |
| **Center Server** | 中心服务器模块 | 提供 VLA 推理能力，为整车提供高层决策推理算力。 |
| **Terminal** | 用户使用终端 | 可以是手机、PAD 或 PC 机；通过浏览器打开 Edge Server 提供的上位机页面进行操作。 |
| **ArmBot** | 机械臂 | 搬运操作。 |


**模块上下文及API：**
| 接口 | 协议 | 客户端 | 服务端 | 功能 |
| --- | --- | --- | --- | --- |
| **上位机接口** | http | Terminal | Edge Server | 模拟 PS2 手柄操作小车、获取速度与里程状态；整车配置、状态监控。小车对外统一控制入口。 |
| **车辆控制接口** | uart | Edge Server | BodyControl | 小车运动命令执行；小车速度、里程状态获取。 |
| **Center Server 接口** | http | Edge Server / ROS | Center Server | 提供 VLA 推理执行。 |

> ROS 2 与 Edge Server 同机运行；ROS 健康网关 `:8090` 由 Edge Server 代理给 dashboard。设备健康契约见 [HEALTHCHECK.md](software/edge_server/docs/HEALTHCHECK.md)。

#### 硬件架构设计
- DIY小车，使用97mm万向轮加JGB37-520电机（带霍尔编码器），L298N驱动板(四驱的，或者用两个两驱的)。导航目标建议换四路独立 PWM 驱动（TB6612/DRV8871/BTS7960）。
- 车体控制使用STM32F103C8T6单板；增加编码器/PWM 余量建议升级 F103RCT6/F411。
- Wi-Fi AP 与图传由树莓派 Edge Server 承担（hostapd + ROS 相机）。
- SLAM/导航使用 2D 激光雷达（LD19/LD06 或 RPLIDAR A1）+ ICM-20948 九轴 IMU，接机载 Linux 计算平台（IMU 也可接 STM32）。
- 车上必须有树莓派 4B/5 或 Jetson Orin Nano 才能跑 ROS2/slam_toolbox/Nav2。

![](hardware/integrate_archetecture.png)

详细参照：[硬件设计说明](hardware/README.md)、[SLAM/导航硬件方案](hardware/SLAM_NAV.md)

#### 软件架构设计
- 软件分车体控制子系统和中心推理/导航子系统。
- 车体控制子系统，由STM32单板承载，驱动小车电机、机械臂、外放，接机载计算机/桥接命令进行执行。
- 机载 Linux 子系统运行 ROS2 驱动、`edge_server_node`（网页/API/底盘串口）、ICM-20948、EKF、slam_toolbox、Nav2、目标检测和目标搜索。
- `software/edge_server` 的 ROS 包 `edge_server` 提供 SLAM 地图管理、定位健康度门控、自主导航、目标检测/搜索/接近、速度仲裁，并与 Pi Edge Server（80 网页/API、8080 MJPEG、STM32 ASCII 串口）同机运行。详见 [ROS 包设计](software/edge_server/docs/design/DESIGN.md)。
- `health_monitor_node` 通过 HTTP（`:8090/ros/health`）向同机 Edge Server/dashboard 提供 ROS 节点与全部设备健康，同时保留 ROS 话题/服务；见 [健康检查契约](software/edge_server/docs/HEALTHCHECK.md)。
- 独立部署的 [Center Server SmolVLA 推理服务](software/center_server/README.md) 通过 HTTP 为 ROS 提供 VLA 推理；设计与接口见 [Center Server 设计与 API](software/center_server/README.md)。

![](software/architechture.png)

详细参照：[软件设计说明和代码](software/README.md)

## Docker 部署 Center Server

Center Server（SmolVLA 推理）已提供 Dockerfile 与 Compose，分两种镜像：

- **CPU/stub**（约 320 MB，不装 torch）：验证 HTTP/握手/`/v1/infer` 协议；
- **GPU**（torch + lerobot，约 17 GB 未压缩）：加载真实 SmolVLA，`/v1/ready` 返回 200。

模型权重不打进镜像，运行时把仓库根目录 `models/` 挂到 `/models:ro`。

```bash
cd software/center_server

# 1) 一分钟冒烟（无需 GPU/模型）
docker compose -f deploy/docker-compose.stub.yml up -d --build
curl -s http://127.0.0.1:8000/v1/health | python3 -m json.tool | head -20

# 2) GPU 生产镜像（先装 NVIDIA Container Toolkit）
cp deploy/.env.example deploy/.env    # 改 EDGE_URL / CENTER_DEVICE
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml up -d --build

# 3) 验证
curl -s http://127.0.0.1:8000/v1/ready
curl -s http://192.168.3.26/api/center | python3 -m json.tool   # Edge 侧应出现 CENTER
```

完整参数、离线 `docker save/load`、GPU/显存、故障排查见
[Center Server 部署与运维手册](software/center_server/deploy/DEPLOY.md)。

## 手柄使用办法
![](software/edge_server/ps2.png)

启动小车后，使用手机连接RUSH-MOG WIFI。连接成功后打开手机浏览器，输入${edge_server}，打开PS2手柄页面，操控小车。


