# Windows Center Server 部署说明

> 本目录脚本用于把 Center Server 以 **Windows 开机任务** 方式常驻运行。
> 完整部署、日常运维、升级回滚见 [`../DEPLOY.md`](../DEPLOY.md)。

## 安装前：配置网络环境变量

现场 IP 不再写进脚本/`config.yaml`。首次安装推荐直接用参数生成：

```powershell
# 管理员 PowerShell，仓库根目录
cd F:\CODE\rush-mog\software\center_server
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\install_windows.ps1 `
  -EdgeIp 192.168.3.26 -CenterIp 192.168.3.25
```

`-EdgeIp` 是树莓派固定 IP，`-CenterIp` 是本机固定 IP。脚本会生成
`C:\ProgramData\rush-mog-center\rush-mog.env`：

```ini
EDGE_SERVER_IP=192.168.3.26
EDGE_SERVER_HTTP_PORT=80
CENTER_SERVER_IP=192.168.3.25
CENTER_SERVER_PORT=8000
RUSH_MOG_SUBNET=192.168.3.0/24
```

也可以手工复制模板后编辑：

```powershell
New-Item -ItemType Directory -Force "C:\ProgramData\rush-mog-center" | Out-Null
Copy-Item software\tools\rush-mog.env.example "C:\ProgramData\rush-mog-center\rush-mog.env"
notepad "C:\ProgramData\rush-mog-center\rush-mog.env"
```

`install_windows.ps1` 会校验这两个 IP；缺失会拒绝安装。`start_center.ps1`
每次启动都会重新读取该文件（也可用 `RUSH_MOG_ENV_FILE` 指定其他路径），
读取失败会写入 `C:\ProgramData\rush-mog-center\center_server.log`。

> 任务注册使用 `-DontStopOnIdleEnd`，不会因为电脑空闲 10 分钟被结束。
> 旧任务若出现“跑一会儿就停”，重跑一次 `install_windows.ps1` 即可刷新设置。

## 文件

| 文件 | 作用 |
|---|---|
| `install_windows.ps1` | 一次性安装：venv + 基础依赖 + 防火墙 + 开机任务（需管理员） |
| `install_vla.ps1` | 安装 torch 2.6.0+cu124 / torchvision / lerobot[smolvla]；`-Cpu` 只装 CPU 版 |
| `download_model.ps1` | 从 hf-mirror.com 下载 `lerobot/smolvla_base` 到 `models\` |
| `start_center.ps1` | 任务实际执行的启动脚本（设置环境变量/日志/PID） |
| `stop_center.ps1` | 停止 Center Server（PID + 命令行兜底） |

## 快速命令

```powershell
# 管理员 PowerShell，仓库根目录
cd F:\CODE\rush-mog\software\center_server

# 1) venv + 基础依赖 + 防火墙 + 开机任务 + 立即启动
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\install_windows.ps1

# 2) 真实模型依赖（约 2.5GB；curl 断点续传到 <repo>\wheels 后本地安装）
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\install_vla.ps1
# 无 GPU / 显存不足：
# powershell ... -File deploy\windows\install_vla.ps1 -Cpu

# 3) 下载权重（走 hf-mirror；基座 SmolVLM2 在首次 warmup 时自动下载约 2GB）
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\download_model.ps1

# 4) 重启服务使新依赖/模型生效
Stop-ScheduledTask -TaskName rush-mog-center
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\stop_center.ps1
Start-ScheduledTask -TaskName rush-mog-center

# 5) 预热：服务启动后会自动后台调用一次 /v1/warmup（model.warmup_on_start，
#    默认 true），一般无需手动；首次会下载基座 SmolVLM2，可能数分钟。
#    想立即确认/排障时再手动调：
Invoke-RestMethod -Method Post http://127.0.0.1:8000/v1/warmup
```

## 运行位置与日志

| 项目 | 路径 |
|---|---|
| 代码/venv | `F:\CODE\rush-mog\software\center_server` / `.venv` |
| 拓扑环境变量 | `C:\ProgramData\rush-mog-center\rush-mog.env` |
| 配置 | `config.yaml`（`CENTER_SERVER_CONFIG`） |
| 模型 | `F:\CODE\rush-mog\models\smolvla_base` |
| HF 缓存 | `C:\ProgramData\rush-mog-center\hf-cache` |
| 应用日志 | `C:\ProgramData\rush-mog-center\stderr.log` |
| 包装脚本日志 | `C:\ProgramData\rush-mog-center\center_server.log` |
| PID | `C:\ProgramData\rush-mog-center\center.pid` |

## 说明

- 任务以 `SYSTEM` 身份开机启动，不依赖用户登录；`F:` 为本地固定磁盘。
- 任务设置 `-DontStopOnIdleEnd`，不会因电脑空闲被结束；`RestartCount=3`
  在异常退出时自动重试。
- 防火墙只放行 `RUSH_MOG_SUBNET`（默认由 `EDGE_SERVER_IP` 推导 `/24`）访问
  `CENTER_SERVER_PORT`（默认 8000）；其他网段默认拒绝。
- 更新 IP/端口改 `C:\ProgramData\rush-mog-center\rush-mog.env` 后重启任务。
  模型/设备等本机参数也可写进该 env 文件（`CENTER_SERVER_MODEL_PATH` /
  `CENTER_SERVER_DEVICE` / `CENTER_SERVER_DTYPE`）；`start_center.ps1` 只在
  未设置时填默认值。写 `config.yaml` 也可以，但同名环境变量会覆盖 YAML。
- 卸载：`Unregister-ScheduledTask -TaskName rush-mog-center -Confirm:$false`，
  并删除防火墙规则 `Rush-MOG Center Server (<port>)`。
