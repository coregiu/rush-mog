# Center Server 部署与运维手册

> 适用版本：0.2.0+（SmolVLA HTTP 推理 + Edge 启动握手）
>
> **网络拓扑**：`EDGE_SERVER_IP` / `CENTER_SERVER_IP` 及端口在**安装前**写入系统级
> env 文件（Linux `/etc/rush-mog-center/rush-mog.env`，Windows
> `C:\ProgramData\rush-mog-center\rush-mog.env`；模板
> [`../../tools/rush-mog.env.example`](../../tools/rush-mog.env.example)）。
> 本文中的现场 IP 均以 env 文件为准；`${EDGE_SERVER_IP}` / `${CENTER_SERVER_IP}`
> 是占位符，部署前替换为实际分配值即可。
>
> 本文按**交付准备 → 首次部署 → 日常运维/状态查看 → 联调验收 → 故障排查 → 升级回滚**的顺序编写，
> 分为两条主线：
>
> - **Windows 原生部署**：当前现场（IP 来自 `CENTER_SERVER_IP`）的实际运行方式；
> - **Linux Docker 部署**：Linux/GPU 服务器、离线交付、WSL2 开发机的容器方式。
>
> 相关文档：[../README.md](../README.md)（设计/API/配置）、
> [../../edge_server/README.md](../../edge_server/README.md)（Edge 部署/健康检查）、
> [windows/README.md](windows/README.md)
>
> Edge 侧部署不在本文展开：先确保 Edge 的 `/api/center` 握手入口可用，
> 完整步骤见 [`../../edge_server/README.md`](../../edge_server/README.md) 与
> [`../../edge_server/docs/DEPLOY.md`](../../edge_server/docs/DEPLOY.md)。

---

## 快速开始（TL;DR）

> 新机首次安装，或改过 IP/环境变量后 `dashboard.html` 看不到 CENTER，按本节做。
> 命令均在**管理员 PowerShell**、仓库根目录执行。

### A. 配拓扑并安装（首次一条命令）

```powershell
cd F:\CODE\rush-mog\software\center_server

# 首次安装：生成 env 文件 + 装基础依赖 + 防火墙 + 注册开机任务 + 立即启动
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\install_windows.ps1 `
  -EdgeIp 192.168.3.26 -CenterIp 192.168.3.25
```

`-EdgeIp` 是树莓派 Edge 的固定 IP，`-CenterIp` 是本机（GPU/PC）固定 IP。
脚本会生成 `C:\ProgramData\rush-mog-center\rush-mog.env`，内容等价于：

```ini
EDGE_SERVER_IP=192.168.3.26
EDGE_SERVER_HTTP_PORT=80
CENTER_SERVER_IP=192.168.3.25
CENTER_SERVER_PORT=8000
RUSH_MOG_SUBNET=192.168.3.0/24
```

> 只有 `EDGE_SERVER_IP` / `CENTER_SERVER_IP` 必填；`EDGE_SERVER_HTTP_PORT`
> 默认 80，`CENTER_SERVER_PORT` 默认 8000，`RUSH_MOG_SUBNET` 默认由 Edge IP 推导。
> 以后改 IP 直接编辑该文件，再重启任务：
> `Stop-ScheduledTask rush-mog-center; Start-ScheduledTask rush-mog-center`

### B. 装真实推理栈 + 模型（已有可跳过）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\install_vla.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\download_model.ps1
```

### C. 验收（3 条）

```powershell
Get-ScheduledTask -TaskName rush-mog-center | Select-Object State
Invoke-RestMethod http://127.0.0.1:8000/v1/handshake |
    Select-Object -ExpandProperty handshake | Select-Object connected, target
Invoke-RestMethod http://192.168.3.26/api/center | Select-Object ip, port, infer_url
```

期望：`Running`；`connected=True`，`target=http://192.168.3.26:80/api/center/handshake`；
Edge 返回 `ip=192.168.3.25`。然后刷新 `http://192.168.3.26/dashboard.html`。

### D. 看不到 CENTER 的最短排查

| 检查 | 命令/位置 | 结论 |
|---|---|---|
| 任务是否在跑 | `Get-ScheduledTask -TaskName rush-mog-center` | `Ready`=没启动；`Running` 才正常 |
| 8000 是否监听 | `Get-NetTCPConnection -State Listen -LocalPort 8000` | 无输出=Python 没起来 |
| 包装日志 | `C:\ProgramData\rush-mog-center\center_server.log` | `ERROR 启动失败: ...` 多为 env 缺失/未填 |
| 应用日志 | `C:\ProgramData\rush-mog-center\stderr.log` | 看 `network env:`、`Edge 握手已启动/失败` |
| Edge 注册表 | `http://<edge-ip>/api/center` | 404 `center_not_reported`=尚未握手成功 |

最常见两种原因：

1. **env 文件不存在或为空**：`start_center.ps1` 直接退出，8000 不监听。重跑 A 步生成。
2. **计划任务被“空闲停止”**：旧任务 `StopOnIdleEnd=true`，空闲 10 分钟就被结束。
   重新运行新版 `install_windows.ps1`（已装依赖可加 `-SkipVenv`）会改成
   `-DontStopOnIdleEnd`，不会再被空闲结束。

---

## 0. 先看结论：这台机器到底用的哪种方式

截至 **2026-12-12**，本现场的实际状态：

| 项目 | 实际状态 |
|---|---|
| Center 运行位置 | **Windows 原生进程**，不是 WSL/Docker |
| 启动方式 | Windows 计划任务 `rush-mog-center`（`SYSTEM`，开机启动） |
| 地址 | `http://${CENTER_SERVER_IP}:8000` |
| 代码/venv | `F:\CODE\rush-mog\software\center_server` / `.venv` |
| 模型 | `F:\CODE\rush-mog\models\smolvla_base` |
| 模型状态 | `smolvla`、`cuda`、`float16`、`loaded=true`、`ready=true` |
| Edge 握手 | `connected=true`，Edge `GET /api/center` 可见 |
| WSL Docker | 有 `stub` 与 `0.2.0-gpu` 镜像，**没有任何 center 容器** |
| WSL Docker GPU | 未安装/未配置 NVIDIA Container Toolkit，GPU 容器无法启动 |

> **重要区分**：`docker ps` 里没有 center 容器，不代表 Center 没运行。
> 本现场的 Center 是 Windows 计划任务拉起的原生 Python 进程。
>
> Windows 与 Docker 部署**不要同时占用 8000 端口**；切换方式前先停掉另一种。

### 两条部署路线

