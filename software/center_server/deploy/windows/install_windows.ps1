# Rush-MOG Center Server —— Windows 一次性安装/更新
#
# 安装前先分配 IP 并配置环境变量文件（默认 C:\ProgramData\rush-mog-center\rush-mog.env）：
#   首次安装可直接用参数生成 env 文件：
#     ... install_windows.ps1 -EdgeIp 192.168.3.26 -CenterIp 192.168.3.25
#   或手工复制模板后编辑：
#     copy ..\..\tools\rush-mog.env.example C:\ProgramData\rush-mog-center\rush-mog.env
#     notepad C:\ProgramData\rush-mog-center\rush-mog.env
#
# 需要管理员 PowerShell（防火墙 + 开机任务）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File deploy\windows\install_windows.ps1
#
# 参数：
#   -EnvFile         环境变量文件（默认 C:\ProgramData\rush-mog-center\rush-mog.env）
#   -EdgeIp          首次安装且 env 文件不存在时，自动写入 EDGE_SERVER_IP
#   -CenterIp        首次安装且 env 文件不存在时，自动写入 CENTER_SERVER_IP
#   -EdgeHttpPort    自动生成 env 时写入 EDGE_SERVER_HTTP_PORT（默认 80）
#   -CenterPort      自动生成 env 时写入 CENTER_SERVER_PORT（默认 8000）
#   -SkipVenv        跳过 venv/基础依赖安装
#   -SkipFirewall    不创建 Center 端口防火墙规则
#   -SkipTask        不注册开机任务
#   -NoStart         注册后不立即启动
param(
    [string]$EnvFile = "C:\ProgramData\rush-mog-center\rush-mog.env",
    [string]$EdgeIp = "",
    [string]$CenterIp = "",
    [int]$EdgeHttpPort = 80,
    [int]$CenterPort = 8000,
    [switch]$SkipVenv,
    [switch]$SkipFirewall,
    [switch]$SkipTask,
    [switch]$NoStart
)

$ErrorActionPreference = "Stop"
$EnvFile = [System.IO.Path]::GetFullPath($EnvFile)
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$RepoRoot = (Resolve-Path (Join-Path $Root "..\..")).Path
$venv = Join-Path $Root ".venv"
$vpy = Join-Path $venv "Scripts\python.exe"
$taskName = "rush-mog-center"
$dataDir = "C:\ProgramData\rush-mog-center"

function Assert-Admin {
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator
    )
    if (-not $isAdmin) {
        throw "请用管理员 PowerShell 运行（需要防火墙/开机任务权限）"
    }
}

