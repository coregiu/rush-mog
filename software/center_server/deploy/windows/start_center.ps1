# Rush-MOG Center Server —— Windows 启动脚本（Task Scheduler 调用）
#
# 由 install_windows.ps1 注册为开机任务（SYSTEM）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\start_center.ps1
#
# 拓扑（Edge/Center IP）来自安装前配置的环境变量文件：
#   C:\ProgramData\rush-mog-center\rush-mog.env
# 也可用 RUSH_MOG_ENV_FILE 指定其他路径。进程里已存在的同名环境变量优先。
#
# 手工调试也可直接运行本脚本（前台日志见 C:\ProgramData\rush-mog-center\）。
$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$RepoRoot = (Resolve-Path (Join-Path $Root "..\..")).Path
$DataDir = "C:\ProgramData\rush-mog-center"
$WrapperLog = Join-Path $DataDir "center_server.log"
$Python = Join-Path $Root ".venv\Scripts\python.exe"
$ModelsDir = Join-Path $RepoRoot "models"

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

function Write-WrapperLog {
    param([string]$Message)
    "[$(Get-Date -Format o)] $Message" | Out-File -Append -Encoding utf8 $WrapperLog
}

function Get-RushMogEnvFile {
    if ($env:RUSH_MOG_ENV_FILE) { return $env:RUSH_MOG_ENV_FILE }
    return "C:\ProgramData\rush-mog-center\rush-mog.env"
}

# 读取 KEY=VALUE 环境变量文件；已存在的进程环境变量优先（不被文件覆盖）。
function Import-RushMogEnv {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path $Path)) {
        throw "未找到环境变量文件: $Path；请先按 software/tools/rush-mog.env.example 配置"
    }
    Get-Content -LiteralPath $Path -Encoding UTF8 | ForEach-Object {
        $line = $_.Trim()
        if (-not $line -or $line.StartsWith("#")) { return }
        if ($line.StartsWith("export ")) { $line = $line.Substring(7).Trim() }
        $index = $line.IndexOf("=")
        if ($index -lt 1) { return }
        $name = $line.Substring(0, $index).Trim()
        $value = $line.Substring($index + 1).Trim()
        if ($value.Length -ge 2 -and
            (($value.StartsWith('"') -and $value.EndsWith('"')) -or
             ($value.StartsWith("'") -and $value.EndsWith("'")))) {
            $value = $value.Substring(1, $value.Length - 2)
        }
        if ($name -and [string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($name))) {
            Set-Item -Path "Env:$name" -Value $value
        }
    }
}

$EnvFile = [System.IO.Path]::GetFullPath((Get-RushMogEnvFile))

try {
    Import-RushMogEnv -Path $EnvFile
    if (-not $env:EDGE_SERVER_IP) {
        throw "环境变量 EDGE_SERVER_IP 未配置（$EnvFile）；Edge Server IP 必须在安装前分配"
    }
    if (-not $env:CENTER_SERVER_IP) {
        throw "环境变量 CENTER_SERVER_IP 未配置（$EnvFile）；Center Server IP 必须在安装前分配"
    }
    if (-not (Test-Path $Python)) {
        throw "未找到虚拟环境: $Python；请先执行 deploy/windows/install_windows.ps1"
    }
} catch {
    Write-WrapperLog "ERROR 启动失败: $($_.Exception.Message)"
    throw
}

Write-WrapperLog "env: file=$EnvFile EDGE=$($env:EDGE_SERVER_IP):$($env:EDGE_SERVER_HTTP_PORT) CENTER=$($env:CENTER_SERVER_IP):$($env:CENTER_SERVER_PORT)"
New-Item -ItemType Directory -Force -Path (Join-Path $DataDir "hf-cache") | Out-Null

$env:PYTHONUTF8 = "1"
$env:PYTHONIOENCODING = "utf-8"
# 以下是本机默认值：env 文件里显式配置的同名变量优先，不会被覆盖。
# Hugging Face 国内镜像；模型已下载后可把 HF_HUB_OFFLINE 设为 1
if (-not $env:HF_ENDPOINT) { $env:HF_ENDPOINT = "https://hf-mirror.com" }
if (-not $env:HF_HOME) { $env:HF_HOME = Join-Path $DataDir "hf-cache" }
if (-not $env:CENTER_SERVER_CONFIG) { $env:CENTER_SERVER_CONFIG = Join-Path $Root "config.yaml" }
# edge_url / public_host 不在这里写死：center_server 从 EDGE_SERVER_IP /
# EDGE_SERVER_HTTP_PORT / CENTER_SERVER_IP 自动拼装。
if (-not $env:CENTER_SERVER_MODEL_PATH) { $env:CENTER_SERVER_MODEL_PATH = Join-Path $ModelsDir "smolvla_base" }
if (-not $env:CENTER_SERVER_DEVICE) { $env:CENTER_SERVER_DEVICE = "cuda" }
if (-not $env:CENTER_SERVER_DTYPE) { $env:CENTER_SERVER_DTYPE = "float16" }

$stdout = Join-Path $DataDir "stdout.log"
$stderr = Join-Path $DataDir "stderr.log"
$pidFile = Join-Path $DataDir "center.pid"

Write-WrapperLog "starting: $Python -m center_server --config $($env:CENTER_SERVER_CONFIG)"

$process = Start-Process -FilePath $Python `
    -ArgumentList @("-m", "center_server", "--config", $env:CENTER_SERVER_CONFIG) `
    -WorkingDirectory $Root `
    -PassThru -NoNewWindow `
    -RedirectStandardOutput $stdout `
    -RedirectStandardError $stderr

$process.Id | Set-Content -Encoding ascii $pidFile
Write-WrapperLog "pid=$($process.Id)"
$process.WaitForExit()
Write-WrapperLog "exited code=$($process.ExitCode)"
Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