| 路线 | 适用场景 | 本章位置 |
|---|---|---|
| **Windows 计划任务** | 当前现场；Windows 10/11 + NVIDIA GPU；需要开机自启、免登录 | [§2](#2-windows-部署当前现场) |
| **Linux Docker Compose** | Linux GPU 服务器、离线交付、CPU/stub 联调 | [§3](#3-linux-docker-部署) |
| Linux 裸机 venv + systemd | 有 Linux GPU 工作站、不想用 Docker | 见附录 B |

### 交付流程总览

1. **通用准备**：确认网络/端口、代码、模型、配置（§1）；
2. **选择部署方式**：Windows 现场用 §2；Linux GPU/容器用 §3；
3. **首次部署**：装依赖 → 配模型 → 启动计划任务/容器；
4. **联调验收**：按 §4 逐项检查 `/v1/ready`、`/v1/health`、Edge 注册；
5. **日常运维**：看状态、日志、模型、GPU；重启/停止；
6. **升级/回滚**：先停旧进程，更新代码/模型，再启动验证。

---

## 1. 通用准备（两种方式都适用）

### 1.1 拓扑与端口

```text
┌──────────────────────────────┐          ┌──────────────────────────────┐
│ Center Server                │          │ Edge Server                  │
│ ${CENTER_SERVER_IP}:8000            │          │ ${EDGE_SERVER_IP}:80              │
│ Windows 原生 / Linux Docker  │          │ Raspberry Pi 4B / ROS 2      │
│                              │          │                              │
│ 启动/每 10s POST ────────────┼─────────►│ /api/center/handshake        │
│                              │          │ 记录 Center 的 IP/端口        │
│ ◄──────────── GET /api/center┼──────────│ 机载 VLA 节点发现推理地址      │
│ ◄──────────── POST /v1/infer ┼──────────│ 图像 + state + 指令           │
│ ──────────── actions ───────►│          │ 底盘/机械臂动作               │
└──────────────────────────────┘          └──────────────────────────────┘
```

| 端口 | 所在 | 用途 | 放通建议 |
|---|---|---|---|
| `8000/tcp` | Center | `/v1/*` HTTP 推理/健康接口 | 仅 `${RUSH_MOG_SUBNET}` |
| `80/tcp` | Edge | 网页/API/握手注册表 | 机载局域网 |
| `8080/tcp` | Edge | MJPEG 图传 | 机载局域网 |
| `8090/tcp` | Edge | ROS 健康网关 | 默认仅 `127.0.0.1` |

**拓扑配置（安装前必须完成）**

Linux：

```bash
sudo install -D -m 600 software/tools/rush-mog.env.example /etc/rush-mog-center/rush-mog.env
sudoedit /etc/rush-mog-center/rush-mog.env
```

Windows：优先用安装脚本自动生成（见快速开始 A），
或手工复制模板：

```powershell
New-Item -ItemType Directory -Force "C:\ProgramData\rush-mog-center" | Out-Null
Copy-Item software\tools\rush-mog.env.example "C:\ProgramData\rush-mog-center\rush-mog.env"
notepad "C:\ProgramData\rush-mog-center\rush-mog.env"
```

最小可用内容（把示例 IP 换成现场分配值）：

```ini
EDGE_SERVER_IP=192.168.3.26
EDGE_SERVER_HTTP_PORT=80
CENTER_SERVER_IP=192.168.3.25
CENTER_SERVER_PORT=8000
```

| 变量 | 必填 | 默认 | 作用 |
|---|---|---|---|
| `EDGE_SERVER_IP` | **是** | — | 树莓派 Edge 固定 IP；握手目标主机 |
| `EDGE_SERVER_HTTP_PORT` | 否 | `80` | Edge 网页/API 端口（握手用） |
| `CENTER_SERVER_IP` | **是** | — | 本机固定 IP；上报给 Edge，dashboard 用它连 Center |
| `CENTER_SERVER_PORT` | 否 | `8000` | Center 监听端口，也是上报端口 |
| `RUSH_MOG_SUBNET` | 否 | 由 Edge IP 推导 `/24` | Windows 防火墙放行网段 |
| `RUSH_MOG_ENV_FILE` | 否 | 平台默认路径 | 自定义 env 文件路径（进程级） |
| `EDGE_SERVER_URL` | 否 | — | 完整 Edge 基地址，覆盖 `IP:端口` 拼装 |
| `CENTER_SERVER_EDGE_URL` | 否 | — | 只覆盖握手目标，优先级最高 |
| `CENTER_SERVER_PUBLIC_HOST` | 否 | `CENTER_SERVER_IP` | 兼容旧变量，覆盖上报给 Edge 的 IP |

对上述变量，优先级为：**进程环境变量 > env 文件 > `config.yaml` > 内置默认值**。
`center_server` 启动时用 `EDGE_SERVER_IP + EDGE_SERVER_HTTP_PORT` 拼握手目标，
用 `CENTER_SERVER_IP` 作为上报给 Edge 的本机地址，**不需要改 `config.yaml`**
（`handshake.edge_url` / `public_host` 保持空串即可）。

> 升级提示：旧版本把共享 env 放在 `C:\ProgramData\rush-mog\rush-mog.env`（Windows）
> 或 `/etc/rush-mog/rush-mog.env`（Linux）；现在统一到
> `C:\ProgramData\rush-mog-center\rush-mog.env` 或 `/etc/rush-mog-center/rush-mog.env`。
> 把旧文件移动过去（或重新生成）后，旧的 `rush-mog` 目录即可删除。
> 其余的 `center.env`、`edge-link.env`、`center-link.yaml` 等仍放在 `/etc/rush-mog/`，
> 只有共享的 `rush-mog.env` 改了目录。
>
> env 文件只在进程启动时读取。改完 IP 必须重启计划任务/容器才生效，并用
> `C:\ProgramData\rush-mog-center\stderr.log` 里的 `network env:` 一行确认读到的值。
>
> 本机推理参数也可写进同一个 env 文件：`CENTER_SERVER_MODEL_PATH`、
> `CENTER_SERVER_DEVICE`、`CENTER_SERVER_DTYPE`、`HF_HOME`、`HF_HUB_OFFLINE`。
> `start_center.ps1` 只在变量未设置时填默认值（`cuda` / `float16` / 仓库 `models/smolvla_base`），
> 不会覆盖 env 文件里的值。

### 1.2 代码、配置与模型

```text
仓库根目录/
├── software/center_server/       # 代码、config.yaml、requirements*.txt
└── models/
    └── smolvla_base/             # 模型权重（gitignored）
        └── model.safetensors
```

Windows 与 Linux 的路径对应关系：

| 用途 | Windows | Linux/WSL |
|---|---|---|
| 仓库 | `F:\CODE\rush-mog` | `/mnt/f/CODE/rush-mog` 或 `/opt/rush-mog-center` |
| 配置 | `...\software\center_server\config.yaml` | `.../software/center_server/config.yaml` |
| 拓扑 env | `C:\ProgramData\rush-mog-center\rush-mog.env` | `/etc/rush-mog-center/rush-mog.env` |
| 模型 | `F:\CODE\rush-mog\models\smolvla_base` | `.../models/smolvla_base` |
| 运行日志 | `C:\ProgramData\rush-mog-center\` | `journalctl` / `docker logs` |

下载模型：

```bash
cd software/center_server

# 联网机器下载，默认落仓库根目录 models/
./scripts/download_model.sh lerobot/smolvla_base

# 本车微调后的 checkpoint
./scripts/download_model.sh my-org/rush-mog-smolvla ../../models/rush-mog-smolvla
```

关键配置（`config.yaml`）：

```yaml
handshake:
  enabled: true
  edge_url: ""       # 留空：由 EDGE_SERVER_IP + EDGE_SERVER_HTTP_PORT 拼装
  public_host: ""    # 留空：使用 CENTER_SERVER_IP

model:
  path: "F:/CODE/rush-mog/models/smolvla_base"  # Windows 示例
  # Linux 容器内写 /models/smolvla_base
  device: "cuda"
  dtype: "float16"
  preload: false
  warmup_on_start: true             # 启动后后台预热；约 1–3 分钟 ready
```

> 现场 IP 只在 env 文件里改，不要把 IP 写回 `config.yaml`。YAML 里显式写了
> `edge_url` / `public_host` 时，仅在没有对应环境变量时才会生效。

> 默认 `action.mode: hybrid`：前 3 维是 `[vx, vy, wz]`，`arm_start` 之后是
> 5 个臂关节 + 1 个夹爪，共 9 维动作空间
> `[vx, vy, wz, j1, j2, j3, j4, j5, gripper]`，`/v1/infer` 同一帧返回
> `base_cmd` 和 `arm_cmd`。`action.joint_limits.gripper` 暂用 `[0, 1]` 占位，
> 需按实际夹爪协议修改。通用 `lerobot/smolvla_base` 只有 6 维动作
> （3 底盘 + 3 臂），只映射 j1..j3；要控制 j4/j5/夹爪需 9 维微调权重。
>
> Edge 端要同步部署新版 `custom_msgs/ActionIntent`（新增 `arm_joint_names` /
> `arm_positions`）和 `action_generator_node`，才会把 `arm_cmd` 发到
> `/arm/trajectory`；只升级 Center 时旧 Edge 仍只消费 `base_cmd`。真正的舵机
> 执行/IK 还需要 Edge 的 `arm_node` 与 STM32 固件接入，当前固件的 arm executor
> 仍是桩。
>
> `lerobot/smolvla_base` 是通用 checkpoint，动作空间取决于训练机器人。
> 控制本车必须使用本车数据微调的权重，并把 `action.mode` / `max_*` 调到匹配；
> 只验证链路时先用 `action.mode: raw`，不要直接用通用权重控车。

### 1.3 启动与握手时序

1. 加载配置，绑定 `0.0.0.0:8000`；
2. 若 `model.warmup_on_start=true`，后台加载模型并预热；
3. 向 Edge `POST /api/center/handshake` 上报 IP、端口、模型信息；
4. 之后每 10s heartbeat；失败按 `retry_sec` 退避，不影响 `/v1/infer`；
5. Edge 重启后，下一次 heartbeat 自动重新注册，不需要重启 Center。

### 1.4 交付前必备检查

- [ ] env 文件存在，`EDGE_SERVER_IP` / `CENTER_SERVER_IP` 已填；
- [ ] `config.yaml` 的 `handshake.edge_url` / `public_host` 为空（让 env 生效）；
- [ ] 模型目录存在且包含 `model.safetensors`；
- [ ] GPU 机器已装 NVIDIA 驱动，`nvidia-smi` 可见显卡；
- [ ] 8000 端口没有被其他进程占用；
- [ ] Windows 防火墙/Linux 安全组只放行现场网段；
- [ ] 已确认使用通用 checkpoint 还是本车微调 checkpoint。

---

## 2. Windows 部署（当前现场）

> **当前现场使用本方式**：`${CENTER_SERVER_IP}`，Windows 10/11，Python 3.10，
> GTX 1050 Ti 4GB。优点：开机自启、不依赖用户登录、无需 Docker/WSL。
>
> 本节覆盖：首次部署、日常启停、日志、模型信息、GPU 监控、升级回滚、常见故障。

### 2.1 交付前检查

管理员 PowerShell：

```powershell
# Python 3.10
py -3.10 --version

# GPU 与驱动
nvidia-smi

# 8000 端口是否已被占用
Get-NetTCPConnection -State Listen -LocalPort 8000 -ErrorAction SilentlyContinue

# 仓库和模型
Test-Path F:\CODE\rush-mog\software\center_server\config.yaml
Test-Path F:\CODE\rush-mog\models\smolvla_base\model.safetensors
```

前置条件：

- Windows 10/11，Python **3.10**（`py -3.10` 可用）；
- 管理员 PowerShell（注册计划任务、写防火墙规则）；
- NVIDIA 驱动 + CUDA 版 torch（本机 GTX 1050 Ti 4GB，使用
  torch 2.6.0+cu124 / torchvision 0.21.0+cu124）；
- 固定 IP `${CENTER_SERVER_IP}`，能访问 Edge `${EDGE_SERVER_IP}:80`；
- 国内网络建议 `HF_ENDPOINT=https://hf-mirror.com`（脚本已内置）。

### 2.2 首次交付部署（推荐一键脚本）

管理员 PowerShell，在仓库根目录执行：

```powershell
cd F:\CODE\rush-mog\software\center_server

# 1) 生成 env + venv + 基础依赖 + 防火墙 + 开机任务
#    -NoStart：先不启动，等依赖和模型就绪后再启动
#    env 文件已存在时可省略 -EdgeIp/-CenterIp，脚本直接读该文件
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\install_windows.ps1 `
  -EdgeIp 192.168.3.26 -CenterIp 192.168.3.25 -NoStart

# 2) 真实推理栈：torch 2.6.0+cu124 / torchvision / lerobot[smolvla]
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\install_vla.ps1
# 无 GPU / 显存不足时只装 CPU 版：
# powershell ... -File deploy\windows\install_vla.ps1 -Cpu

# 3) 下载权重（已有 F:\CODE\rush-mog\models\smolvla_base 可跳过）
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\download_model.ps1

# 4) 启动计划任务
Start-ScheduledTask -TaskName rush-mog-center
```

脚本各做什么：

| 脚本 | 作用 |
|---|---|
| `install_windows.ps1` | 首次可用 `-EdgeIp/-CenterIp` 生成 env；创建/复用 `.venv`，安装 `requirements.txt`，按 env 的 `CENTER_SERVER_PORT`/子网创建防火墙规则，注册 `SYSTEM` 开机任务 `rush-mog-center`（`-DontStopOnIdleEnd`，不会因空闲被结束） |
| `install_vla.ps1` | 断点续传并安装 CUDA 版 torch/torchvision，再安装 `requirements-vla.txt`（lerobot[smolvla]） |
| `download_model.ps1` | 通过 `hf-mirror.com` 下载 `lerobot/smolvla_base` 到 `F:\CODE\rush-mog\models\smolvla_base` |
| `start_center.ps1` | 计划任务实际执行的启动脚本：读取 env、校验拓扑、启动 Python、写 PID/日志（启动失败会写 `center_server.log`） |
| `stop_center.ps1` | 按 PID 停止，并按命令行兜底清理残留 Python 进程 |

**启动不是瞬时完成**：进程起来后模型开始加载。本机实测：

```text
19:20:18  计划任务启动
19:23:03  SmolVLA loaded
19:23:07  auto warmup done（约 164 秒）
```

启动后先等 2–3 分钟，再看 `/v1/ready`；期间端口可能已经能连，但
`ready=false` 属于正常加载中。

### 2.3 手工等价部署（排障/不用脚本时）

仅用于临时调试；生产仍建议用计划任务。

```powershell
cd F:\CODE\rush-mog\software\center_server

py -3.10 -m venv .venv
$env:PYTHONUTF8 = "1"
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

# GPU 推理栈建议用脚本（带离线 wheel 续传）：
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\install_vla.ps1

# 配置检查
.\.venv\Scripts\python.exe -m center_server --config config.yaml --check

# 前台运行（拓扑来自安装前配置的 env 文件，与 start_center.ps1 一致）
$env:RUSH_MOG_ENV_FILE         = "C:\ProgramData\rush-mog-center\rush-mog.env"
$env:CENTER_SERVER_CONFIG      = "F:\CODE\rush-mog\software\center_server\config.yaml"
# 不要写死 IP：center_server 从 env 文件的 EDGE_SERVER_IP/CENTER_SERVER_IP 拼装
$env:CENTER_SERVER_MODEL_PATH  = "F:\CODE\rush-mog\models\smolvla_base"
$env:CENTER_SERVER_DEVICE      = "cuda"
$env:CENTER_SERVER_DTYPE       = "float16"
.\.venv\Scripts\python.exe -m center_server --config $env:CENTER_SERVER_CONFIG
```

### 2.4 日常运维

管理员 PowerShell：

```powershell
cd F:\CODE\rush-mog\software\center_server

# 1) 计划任务状态
Get-ScheduledTask -TaskName rush-mog-center | Select-Object TaskName, State

# 2) 端口监听
Get-NetTCPConnection -State Listen -LocalPort 8000

# 3) 健康检查
Invoke-RestMethod http://127.0.0.1:8000/healthz
Invoke-RestMethod http://127.0.0.1:8000/v1/ready
Invoke-RestMethod http://127.0.0.1:8000/v1/health  | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:8000/v1/model   | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:8000/v1/params  | ConvertTo-Json -Depth 6

# 4) 日志（-Wait 相当于 tail -f）
Get-Content C:\ProgramData\rush-mog-center\stderr.log -Tail 80 -Encoding UTF8
Get-Content C:\ProgramData\rush-mog-center\stderr.log -Tail 80 -Wait -Encoding UTF8

# 5) 重启
Stop-ScheduledTask -TaskName rush-mog-center
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\stop_center.ps1
Start-ScheduledTask -TaskName rush-mog-center

# 6) 仅停止
Stop-ScheduledTask -TaskName rush-mog-center
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\stop_center.ps1
```

常用路径：

| 项目 | 路径 |
|---|---|
| 代码/venv | `F:\CODE\rush-mog\software\center_server` / `.venv` |
| 拓扑 env | `C:\ProgramData\rush-mog-center\rush-mog.env` |
| 配置 | `F:\CODE\rush-mog\software\center_server\config.yaml` |
| 模型 | `F:\CODE\rush-mog\models\smolvla_base` |
| 应用日志 | `C:\ProgramData\rush-mog-center\stderr.log` |
| 包装日志 | `C:\ProgramData\rush-mog-center\center_server.log` |
| stdout | `C:\ProgramData\rush-mog-center\stdout.log` |
| PID | `C:\ProgramData\rush-mog-center\center.pid` |
| HF 缓存 | `C:\ProgramData\rush-mog-center\hf-cache` |

### 2.5 查看模型部署信息

本机：

```powershell
Invoke-RestMethod http://127.0.0.1:8000/v1/health  | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:8000/v1/model   | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:8000/v1/params  | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:8000/v1/handshake | ConvertTo-Json -Depth 6
```

从 WSL/其他机器：

```bash
curl -s http://${CENTER_SERVER_IP}:8000/v1/health | python3 -m json.tool
curl -s http://${CENTER_SERVER_IP}:8000/v1/model  | python3 -m json.tool
curl -s http://${EDGE_SERVER_IP}/api/center      | python3 -m json.tool
```

现场快照（2026-11-29，实际值会变化）：

```json
{
  "ready": true,
  "model": {
    "backend": "smolvla",
    "path": "F:\\CODE\\rush-mog\\models\\smolvla_base",
    "loaded": true,
    "device": "cuda",
    "dtype": "float16",
    "action_dim": 6,
    "state_dim": 6,
    "chunk_size": 50,
    "image_keys": ["camera1", "camera2", "camera3"],
    "processors": true
  },
  "handshake": {
    "connected": true,
    "target": "http://${EDGE_SERVER_IP}/api/center/handshake"
  }
}
```

字段含义：

| 字段 | 含义 |
|---|---|
| `ready` | 模型已加载并完成 warmup；启动后 2–3 分钟内可能为 `false` |
| `model.loaded` | checkpoint 是否成功加载 |
| `model.device` | `cuda` / `cpu`；真实推理应为 `cuda` |
| `model.dtype` | 4GB 显存建议 `float16` |
| `model.error` | 加载失败原因；`ready=false` 时先看这里 |
| `handshake.connected` | Edge 是否收到心跳；`last_error` 给出原因 |
| `handshake.attempts/successes/failures` | 累计统计；偶发网络失败不必立即处理，看 `connected` 和 `last_error` |

### 2.6 查看 GPU 占用

**在 Windows PowerShell 中运行**（不要在 WSL 里查 Windows 进程列表）：

```powershell
# 总览：型号、显存、利用率、温度、进程
nvidia-smi

# 机器可读的单行汇总
nvidia-smi --query-gpu=name,memory.total,memory.used,utilization.gpu,temperature.gpu --format=csv

# 每秒刷新
nvidia-smi -l 1

# 通过 PID 看 Center 进程
Get-Process -Id (Get-Content C:\ProgramData\rush-mog-center\center.pid) |
    Select-Object Id, ProcessName, CPU, WorkingSet
```

任务管理器 → **性能 → GPU** 可看总体利用率/显存；**详细信息**里找
`python.exe`（SYSTEM 进程需管理员权限）。

现场快照：

```text
GPU       NVIDIA GeForce GTX 1050 Ti
显存      4096 MiB
已用      约 2273 MiB
利用率    2%
温度      34°C
```

说明：

- 4GB 显存比较紧，模型已用 `float16` 加载；不要再同时跑其他 GPU 程序；
- WSL 里的 `nvidia-smi` 能看到 GPU 总量，但**看不到 Windows 侧的 python 进程列表**，
  这是正常的；查进程请在 Windows 里跑；
- 若 `nvidia-smi` 报错，先重装/更新 NVIDIA 驱动，再谈 CUDA/torch。

### 2.7 升级、回滚与卸载

**只改了 Python 代码/配置**：

```powershell
# 代码已在 F:\CODE\rush-mog 下；计划任务直接引用该目录
Stop-ScheduledTask -TaskName rush-mog-center
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\stop_center.ps1
Start-ScheduledTask -TaskName rush-mog-center
```

**依赖也变了**：

```powershell
cd F:\CODE\rush-mog\software\center_server

# 先停旧进程，避免安装过程中重复启动
Stop-ScheduledTask -TaskName rush-mog-center
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\stop_center.ps1

powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\install_windows.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\install_vla.ps1

Start-ScheduledTask -TaskName rush-mog-center
```

**模型更新**：

```powershell
# 下载到新目录，保留旧版本便于回滚
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\download_model.ps1 `
  -Repo my-org/rush-mog-smolvla -Dest F:\CODE\rush-mog\models\rush-mog-smolvla

# 改 start_center.ps1 的 CENTER_SERVER_MODEL_PATH（或 config.yaml 的 model.path）
# 然后重启任务
Stop-ScheduledTask -TaskName rush-mog-center
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\stop_center.ps1
Start-ScheduledTask -TaskName rush-mog-center

# 预热并确认
Invoke-RestMethod -Method Post http://127.0.0.1:8000/v1/warmup -TimeoutSec 300
Invoke-RestMethod http://127.0.0.1:8000/v1/ready
```

**回滚**：

1. 代码回退到上一个 Git tag/目录；
2. 模型回退到旧目录（在 `config.yaml` 或 `start_center.ps1` 中改路径）；
3. 重启计划任务，确认 `/v1/ready` 和 `/v1/model`。

**卸载**：

```powershell
Unregister-ScheduledTask -TaskName rush-mog-center -Confirm:$false
Remove-NetFirewallRule -DisplayName "Rush-MOG Center Server (<port>)"
# 可选：删除 C:\ProgramData\rush-mog-center 和 .venv
```

### 2.8 Windows 常见故障

| 现象 | 排查/处理 |
|---|---|
| 任务状态 `Ready`（不是 `Running`），8000 不监听 | 启动即失败。看 `center_server.log`：`ERROR 启动失败: 未找到环境变量文件`→按快速开始 A 生成 env；`EDGE_SERVER_IP 未配置`→编辑 env 后 `Start-ScheduledTask rush-mog-center` |
| 运行约 10 分钟后自己停了 | 旧任务带“空闲停止”（`StopOnIdleEnd=true`）。重跑新版 `install_windows.ps1` 刷新任务；用 `(Get-ScheduledTask rush-mog-center).Settings.IdleSettings.StopOnIdleEnd` 确认已是 `False` |
| 计划任务 `Running`，但 8000 不监听 | 看 `stderr.log`；Python 启动即退出/端口占用/配置错误；先 `stop_center.ps1` 再启动 |
| `/v1/ready` 一直 503 | 模型还在加载（等 2–3 分钟）；看 `model.error`、`stderr.log`；确认模型路径和 torch/lerobot 已装 |
| `CUDA out of memory` | 确认 `CENTER_SERVER_DTYPE=float16`；关闭其他 GPU 程序；仍 OOM 改 `CENTER_SERVER_DEVICE=cpu`（仅联调） |
| `/v1/health` 显示 `degraded` | 通常是模型未加载/加载失败；看 `model.error`，不是进程挂了 |
| Edge `/api/center` 404 `center_not_reported` | 依次确认：8000 在监听 → `/v1/handshake` 的 `connected=true` 且 `target` 是当前 Edge → Edge 80 端口可达；都没有再看防火墙 |
| `stderr.log` 的 `network env:` 显示 `<unset>` | env 文件没读到：检查 `C:\ProgramData\rush-mog-center\rush-mog.env` 是否存在、`RUSH_MOG_ENV_FILE` 是否指错、文件是否为 `KEY=VALUE` 且没有多余空格/引号 |
| 握手日志 `WinError 10051` | 网络短暂不可达/切换网段；偶发可忽略，持续出现检查 IP、路由、防火墙 |
| WSL 访问 `${CENTER_SERVER_IP}:8000` 失败 | WSL NAT 源地址可能不在防火墙放行的 `${RUSH_MOG_SUBNET}`；用 Edge 或 Windows 本机验证，不要只凭 WSL 判断服务异常 |
| `pip install` 报 GBK 编码错误 | 设置 `$env:PYTHONUTF8="1"` 后重试（脚本已内置） |
| 下载模型超时 | 使用 `HF_ENDPOINT=https://hf-mirror.com`（脚本默认）；或手动放置权重 |
| 通用 checkpoint 警告 | `action.mode=hybrid` 但用的是 `lerobot/smolvla_base`；只能验证链路，控车/机械臂需本车微调权重 |

---

## 3. Linux Docker 部署

> 适合 Linux GPU 服务器、离线交付、CPU/stub 联调。
> 本现场 Windows 主机不用本章；如果要在同一台 Windows 的 WSL2 里跑，
> 先看 [§3.8 WSL2 特别说明](#38-wsl2-特别说明当前开发机)。
>
> 本节覆盖：镜像构建、CPU/stub、GPU 生产、日常运维、离线交付、WSL2 注意事项、升级回滚。

### 3.1 镜像与目录规划

| 镜像 | 构建参数 | 体积 | 用途 |
|---|---|---|---|
| `rush-mog/center-server:stub` | `INSTALL_VLA=0` | ~320MB | `/v1/health`、stub `/v1/infer`、握手/协议联调 |
| `rush-mog/center-server:0.2.0`（GPU） | `BASE_IMAGE=nvidia/cuda...` + `INSTALL_VLA=1` | ~17GB | 真实 SmolVLA、`/v1/ready` 200、GPU 推理 |

模型权重**不打进镜像**：运行时把宿主机 `models/` 挂到容器 `/models:ro`。

### 3.2 交付前检查

```bash
# Docker 与 Compose
docker version
docker compose version

# GPU / 驱动
nvidia-smi

# NVIDIA Container Toolkit 是否已注册给 Docker
docker info --format '{{json .Runtimes}}'
# 输出里应有 nvidia；只有 runc 说明未配置

# 实际验证 GPU 容器
docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi
```

GPU 主机前置条件：

- Linux x86_64，Docker Engine 24+，Docker Compose v2；
- NVIDIA 驱动 + **NVIDIA Container Toolkit**；
- 显存建议 ≥6GB（本机 4GB 可加载 float16，但很紧）；
- 模型已下载到仓库根目录 `models/`；
- 8000 端口未被占用。

安装 NVIDIA Container Toolkit（Ubuntu 22.04，供参考，实际以 NVIDIA 官方文档为准）：

```bash
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | \
  sudo gpg --batch --yes --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg

curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | \
  sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | \
  sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list

sudo apt-get update
sudo apt-get install -y nvidia-container-toolkit
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker

# 复验
docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi
```

### 3.3 首次交付：CPU/stub 冒烟（不需要 GPU/模型）

```bash
cd software/center_server

cp deploy/.env.example deploy/.env
# 按现场修改 EDGE_SERVER_IP / CENTER_SERVER_IP；stub 默认 8000，可用 CENTER_PORT 避开占用

docker compose -f deploy/docker-compose.stub.yml up -d --build
docker compose -f deploy/docker-compose.stub.yml ps

curl -s http://127.0.0.1:8000/v1/health | python3 -m json.tool
curl -s -X POST http://127.0.0.1:8000/v1/infer \
  -H 'Content-Type: application/json' \
  -d '{"instruction":"go","state":[0,0,0,0,0,0],"images":{}}' | python3 -m json.tool

docker compose -f deploy/docker-compose.stub.yml logs -f center

# 联调结束，停止并删除容器
docker compose -f deploy/docker-compose.stub.yml down
```

预期：`/v1/health` 返回 `status=ok`、`model.backend=stub`；
`/v1/infer` 返回 `base_cmd.linear.x=0.1`（`stub_action 0.2 × max_linear_x 0.5`）。

### 3.4 首次交付：GPU 生产部署

```bash
cd software/center_server

# 1) 准备现场变量
cp deploy/.env.example deploy/.env
# 必改：EDGE_SERVER_IP=<pi-ip>、CENTER_SERVER_IP=<this-ip>
# 建议：CENTER_DEVICE=cuda、CENTER_DTYPE=float16、CENTER_MODEL_PATH=/models/smolvla_base

# 2) 构建 + 启动 GPU 版（compose 会强制 INSTALL_VLA=1）
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml up -d --build

# 3) 看状态
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml ps

# 4) 健康检查
curl -s http://127.0.0.1:8000/healthz
curl -s http://127.0.0.1:8000/v1/ready
curl -s http://127.0.0.1:8000/v1/health | python3 -m json.tool
curl -s http://${EDGE_SERVER_IP}/api/center | python3 -m json.tool
```

也可以手工构建 GPU 镜像（用于离线交付/单独推镜像）：

```bash
docker build -f deploy/Dockerfile \
  --build-arg BASE_IMAGE=nvidia/cuda:12.4.1-cudnn-runtime-ubuntu22.04 \
  --build-arg INSTALL_VLA=1 \
  -t rush-mog/center-server:0.2.0-gpu .
```

> compose 的镜像 tag 由 `CENTER_VERSION` 决定（默认 `0.2.0`）。
> 手工构建的 `:0.2.0-gpu` 与 compose 默认 tag 不同；离线交付时要么
> `docker tag` 成 compose 的 tag，要么在 `.env` 里设置 `CENTER_VERSION=0.2.0-gpu`
> 并配合 `--no-build`。

`.env` 关键变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `INSTALL_VLA` | `0` | 1=装 torch/lerobot；GPU overlay 会强制 1 |
| `CENTER_BASE_IMAGE` | `nvidia/cuda:12.4.1-cudnn-runtime-ubuntu22.04` | GPU 构建基础镜像 |
| `CENTER_VERSION` | `0.2.0` | 镜像 tag |
| `CENTER_PORT` | `8000` | 宿主机端口 → 容器 8000 |
| `EDGE_SERVER_IP` | 必填 | Edge 固定 IP；`center_server` 拼成握手目标（容器内不能写 127.0.0.1） |
| `EDGE_SERVER_HTTP_PORT` | `80` | Edge 网页/API 端口 |
| `CENTER_SERVER_IP` | 必填 | 本机对外 IP；握手时上报给 Edge |
| `CENTER_MODEL_PATH` | `/models/smolvla_base` | 容器内权重路径 |
| `CENTER_DEVICE` | `auto` | `cuda` / `cuda:0` / `cpu` |
| `CENTER_DTYPE` | `auto` | `float16` 省显存 |
| `CENTER_CONFIG` | `../config.yaml` | 宿主机配置文件 |
| `CENTER_MODELS` | `../../../models` | 宿主机权重目录 |
| `PIP_INDEX_URL` | 空 | 构建时 PyPI 镜像 |
| `HF_HUB_OFFLINE` | `0` | 1=只读本地权重 |

挂载关系：

| 宿主机（相对 `deploy/`） | 容器 | 说明 |
|---|---|---|
| `../../../models` | `/models:ro` | 权重，只读 |
| `../config.yaml` | `/app/config.yaml:ro` | 配置 |
| named volume `center-hf-cache` | `/home/app/.cache/huggingface` | HF 缓存 |

> 容器 bridge 网络出站会 SNAT 成宿主机 IP，Edge 以握手来源 IP 注册；
> `CENTER_SERVER_IP` 主要用于上报/展示，跨网段时确保它是宿主机 LAN IP。

### 3.5 日常运维

所有 compose 命令在 `software/center_server` 下执行；GPU 部署要带两个 `-f`：

```bash
cd software/center_server

# 状态
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml ps

# 日志（容器内应用日志）
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml logs -f --tail=100 center

# 重启 / 停止 / 删除容器
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml restart center
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml stop center
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml down

# 资源占用
docker stats rush-mog-center

# 容器内 GPU
docker exec -it rush-mog-center nvidia-smi
docker exec -it rush-mog-center python -c \
  "import torch; print(torch.cuda.is_available(), torch.cuda.get_device_name(0))"

# 健康
curl -s http://127.0.0.1:8000/healthz
curl -s http://127.0.0.1:8000/v1/ready
curl -s http://127.0.0.1:8000/v1/health | python3 -m json.tool
docker inspect --format '{{.State.Health.Status}}' rush-mog-center
```

`stop` 保留容器，`down` 删除容器；日常重启用 `restart`，不要随手 `down`。
compose 已配置 `restart: unless-stopped`：Docker 重启后会自动恢复容器，
前提是 Docker 守护进程已启动。

### 3.6 查看模型与 GPU

模型信息与 Windows 相同，直接查 HTTP：

```bash
curl -s http://127.0.0.1:8000/v1/health  | python3 -m json.tool
curl -s http://127.0.0.1:8000/v1/model   | python3 -m json.tool
curl -s http://127.0.0.1:8000/v1/params  | python3 -m json.tool
curl -s http://127.0.0.1:8000/v1/handshake | python3 -m json.tool
curl -s http://${EDGE_SERVER_IP}/api/center      | python3 -m json.tool
```

宿主机 GPU：

```bash
nvidia-smi
nvidia-smi --query-gpu=name,memory.total,memory.used,utilization.gpu,temperature.gpu --format=csv
nvidia-smi -l 1
```

容器内 GPU（确认容器真的拿到了显卡）：

```bash
docker exec -it rush-mog-center nvidia-smi
```

查看容器实际使用的模型路径/设备：

```bash
docker exec rush-mog-center env | grep -E 'CENTER_SERVER|HF_'
docker inspect --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}' rush-mog-center
```

### 3.7 离线交付（现场不联网）

联网构建机：

```bash
cd software/center_server
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml build
docker save rush-mog/center-server:0.2.0 | gzip > center-server-0.2.0-gpu.tar.gz
```

现场：

```bash
gunzip -c center-server-0.2.0-gpu.tar.gz | docker load

# 模型目录一起拷到仓库 models/；容器内不需要访问 HuggingFace
cd software/center_server
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml up -d --no-build
```

如果手工构建的 tag 是 `:0.2.0-gpu`，先 `docker tag` 成 compose 使用的 tag，
或在 `.env` 设置 `CENTER_VERSION=0.2.0-gpu`。

### 3.8 WSL2 特别说明（当前开发机）

本开发机（`coregiu`）是 **WSL2 Ubuntu-22.04**，Docker 引擎装在 WSL 里，
不是 Windows Docker Desktop。当前实测：

```text
镜像：
  rush-mog/center-server:stub        ~320MB
  rush-mog/center-server:0.2.0-gpu   ~17.2GB
容器：
  docker ps -a 里没有 center 容器
Docker GPU：
  docker info 里没有 nvidia runtime
  docker run --gpus all ...
  -> failed to discover GPU vendor from CDI: no known GPU vendor found
```

**为什么重启后 Docker 容器“没了”**：

- `docker ps -a` 连容器记录都没有，说明不是“停止”，而是被删除：
  典型是一次性 `docker run --rm`，或执行过 `docker compose down`；
- 如果只是 WSL 重启，`restart: unless-stopped` 的 compose 容器应当还在
  （最多是 stopped），除非 Docker 没有启动；
- WSL 默认不会随 Windows 开机自动启动，Docker 也就不会自动拉起容器；
- 更关键的是：**当前 WSL Docker 没有可用的 NVIDIA Container Toolkit/runtime**，
  GPU 容器即使留下也拿不到显卡，不能跑真实 SmolVLA。

因此本机生产继续使用 Windows 计划任务；WSL Docker 只建议做 CPU/stub 联调。
如果一定要把 Docker 作为 WSL 常驻方案，需要：

1. 安装 NVIDIA Container Toolkit 并 `nvidia-ctk runtime configure`；
2. 配置 Windows 开机任务启动 WSL（例如 `wsl.exe -d Ubuntu-22.04 ...`）；
3. 用 compose `up -d`，不要用 `--rm` / 随手 `down`；
4. 先停 Windows 原生 Center，避免 8000 端口冲突。

排查命令：

```bash
# WSL 内
docker ps -a
docker images | grep center-server
docker info --format '{{json .Runtimes}}'
docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi

# Windows PowerShell
wsl.exe -l -v
```

### 3.9 升级与回滚

```bash
cd software/center_server

# 1) 更新代码/配置
#    git pull 或 rsync 到当前目录

# 2) 重新构建并滚动启动
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml build --pull
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml up -d

# 3) 验证
curl -s http://127.0.0.1:8000/v1/ready
curl -s http://127.0.0.1:8000/v1/health | python3 -m json.tool
curl -s http://${EDGE_SERVER_IP}/api/center | python3 -m json.tool
```

回滚：保留上一个 `CENTER_VERSION` 镜像 tag，修改 `.env` 后
`up -d --no-build`；模型回退到旧目录并改 `CENTER_MODEL_PATH`。

---

## 4. 联调验收（Windows / Docker 通用）

### 4.1 验收清单

- [ ] 进程/容器 running，`8000/tcp` 正在监听；
- [ ] `/healthz` 返回 200；
- [ ] 模型加载后 `/v1/ready` 返回 200，`ready=true`；
- [ ] `/v1/health` 的 `status=ok`、`model.loaded=true`、`device` 正确；
- [ ] `/v1/model` 的路径/设备/dtype 与现场配置一致；
- [ ] `/v1/handshake` 的 `connected=true`、`last_error=""`；
- [ ] Edge `GET /api/center` 返回本机 IP/端口且 `stale=false`；
- [ ] Windows 任务状态 `Running` / Docker health `healthy`；
- [ ] GPU 的 `nvidia-smi` 能看到 Python 进程或显存占用；
- [ ] 日志无 `ERROR`、`CUDA out of memory`；
- [ ] `action.mode=hybrid` 且模型 `action_dim > 3` 时，`/v1/infer` 同时返回非空 `base_cmd` 和 `arm_cmd`；
- [ ] 通用 checkpoint 不直接用于控车（需本车微调权重）。

### 4.2 验收命令

**Windows（管理员 PowerShell）**

```powershell
Get-ScheduledTask -TaskName rush-mog-center | Select TaskName, State
Get-NetTCPConnection -State Listen -LocalPort 8000
Invoke-RestMethod http://127.0.0.1:8000/healthz
Invoke-RestMethod http://127.0.0.1:8000/v1/ready
Invoke-RestMethod http://127.0.0.1:8000/v1/health  | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:8000/v1/model   | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:8000/v1/handshake | ConvertTo-Json -Depth 6
nvidia-smi
```

**Linux Docker**

```bash
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml ps
docker inspect --format '{{.State.Health.Status}}' rush-mog-center
curl -s http://127.0.0.1:8000/healthz
curl -s http://127.0.0.1:8000/v1/ready
curl -s http://127.0.0.1:8000/v1/health | python3 -m json.tool
docker exec -it rush-mog-center nvidia-smi
```

**从 Edge 侧验证**

```bash
# 在 Edge/Pi 上执行
curl -s -o /dev/null -w 'health=%{http_code}\n' http://${CENTER_SERVER_IP}:8000/v1/health
curl -s http://127.0.0.1/api/center | python3 -m json.tool
```

或者从 WSL/开发机：

```bash
curl -s http://${EDGE_SERVER_IP}/api/center | python3 -m json.tool
```

### 4.3 健康语义

| 端点 | 200 含义 | 非 200/异常含义 |
|---|---|---|
| `/healthz` | 进程存活 | 进程未起/端口不通 |
| `/v1/ready` | 模型已加载 | 懒加载未完成/加载失败/显存不足 |
| `/v1/health` | 服务信息 | `status=degraded` 看 `model.error` |
| `/v1/model` | 模型详情 | 404/503 看服务日志 |
| `/v1/handshake` | 握手状态 | `connected=false` 看 `last_error` |
| Edge `/api/center` | 已收到 Center 握手 | 404=尚未握手或 Edge 未启动 |

---

## 5. 故障排查

### 5.1 Windows

| 现象 | 原因/处理 |
|---|---|
| 任务 `Ready`，8000 不监听 | `center_server.log` 的 `ERROR 启动失败`；多为 env 文件缺失/未填，见快速开始 D |
| 任务跑约 10 分钟后被结束 | 旧任务 `StopOnIdleEnd=true`；重跑 `install_windows.ps1` 刷新任务设置 |
| 计划任务 `Running`，8000 不监听 | `stderr.log`；Python 启动即退出/端口占用/配置错误；`stop_center.ps1` 后重启 |
| 启动后一直 503 | 模型加载需要 2–3 分钟；看 `stderr.log` 的 `SmolVLA loaded`/`auto warmup done` |
| `CUDA out of memory` | `float16`；关闭其他 GPU 程序；必要时 `CENTER_SERVER_DEVICE=cpu` 仅联调 |
| Edge `/api/center` 404 | 检查 `/v1/handshake` 的 `connected`/`last_error`/`target`、Edge 80 端口、防火墙 |
| 握手 `WinError 10051` | 网络瞬时不可达；偶发忽略，持续检查 IP/路由/网段 |
| `pip install` 编码错误 | `$env:PYTHONUTF8="1"` |
| 下载模型超时 | `HF_ENDPOINT=https://hf-mirror.com`；或手动拷贝权重 |
| 通用 checkpoint 不能控车 | 属正常；改用本车微调 checkpoint 并设置动作空间 |

### 5.2 Linux Docker

| 现象 | 原因/处理 |
|---|---|
| `could not select device driver "" with capabilities: [[gpu]]` | 未装 NVIDIA Container Toolkit，或 Docker 未重启 |
| `no known GPU vendor found` | CDI/Container Toolkit 未配置；`nvidia-ctk runtime configure --runtime=docker` |
| 容器 running 但 `/v1/ready` 503 | 模型未挂载/路径错/显存不足；看 `/v1/health.model.error` 和 `docker logs` |
| `container name already in use` | 之前起过同名容器：`docker rm -f rush-mog-center rush-mog-center-stub` |
| 端口映射了但本机 curl 拒绝 | stub 的 `config.stub.yaml` 监听 127.0.0.1；compose 已用 `CENTER_SERVER_HOST=0.0.0.0` 覆盖 |
| Docker 容器握手到 127.0.0.1 | 容器网络隔离；`.env` 的 `EDGE_SERVER_IP` 用 Pi 局域网 IP |
| 重启后容器不见了 | 用了 `--rm` 或 `compose down`；WSL 未自动启动；见 §3.8 |
| GPU 镜像太大/构建慢 | 先用 stub 联调；GPU 依赖单独做 base 镜像/离线 save-load |
| `docker build` 卡 pip | `--build-arg PIP_INDEX_URL=<国内镜像>` 或配置代理 |

### 5.3 通用

| 现象 | 原因/处理 |
|---|---|
| `/v1/infer` 422 `未知相机名: front` | Center `image_aliases` 加 `front: camera1`，或请求改相机名 |
| 动作全 0/不动 | `action.mode=raw` 或未微调策略；先确认 `/v1/infer` 的 `base_cmd` |
| Edge 仍走规则桩 | Edge `vla_engine.backend=auto/remote`、`discovery_url` 与 Edge Web 端口一致 |
| Center 与 Edge 时间不一致 | Windows `w32tm /resync`；Pi `timedatectl`；日志对时用 |
| 8000 被占用 | Windows：`Get-NetTCPConnection -LocalPort 8000`；Linux：`ss -ltnp \| grep :8000` |

---

## 6. 命令速查

### 6.1 Windows

```powershell
cd F:\CODE\rush-mog\software\center_server

# 状态
Get-ScheduledTask -TaskName rush-mog-center | Select TaskName, State
(Get-ScheduledTask -TaskName rush-mog-center).Settings.IdleSettings.StopOnIdleEnd  # 应为 False
Get-NetTCPConnection -State Listen -LocalPort 8000

# 拓扑 env
Get-Content C:\ProgramData\rush-mog-center\rush-mog.env
Select-String -Path C:\ProgramData\rush-mog-center\stderr.log -Pattern 'network env:'

# Edge 是否已收到 CENTER 握手
Invoke-RestMethod http://192.168.3.26/api/center | ConvertTo-Json -Depth 4

# 启动/停止/重启
Start-ScheduledTask -TaskName rush-mog-center
Stop-ScheduledTask -TaskName rush-mog-center
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\stop_center.ps1

# 日志
Get-Content C:\ProgramData\rush-mog-center\stderr.log -Tail 80 -Encoding UTF8
Get-Content C:\ProgramData\rush-mog-center\stderr.log -Tail 80 -Wait -Encoding UTF8

# 模型/健康
Invoke-RestMethod http://127.0.0.1:8000/v1/health  | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:8000/v1/model   | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:8000/v1/params  | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:8000/v1/handshake | ConvertTo-Json -Depth 6

# GPU
nvidia-smi
nvidia-smi --query-gpu=name,memory.total,memory.used,utilization.gpu,temperature.gpu --format=csv
nvidia-smi -l 1
Get-Process -Id (Get-Content C:\ProgramData\rush-mog-center\center.pid) |
    Select-Object Id, ProcessName, CPU, WorkingSet
```

### 6.2 Linux Docker

```bash
cd software/center_server

# CPU/stub
docker compose -f deploy/docker-compose.stub.yml up -d --build
docker compose -f deploy/docker-compose.stub.yml logs -f center
docker compose -f deploy/docker-compose.stub.yml down

# GPU 生产
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml up -d --build
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml ps
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml logs -f --tail=100 center
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml restart center
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml stop center
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.gpu.yml down

# 容器内 GPU / 模型
docker exec -it rush-mog-center nvidia-smi
docker exec -it rush-mog-center python -c \
  "import torch; print(torch.cuda.is_available(), torch.cuda.get_device_name(0))"
docker stats rush-mog-center
docker inspect --format '{{.State.Health.Status}}' rush-mog-center
```

### 6.3 HTTP API

```bash
# Linux/WSL 本机（Windows 本机用 §6.1 的 Invoke-RestMethod）
curl -s http://127.0.0.1:8000/healthz
curl -s http://127.0.0.1:8000/v1/ready
curl -s http://127.0.0.1:8000/v1/health  | python3 -m json.tool
curl -s http://127.0.0.1:8000/v1/model   | python3 -m json.tool
curl -s http://127.0.0.1:8000/v1/params  | python3 -m json.tool
curl -s http://127.0.0.1:8000/v1/handshake | python3 -m json.tool

# Edge 侧
curl -s http://${EDGE_SERVER_IP}/api/center | python3 -m json.tool
curl -s -o /dev/null -w '%{http_code}\n' http://${CENTER_SERVER_IP}:8000/v1/health
```

---

## 7. 附录

### 附录 A：现场路径与端口

| 项目 | Windows 本现场 | Linux Docker |
|---|---|---|
| 代码 | `F:\CODE\rush-mog\software\center_server` | 仓库 `software/center_server` |
| 配置 | `...\config.yaml` | 挂载为 `/app/config.yaml` |
| 模型 | `F:\CODE\rush-mog\models\smolvla_base` | `/models/smolvla_base`（只读挂载） |
| 日志 | `C:\ProgramData\rush-mog-center\*.log` | `docker compose ... logs` |
| PID | `C:\ProgramData\rush-mog-center\center.pid` | `docker inspect` |
| 监听 | `0.0.0.0:8000` | `0.0.0.0:8000` → 宿主 `CENTER_PORT` |
| 握手目标 | `http://${EDGE_SERVER_IP}:${EDGE_SERVER_HTTP_PORT}` | `.env` 的 `EDGE_SERVER_IP` |

### 附录 B：Linux 裸机 venv + systemd（可选）

不使用 Docker 的 Linux GPU 工作站可以这样部署：

```bash
# 0) 安装前配置拓扑（EDGE_SERVER_IP/CENTER_SERVER_IP，必填）
sudo install -D -m 600 software/tools/rush-mog.env.example /etc/rush-mog-center/rush-mog.env
sudoedit /etc/rush-mog-center/rush-mog.env

# 1) 安装到固定目录
sudo mkdir -p /opt/rush-mog-center /var/lib/rush-mog-center
sudo rsync -a --exclude '.venv' --exclude '__pycache__' \
    software/center_server/ /opt/rush-mog-center/
cd /opt/rush-mog-center

# 2) venv 与依赖（GPU 主机按 pytorch.org 选择 CUDA 版本）
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pip install -r requirements-vla.txt

# 3) 配置
sudo cp deploy/center.env.example /etc/rush-mog/center.env
sudo chmod 600 /etc/rush-mog/center.env
python -m center_server --config config.yaml --check

# 4) 安装 systemd
sudo useradd -r -m -d /var/lib/rush-mog-center center || true
sudo chown -R center:center /var/lib/rush-mog-center
sudo cp deploy/rush-mog-center.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rush-mog-center
journalctl -u rush-mog-center -f
```

验证：

```bash
curl -s http://127.0.0.1:8000/v1/health | python3 -m json.tool
curl -s http://127.0.0.1:8000/v1/handshake | python3 -m json.tool
curl -s http://${EDGE_SERVER_IP}/api/center | python3 -m json.tool
```

### 附录 C：握手报文

Center → Edge：`POST http://<edge>/api/center/handshake`，
`Content-Type: application/json`：

```json
{
  "module": "center",
  "name": "SmolVLA Center Server",
  "version": "0.2.0",
  "status": "ok",
  "summary": "ready=True backend=smolvla device=cuda",
  "ip": "${CENTER_SERVER_IP}",
  "port": 8000,
  "scheme": "http",
  "health_port": 8000,
  "health_path": "/v1/health",
  "params_port": 8000,
  "params_path": "/v1/params",
  "infer_port": 8000,
  "infer_path": "/v1/infer",
  "params_json": "{\"action.mode\":\"hybrid\"}",
  "meta_json": "{\"protocol\":\"http-json-v1\",\"model\":{\"backend\":\"smolvla\"}}",
  "handshake": "startup",
  "timestamp": "2026-11-29T12:30:00+00:00"
}
```

Edge 响应：

```json
{
  "ok": true,
  "module": "center",
  "ip": "${CENTER_SERVER_IP}",
  "port": 8000,
  "health_url": "http://${CENTER_SERVER_IP}:8000/v1/health",
  "params_url": "http://${CENTER_SERVER_IP}:8000/v1/params",
  "infer_url": "http://${CENTER_SERVER_IP}:8000/v1/infer",
  "message": "CENTER 握手成功，地址已记录"
}
```

- `handshake`：`startup` / `heartbeat` / `manual`；
- 兼容旧路径：`handshake.path=/api/modules/report`；
- Edge 只接受内网/本机地址，公网 IP 会被拒绝。

### 附录 D：相关文档

- Center 设计与 API：[../README.md](../README.md)
- Windows 脚本说明：[windows/README.md](windows/README.md)
- Edge 部署：[../../edge_server/README.md](../../edge_server/README.md)
- Edge 健康检查：[../../edge_server/docs/HEALTHCHECK.md](../../edge_server/docs/HEALTHCHECK.md)
- OpenAPI：[../../api.yaml](../../api.yaml)