# 读取 KEY=VALUE 环境变量文件；已存在的进程环境变量优先。
function Import-RushMogEnv {
    param([Parameter(Mandatory = $true)][string]$Path)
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

function Get-RushMogSubnet {
    if ($env:RUSH_MOG_SUBNET) { return $env:RUSH_MOG_SUBNET }
    $parts = $env:EDGE_SERVER_IP.Split(".")
    if ($parts.Count -eq 4) {
        return "$($parts[0]).$($parts[1]).$($parts[2]).0/24"
    }
    return $env:EDGE_SERVER_IP
}

Assert-Admin
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

# ---- 1) 安装前必须先有拓扑环境变量 ----
if (-not (Test-Path $EnvFile)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $EnvFile) | Out-Null
    if ($EdgeIp -and $CenterIp) {
        $octets = $EdgeIp.Split(".")
        $subnet = if ($octets.Count -eq 4) {
            "$($octets[0]).$($octets[1]).$($octets[2]).0/24"
        } else {
            $EdgeIp
        }
        $lines = @(
            "# Rush-MOG 统一网络环境变量（install_windows.ps1 自动生成）",
            "# 修改 IP/端口后重启计划任务：Stop-ScheduledTask rush-mog-center；Start-ScheduledTask rush-mog-center",
            "EDGE_SERVER_IP=$EdgeIp",
            "EDGE_SERVER_HTTP_PORT=$EdgeHttpPort",
            "CENTER_SERVER_IP=$CenterIp",
            "CENTER_SERVER_PORT=$CenterPort",
            "RUSH_MOG_SUBNET=$subnet"
        )
        Set-Content -LiteralPath $EnvFile -Value $lines -Encoding UTF8
        Write-Output "== 已生成环境变量文件: $EnvFile"
    } else {
        $example = Join-Path $RepoRoot "software\tools\rush-mog.env.example"
        if (Test-Path $example) {
            Copy-Item $example $EnvFile
        }
        throw "缺少环境变量文件: $EnvFile（已生成模板）。请填写 EDGE_SERVER_IP / CENTER_SERVER_IP，或首次安装时加 -EdgeIp <edge-ip> -CenterIp <center-ip> 自动生成。"
    }
} elseif ($EdgeIp -or $CenterIp) {
    Write-Output "== 已存在 $EnvFile，忽略 -EdgeIp/-CenterIp；改 IP 请直接编辑该文件后重启任务"
}
Import-RushMogEnv -Path $EnvFile
if (-not $env:EDGE_SERVER_IP) {
    throw "环境变量 EDGE_SERVER_IP 未配置（$EnvFile）；请填写 Edge Server IP 后重试"
}
if (-not $env:CENTER_SERVER_IP) {
    throw "环境变量 CENTER_SERVER_IP 未配置（$EnvFile）；请填写 Center Server IP 后重试"
}
# 开机任务由 SYSTEM 运行，把 env 文件路径固化为机器级变量，start_center.ps1 会读取。
[Environment]::SetEnvironmentVariable("RUSH_MOG_ENV_FILE", $EnvFile, "Machine")
$env:RUSH_MOG_ENV_FILE = $EnvFile

$edgePort = if ($env:EDGE_SERVER_HTTP_PORT) { $env:EDGE_SERVER_HTTP_PORT } else { "80" }
$centerPort = if ($env:CENTER_SERVER_PORT) { [int]$env:CENTER_SERVER_PORT } else { 8000 }
$allowSubnet = Get-RushMogSubnet
$ruleName = "Rush-MOG Center Server ($centerPort)"

Write-Output "== 拓扑: Edge=$($env:EDGE_SERVER_IP):$edgePort, Center=$($env:CENTER_SERVER_IP):$centerPort, 子网=$allowSubnet"

if (-not $SkipVenv) {
    if (-not (Test-Path $vpy)) {
        $py310 = & py -3.10 -c "import sys; print(sys.executable)" 2>$null
        if (-not $py310) { throw "未找到 Python 3.10（py -3.10）" }
        Write-Output "== 创建 venv: $venv"
        & $py310 -m venv $venv
    }
    # Windows 中文 locale 下 pip 读 UTF-8 requirements 需要 PYTHONUTF8
    $env:PYTHONUTF8 = "1"
    $env:PYTHONIOENCODING = "utf-8"
    Write-Output "== 安装基础依赖"
    & $vpy -m pip install --disable-pip-version-check -r (Join-Path $Root "requirements.txt")
}

if (-not $SkipFirewall) {
    Write-Output "== 防火墙: 允许 $allowSubnet -> TCP $centerPort"
    Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue |
        Remove-NetFirewallRule -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName $ruleName `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort $centerPort `
        -RemoteAddress $allowSubnet -Profile Any | Out-Null
}

if (-not $SkipTask) {
    Write-Output "== 注册开机任务: $taskName"
    $action = New-ScheduledTaskAction -Execute "powershell.exe" `
        -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSScriptRoot\start_center.ps1`""
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -DontStopOnIdleEnd -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 `
        -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
        -Principal $principal -Settings $settings -Force `
        -Description "Rush-MOG Center Server (SmolVLA HTTP inference + Edge handshake)" | Out-Null
    if (-not $NoStart) {
        Start-ScheduledTask -TaskName $taskName
    }
}

Write-Output "== 完成"
Write-Output "环境:  $EnvFile"
Write-Output "状态:  Get-ScheduledTask -TaskName $taskName | Select TaskName,State"
Write-Output "日志:  Get-Content $dataDir\stderr.log -Tail 50"
Write-Output "停止:  powershell -File deploy\windows\stop_center.ps1"
