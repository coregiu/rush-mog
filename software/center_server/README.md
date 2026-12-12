# Center Server — SmolVLA HTTP 推理服务（设计 / API / 接入）

> 版本：0.2.0
> 运行环境：Python 3.10+；真实模型建议 NVIDIA GPU（CPU 可跑但延迟高）
> 接口：HTTP/JSON，`POST /v1/infer`、`GET/POST /v1/params`、`GET/POST /v1/handshake`
> 部署与运维：见 [`deploy/DEPLOY.md`](deploy/DEPLOY.md)（Windows 计划任务 / Linux Docker）
> 机载 ROS：[`software/edge_server`](../edge_server/README.md)
>
> **网络拓扑**：部署前把 `EDGE_SERVER_IP` / `CENTER_SERVER_IP` 和端口写入
> 系统级 env 文件（Linux `/etc/rush-mog-center/rush-mog.env`，Windows
> `C:\ProgramData\rush-mog-center\rush-mog.env`；模板
> [`software/tools/rush-mog.env.example`](../tools/rush-mog.env.example)）。
> `center_server` 启动时自动加载，并用 `EDGE_SERVER_IP + EDGE_SERVER_HTTP_PORT`
> 拼出握手目标；代码/YAML 不写死现场 IP。

本目录是 Rush-MOG 架构中的**中心推理模块**。机载 ROS（树莓派 4B/5 或 Jetson
Orin Nano）负责相机/激光/里程计采集与底盘安全控制；中心服务器加载 SmolVLA，
把语言指令 + 多路图像 + 本体状态推理成动作块（action chunk），再通过 HTTP
返回给 ROS。

启动后本服务会主动向 **Edge Server 发送握手**（默认每 10s 心跳），上报本机
IP、推理端口和模型能力；Edge 记录后，机载 `vla_inference_node` 通过
`GET /api/center` 自动发现并调用本服务，不需要手工维护 IP。

> 本服务**不直接控制 STM32**。动作必须先经过 ROS 的 `velocity_mux_node`、
> `safety_manager_node` 和 `base_bridge_node`，否则绕过急停/避障会有安全风险。

---

## 0. 范围与状态

| 项目 | 状态 |
|---|---|
| 代码 | `software/center_server`（纯 Python，标准库 HTTP） |
| 推理后端 | SmolVLA（LeRobot）+ `stub` 联调后端 |
| 接口 | HTTP/JSON：`/v1/infer`、`/v1/health`、`/v1/model`、`/v1/params`、`/v1/reset`、`/v1/warmup`、`/v1/handshake` |
| 发现 | 启动向 Edge `POST /api/center/handshake`，心跳续约；机载经 `GET /api/center` 发现 |
| 测试 | `pytest tests -q`：57 passed（无 GPU/torch） |
| 真实权重 | 不随仓库分发；默认 `lerobot/smolvla_base` 或本地微调 checkpoint |
| 实车验证 | 未做硬件在环；需联调相机、Wi-Fi、GPU 延迟 |

本文覆盖**中心推理服务**的设计、HTTP 契约、配置和 ROS 接入；机载 ROS 的
SLAM/导航/速度仲裁在 `software/edge_server` 中，部署/运维见
[`deploy/DEPLOY.md`](deploy/DEPLOY.md)。

---

## 1. 设计目标与系统位置

### 1.1 设计目标

1. **职责单一**：只做“多模态输入 → SmolVLA 动作块 → 底盘/机械臂语义映射”，
   不直接发布 `/cmd_vel`、不直接操作串口。
2. **协议稳定**：HTTP/JSON 字段固定，ROS 侧可独立升级；错误码可区分
   “请求错误 / 模型未就绪 / 推理失败”。
3. **可降级**：模型/GPU/torch 不可用时返回 503，绝不伪造动作；规则桩仍由
   机载 ROS 保留，作为网络或模型故障时的降级路径。
4. **可测试**：HTTP 路由与业务层解耦，模型层可替换为 `stub`，CI 不需要 GPU。
5. **可移植**：基础服务只依赖 `numpy`/`Pillow`/`PyYAML`；`torch`/`lerobot`
   仅在真实后端加载时导入。
6. **安全边界清晰**：服务端只做速度限幅；急停、避障、仲裁、看门狗必须在
   机载 ROS/STM32 完成。

非目标：

- 不做 SLAM/建图/导航/目标检测（在 `software/edge_server`）；
- 不做多机器人调度、模型热切换、训练；
- 不做 TLS 终止（交给反向代理）。

### 1.2 在系统中的位置

```text
┌──────────────────────────────┐
│ 训练/模型准备（可选）          │
│ LeRobot + Rush-MOG 演示数据    │
│ -> checkpoint (HF / 本地)      │
└──────────────┬───────────────┘
               │ copy / download
┌──────────────▼───────────────┐        HTTP/JSON        ┌──────────────────────────────┐
│ Center Server（GPU/PC）       │  POST /v1/infer         │ 车载 ROS2（Pi 4B/5 / Orin）   │
│ stdlib HTTP + SmolVLA policy  │ ──────────────────────► │ camera / scan / odom / arm   │
│ processors + action mapper    │ ◄────────────────────── │ vla_inference_node           │
│ /v1/health /v1/model         │   actions / base_cmd    │ safety / velocity_mux / base │
│                               │ ◄── 启动握手/心跳 ───── │ Edge Server（Pi，80 端口）    │
└──────────────────────────────┘   {ip,port,infer_url}   └──────────────┬───────────────┘
                                                                        │ UART
                                                               ┌────────▼────────┐
                                                               │ STM32 + 底盘     │
                                                               └─────────────────┘
```

部署形态（代码相同，只改 `server.host` 和 ROS 侧 URL）：

| 形态 | 推理位置 | 说明 |
|---|---|---|
| A | 局域网 GPU 主机 | 推荐；ROS 只发图像/状态，收动作块 |
| B | Orin Nano 本机 | 无网络依赖，但 GPU 资源与 ROS 竞争 |
| C | CPU 主机 | 仅演示/低速；延迟可能不可接受 |

具体部署步骤、路径和排障见 [`deploy/DEPLOY.md`](deploy/DEPLOY.md)。

---

## 2. 架构与模块

### 2.1 目录

```text
software/center_server/
├── center_server/
│   ├── action_mapper.py     # SmolVLA 动作 -> [vx, vy, wz] / 机械臂关节
│   ├── config.py            # YAML 配置加载/校验
│   ├── engine.py            # SmolVLA 加载 + 推理 + stub 后端
│   ├── errors.py            # 统一错误码
│   ├── handshake.py         # 启动/心跳握手 -> Edge Server 注册表
│   ├── http_api.py          # 路由（纯函数，便于单测）
│   ├── images.py            # base64/data URI -> float32 CHW
│   ├── server.py            # ThreadingHTTPServer + CLI
│   ├── service.py           # 校验/推理/响应组装
│   └── clients/http_client.py  # 给 ROS/调试脚本用的轻量客户端
├── deploy/
│   ├── DEPLOY.md            # 部署与运维手册（Windows / Linux Docker）
│   ├── Dockerfile
│   ├── docker-compose*.yml
│   ├── center.env.example
│   ├── rush-mog-center.service
│   └── windows/             # Windows 安装/启动/停止/装 VLA/下模型
├── scripts/                 # download_model.sh / run.sh（Linux）
├── tests/                   # 单元 + HTTP 端到端（不需要 GPU）
├── config.yaml              # 生产配置（smolvla 后端 + Edge 握手）
├── config.stub.yaml         # 联调配置（stub 后端，默认不握手）
├── requirements.txt         # 基础服务依赖
├── requirements-vla.txt     # torch/lerobot 依赖
├── requirements-dev.txt     # pytest 等开发依赖
└── README.md                # 本文：设计 / API / 配置 / 接入
```

### 2.2 模块划分

| 模块 | 职责 | 关键点 |
|---|---|---|
| `config.py` | YAML 加载、默认值合并、环境变量覆盖、校验 | 路径不存在/端口非法/未知 backend 直接失败 |
| `images.py` | base64/data URI/对象 → RGB float32 CHW | 解压炸弹与像素上限；EXIF 旋转 |
| `action_mapper.py` | 动作向量 → `base_cmd`/`arm_cmd` | `raw`/`base_twist`/`hybrid`/`joint`；限幅/取反/死区/关节限位 |
| `engine.py` | SmolVLA 生命周期与推理 | 懒加载、RLock、processor 兼容、`predict_action_chunk`/`select_action` |
| `service.py` | 请求校验、图像/状态补齐、响应组装 | 先加载模型确定 schema，再校验图像键/state 维度 |
| `http_api.py` | 路由、鉴权、CORS、JSON/大小限制 | 纯函数 `dispatch()`，便于单测 |
| `handshake.py` | 启动/心跳握手 → Edge 注册表 | 后台线程、指数退避、旁路失败、状态快照 |
| `server.py` | `ThreadingHTTPServer` + CLI/信号 | 每请求独立线程；引擎串行 |
| `clients/http_client.py` | ROS/调试客户端 | 标准库 urllib；图像自动编码 |

### 2.3 依赖方向

```text
server -> http_api -> service -> engine -> torch/lerobot
                         └──> action_mapper
                         └──> images
config <- server/http_api/service/engine
errors <- 所有层
```

`engine.py` 不导入 `service`/`http_api`；`http_api.py` 不直接导入 torch。

### 2.4 请求生命周期

```text
HTTP request
  │
  ├─ 1. Content-Length / body 上限
  ├─ 2. JSON 解析、Content-Type 校验
  ├─ 3. API Key 校验（/v1/* 受保护端点）
  │
  ▼
InferenceService.infer
  ├─ 4. instruction 校验（必填、≤512）
  ├─ 5. engine.ensure_loaded()          # 首次加载模型，确定最终 schema
  ├─ 6. 图像解析/别名映射/缺失补齐       # 使用 checkpoint 的 image_keys
  ├─ 7. state 解析 + 补零/截断            # 使用 checkpoint 的 state_dim
  ├─ 8. chunk_size 校验
  ├─ 9. engine.infer()                  # 预处理 -> policy -> 后处理 -> numpy
  ├─ 10. ActionMapper.map() 每步动作     # 第一步写 base_cmd/arm_cmd
  └─ 11. 组装响应（actions/action/...）
```

### 2.5 模型加载状态机

```text
        ┌──────────┐  ensure_loaded  ┌──────────┐  success  ┌────────┐
        │ NOT_LOAD │ ──────────────► │ LOADING  │ ────────► │ LOADED │
        └──────────┘                 └────┬─────┘           └────────┘
                                           │ failure
                                           ▼
                                     ┌──────────┐  reload_interval 后重试
                                     │  ERROR   │ ─────────────────────┐
                                     └──────────┘                      │
                                           └───────────────────────────┘
```

- `ensure_loaded()` 用 `RLock` 串行化，避免并发请求重复加载。
- 加载失败缓存 `error/error_at`；`reload_interval_sec` 内直接 503，避免每个
  请求都触发昂贵的 import/下载/显存分配。
- 预加载 `model.preload=true` 失败**不退出进程**：服务仍可提供 `/health`，
  请求时按间隔重试，便于模型文件晚挂载/网络恢复。
- 默认懒加载时 `/v1/ready` 在首次推理前为 503；使用 readiness 探针的
  编排系统应设 `preload: true`，或改用 `/healthz` 仅做存活检查。

**为什么先加载再校验图像**：不同 checkpoint 的相机键可能不是配置里的
`camera1..3`。`SmolVLAEngine` 加载后会读取 `policy.config.image_features`/
`input_features` 覆盖 `image_keys`，读取 `observation.state` 覆盖
`state_dim`，读取 `chunk_size`/`n_action_steps` 覆盖默认值。因此服务必须在
解析请求图像之前完成加载，否则会按错误 schema 校验。代价是首个非法请求也会
触发模型加载；生产环境可用 `preload: true` 规避。

---

## 3. HTTP API

### 3.1 端点

| 方法 | 路径 | 说明 | 幂等 | 鉴权 |
|---|---|---|---|---|
| GET | `/` | 服务信息与端点列表 | 是 | 否 |
| GET | `/healthz`、`/livez` | 存活探针，恒 200 | 是 | 否 |
| GET | `/readyz`、`/v1/ready` | 就绪探针；模型未加载返回 503 | 是 | 否 |
| GET | `/v1/health` | 详细健康状态（模型/设备/错误） | 是 | 否 |
| GET | `/v1/model` | 模型 schema（相机键、state/action 维度、动作模式） | 是 | 是* |
| GET | `/v1/params` | 动作映射/限幅参数描述 | 是 | 是* |
| POST | `/v1/params` | 运行时修改动作映射/限幅参数 | 否 | 是* |
| POST | `/v1/infer` | 多模态推理 | 否 | 是* |
| POST | `/v1/reset` | 清理策略内部动作队列/回合状态 | 是 | 是* |
| POST | `/v1/warmup` | 空推理预热（会加载模型） | 否 | 是* |
| GET | `/v1/handshake` | 握手状态（目标地址/连接/最近错误） | 是 | 是* |
| POST | `/v1/handshake` | 立即向 Edge Server 重发一次握手 | 否 | 是* |
| OPTIONS | `*` | CORS 预检 | 是 | 否 |

\* 仅当 `server.api_key` 非空时要求鉴权。支持
`Authorization: Bearer <key>` 或 `X-API-Key: <key>`。

`GET /v1/health` 额外返回 `handshake` 段：

```json
{
  "handshake": {
    "enabled": true,
    "target": "http://${edge_server}/api/center/handshake",
    "connected": true,
    "attempts": 3,
    "successes": 3,
    "failures": 0,
    "last_error": "",
    "last_ok_at": "2026-11-15T05:20:10+00:00",
    "last_response": {"ok": true, "ip": "$CENTER_SERVER_IP", "port": 8000,
                      "infer_url": "http://$CENTER_SERVER_IP:8000/v1/infer"}
  }
}
```

### 3.2 设计约定

- JSON 字段使用 `snake_case`；动作/坐标沿用 ROS 习惯。
- 所有错误返回 `{"ok": false, "error": {"code", "message", "details?"}}`，
  并带 `request_id`；HTTP 状态码表达类别。
- 成功的推理响应同时包含原始动作块和**第一步**映射结果，避免 ROS 侧重复
  实现映射逻辑；后续步骤的映射可按需 `return_mapped`。
- 不使用 HTTP chunked 请求；客户端必须带 `Content-Length`（urllib/requests
  默认满足）。
- 无状态：`session_id` 只回显；策略动作队列由 `policy.reset()` 清理，
  不做多 session 隔离。多机器人应多进程部署。

### 3.3 启动握手：`POST /api/center/handshake`（Center → Edge）

Center Server 在 HTTP 端口绑定成功后，由后台线程向 Edge 发送：

```json
{
  "module": "center",
  "name": "SmolVLA Center Server",
  "version": "0.2.0",
  "status": "ok",
  "summary": "ready=True backend=smolvla device=cuda model=lerobot/smolvla_base",
  "ip": "$CENTER_SERVER_IP",
  "port": 8000,
  "scheme": "http",
  "health_port": 8000, "health_path": "/v1/health",
  "params_port": 8000, "params_path": "/v1/params",
  "infer_port": 8000,  "infer_path": "/v1/infer",
  "params_json": "{\"action.mode\":\"hybrid\",\"action.max_linear_x\":0.5}",
  "meta_json": "{\"protocol\":\"http-json-v1\",\"capabilities\":[\"infer\"],\"model\":{\"backend\":\"smolvla\"}}",
  "handshake": "startup",
  "timestamp": "2026-11-15T05:20:00+00:00"
}
```

- Edge 以 **TCP 对端 IP** 为准记录地址，payload 里的 `ip` 仅用于展示；
- 成功后每 `handshake.interval_sec` 发送 `heartbeat`，失败按
  `retry_sec → max_retry_sec` 指数退避（不影响 `/v1/infer`）；
- Edge 重启后下一次 heartbeat 自动重新注册；
- 兼容旧版：`handshake.path` 设为 `/api/modules/report` 即可复用旧上报接口；
- 握手不携带 `server.api_key`；Edge 侧如需鉴权，另配
  `vla_engine.remote.api_key`。

手工触发一次（调试）：

```bash
curl -s -X POST http://127.0.0.1:8000/v1/handshake | python3 -m json.tool
# Edge 侧确认
curl -s http://${edge_server}/api/center | python3 -m json.tool
```

### 3.4 参数：`GET/POST /v1/params`

`GET` 返回可编辑的动作映射/速度限幅参数：

```bash
curl -s http://127.0.0.1:8000/v1/params | python3 -m json.tool
```

```json
{
  "ok": true,
  "module": "center",
  "params": [
    {"key": "action.mode", "label": "动作映射模式", "value": "hybrid",
     "type": "enum", "options": ["raw", "base_twist", "hybrid", "joint"],
     "group": "动作映射", "editable": true},
    {"key": "action.max_linear_x", "label": "最大线速度 X", "value": 0.5,
     "type": "float", "unit": "m/s", "min": 0.0, "max": 5.0,
     "group": "速度限幅", "editable": true}
  ]
}
```

`POST` 使用 `{"updates": {...}}`：

```bash
curl -X POST http://127.0.0.1:8000/v1/params \
  -H 'Content-Type: application/json' \
  -d '{"updates":{"action.mode":"raw","action.max_linear_x":0.7}}'
```

可写参数：`action.mode`（`raw`/`base_twist`/`hybrid`/`joint`）、
`action.normalized`、`action.max_linear_x`、`action.max_linear_y`、
`action.max_angular_z`、`action.deadband`、`action.arm_start`、
`action.round_digits`。修改会重建 `ActionMapper`，下一次推理立即生效；
不重新加载模型。重启服务后回到 `config.yaml`。

### 3.5 推理请求：`POST /v1/infer`

```json
{
  "instruction": "把红色杯子拿起来",
  "images": {
    "front": "data:image/jpeg;base64,/9j/4AAQSkZJRg...",
    "wrist": "/9j/4AAQSkZJRg..."
  },
  "state": [0.0, 0.0, 0.0, 1.57, 0.0, 1.0, 0.5],
  "task_id": "pick-cup-001",
  "session_id": "robot-01",
  "reset": false,
  "options": {
    "chunk_size": 8,
    "return_mapped": false
  }
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `instruction` | string | 是 | 语言指令，≤512 字符；也接受别名 `task`/`language_instruction` |
| `images` | object | 视配置 | `{相机名: base64 或 data URI 或 {"data": "..."}}` |
| `state` | number[] | 否 | 本体状态向量；不足按 `pad_state` 补零，超出截断 |
| `task_id` | string | 否 | 回显；为空时用 `request_id` |
| `session_id` | string | 否 | 回显；当前服务无跨请求会话状态 |
| `reset` | bool | 否 | 为 true 时先调用 `policy.reset()` |
| `options.chunk_size` | int | 否 | 只返回动作块前 N 步，1..1000；默认返回完整 chunk |
| `options.return_mapped` | bool | 否 | 为 true 时额外返回每一步的映射结果 |

> 示例中的 `state` 维度仅作示意；实际维度以 `/v1/model` 返回的 `state_dim`
> 为准（加载后会被 checkpoint 覆盖）。

**图像约定**

- 客户端发送 base64（可带 `data:image/jpeg;base64,` 前缀）；服务端不接收
  文件路径/URL，避免 SSRF 与任意文件读取；JPEG 解码时处理 EXIF 方向；
- 解码后统一 RGB、`float32 CHW [0,1]`；缩放/归一化由 LeRobot processor
  完成，服务端不硬编码 224/512；
- 单图默认 6 MiB（`server.max_image_bytes`）、单请求 16 MiB；像素上限
  2500 万，防止解压炸弹；
- 相机名可用 `front`/`wrist` 等别名，通过 `model.image_aliases` 映射到
  checkpoint 的相机键（如 `camera1`）；
- 缺失相机按 `model.missing_image_policy` 处理：`copy_first`（默认，复制
  第一路）、`zeros`（补零）或 `error`（422）；
- 图像语义按 RGB。ROS `cv_bridge` 的 `bgr8` 帧需转 RGB 后再编码；自带客户端
  的 `encode_image_b64` 不做 BGR→RGB 猜测。

**state 约定**

- `state` 是**有序**浮点数组，服务端不猜测语义；
- 长度 < `state_dim`：补 0 并 warning（`pad_state: true`）；
- 长度 > `state_dim`：截断并 warning；
- `require_state: true` 时缺失直接 422；
- 非数字/NaN/Inf/布尔值：422；
- 推荐在微调数据与 ROS 端使用同一顺序，例如
  `[x, y, yaw, j1, j2, j3, j4, j5]`。SmolVLA checkpoint 的 `state_dim`
  可能被 pad 到 32，服务端以 checkpoint 的 `observation.state` 特征维度为准。

### 3.6 响应

```json
{
  "ok": true,
  "request_id": "8f0c...",
  "task_id": "pick-cup-001",
  "session_id": "robot-01",
  "instruction": "把红色杯子拿起来",
  "actions": [[0.12, -0.03, 0.05, 0.10, -0.20, 0.30, 0.0, 0.0, 0.8], [0.10, -0.02, 0.04, 0.08, -0.18, 0.28, 0.0, 0.0, 0.7]],
  "action": [0.12, -0.03, 0.05, 0.10, -0.20, 0.30, 0.0, 0.0, 0.8],
  "action_dim": 9,
  "chunk_size": 2,
  "base_cmd": {
    "linear": {"x": 0.06, "y": -0.012, "z": 0.0},
    "angular": {"x": 0.0, "y": 0.0, "z": 0.05}
  },
  "arm_cmd": {"j1": 0.10, "j2": -0.20, "j3": 0.30, "j4": 0.0, "j5": 0.0, "gripper": 0.8},
  "mapped": {
    "mode": "hybrid",
    "raw": [0.12, -0.03, 0.05, 0.10, -0.20, 0.30, 0.0, 0.0, 0.8],
    "base_cmd": {"linear": {"x": 0.06, "y": -0.012, "z": 0.0}, "angular": {"x": 0.0, "y": 0.0, "z": 0.05}},
    "arm_cmd": {"j1": 0.10, "j2": -0.20, "j3": 0.30, "j4": 0.0, "j5": 0.0, "gripper": 0.8},
    "clipped": false
  },
  "model": {"backend": "smolvla", "path": "lerobot/smolvla_base", "device": "cuda", "dtype": "float16"},
  "latency_ms": 42.7,
  "model_latency_ms": 39.1,
  "timestamp": "2026-11-07T11:30:00+00:00",
  "warnings": []
}
```

- `actions`：模型原始动作块（每步一个向量），ROS 可按 `chunk_size` 顺序执行。
- `base_cmd`：**第一步**映射后的底盘速度（仅 `base_twist`/`hybrid` 模式）。
- `arm_cmd`：**第一步**映射后的机械臂关节（仅 `hybrid`/`joint` 模式），键名按
  `action.joint_names` 顺序；`action.mode=hybrid` 时底盘和机械臂同一帧返回。
- `latency_ms`：服务端总耗时；`model_latency_ms`：模型调用耗时。
- `warnings`：state 补齐/图像复制等非致命提示。

### 3.7 错误码与降级

HTTP 层统一返回：

```json
{
  "ok": false,
  "request_id": "...",
  "error": {"code": "model_unavailable", "message": "SmolVLA 模型加载失败: ...", "details": {}}
}
```

| HTTP | code | 场景 |
|---|---|---|
| 400 | `invalid_json`、`invalid_image`、`invalid_length` | JSON/图像/base64 格式错误 |
| 401 | `unauthorized` | 配置了 API Key 但请求缺失/错误 |
| 404 | `not_found` | 未知路径 |
| 405 | `method_not_allowed` | 方法不匹配 |
| 413 | `payload_too_large` | 请求体/图像超限 |
| 415 | `unsupported_media_type` | `Content-Type` 不是 JSON |
| 422 | `instruction_required`、`missing_image`、`unknown_image_key`、`invalid_state` 等 | 请求语义错误 |
| 503 | `model_unavailable` | torch/lerobot/权重不可用，或模型加载失败 |
| 500 | `inference_error`、`internal_error` | 推理/服务内部异常 |

降级与日志：

- 500 日志记录完整堆栈；响应只给异常类型/摘要，避免泄漏路径/环境信息。
- 模型加载失败：503；**不返回固定动作**。
- 推理超时：客户端超时；服务端无法中断 CUDA kernel，需客户端丢弃结果并
  停车/回退规则桩。
- `stub` 后端只用于联调，生产配置不得使用。

### 3.8 客户端示例

```bash
python - <<'PY'
import base64, json, urllib.request
from pathlib import Path

image = base64.b64encode(Path("front.jpg").read_bytes()).decode()
payload = {
    "instruction": "go forward",
    "images": {"front": image},
    "state": [0.0, 0.0, 0.0, 1.57, 0.0],
    "options": {"chunk_size": 1},
}
req = urllib.request.Request(
    "http://127.0.0.1:8000/v1/infer",
    data=json.dumps(payload).encode(),
    headers={"Content-Type": "application/json"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=30) as resp:
    print(json.dumps(json.load(resp), ensure_ascii=False, indent=2))
PY
```

或使用自带客户端：

```python
import cv2
from center_server.clients import CenterServerClient

frame = cv2.imread("front.jpg")  # BGR
client = CenterServerClient("http://127.0.0.1:8000", timeout_sec=5)
result = client.infer(
    "把红色杯子拿起来",
    {"front": frame[:, :, ::-1]},       # 客户端按 RGB 编码
    state=[0.0, 0.0, 0.0, 1.57, 0.0],
    task_id="pick-cup-001",
)
print(result["base_cmd"], result["arm_cmd"])
```

---

## 4. SmolVLA 适配层

### 4.1 加载

```python
policy = SmolVLAPolicy.from_pretrained(path)   # HF repo id 或本地目录
policy.to(device)                              # cuda/cpu/mps
policy.to(dtype=torch.float16)                 # 可选；auto 时保持 checkpoint dtype
policy.eval()
```

兼容点：

- 导入路径：`lerobot.policies.smolvla.modeling_smolvla` 或
  `lerobot.policies.smolvla`；
- `from_pretrained` 的 `local_files_only`/`trust_remote_code` 参数在新旧版本
  可能不存在，失败时降级重试；
- 设备 `auto`：CUDA > MPS > CPU；配置 CUDA 但不可用时回退 CPU 并告警；
- `dtype: auto` 保持 checkpoint 原始 dtype；显式 `float16` 仅在 CUDA 使用，
  CPU/MPS 回退 `float32`；
- 加载失败统一包装为 503，附带安装提示与错误摘要。

### 4.2 预处理/后处理

SmolVLA 需要：

- 图像：checkpoint 相机键对应张量；
- 语言：`task` 字符串 → tokenizer；
- 状态：按数据集统计归一化；
- 动作：按数据集统计反归一化。

这些由 LeRobot 的 `make_pre_post_processors(policy_cfg, pretrained_path)`
管线完成。`model.require_processors: true` 时缺失该 API 直接 503，不用
“猜”归一化参数。`preprocessor_overrides={"device_processor": {"device": ...}}`
把张量搬到目标设备。

batch 形状（单样本）：

```python
{
  "observation.images.camera1": Tensor[1, 3, H, W],  # float32 [0,1]
  "observation.state":          Tensor[1, state_dim],
  "task":                       str,
}
```

processor 输出通常包含 `observation.language.tokens/attention_mask` 等；
`engine.py` 不假设字段名，直接交给 policy。

### 4.3 推理调用

优先 `policy.predict_action_chunk(batch)`，返回 `(B, T, action_dim)`；
老版本没有该 API 时退回 `policy.select_action(batch)` 循环 `n_action_steps`
并堆叠成动作块。随后：

1. 可选 `postprocessor(actions)`（兼容 dict/tensor 两种返回）；
2. 转 numpy，处理 `(B,T,D)`/`(T,D)`/`(1,D)`；
3. 取第一个 batch；
4. 校验 NaN/Inf、空动作；
5. 按请求 `chunk_size` 截断；
6. 转 Python float 并保留 6 位小数。

`predict_action_chunk` 是**无状态**的（不消耗策略内部队列），适合 HTTP
按需调用；`select_action` 会消耗队列，因此仅作为兼容回退。

---

## 5. 动作映射

SmolVLA 只输出向量，不携带“这是速度还是关节”的语义；映射完全由
`action.mode` 决定：

| mode | `base_cmd` | `arm_cmd` | 行为 |
|---|---|---|---|
| `raw` | null | null | 只返回 `actions`/`action`，不做映射 |
| `base_twist` | 前 3 维 → `[vx, vy, wz]` | null | 取 `base_indices`（默认 `[0,1,2]`）限幅后输出 |
| `hybrid`（默认） | 前 3 维 | `arm_start` 之后 | 底盘速度 + 机械臂关节 |
| `joint` | null | 全部维度 | 按 `joint_names` 输出 `arm_cmd` |

`action.normalized`：

- `true`（默认）：模型输出在 `[-1, 1]`，乘以 `max_linear_x`/`max_linear_y`/
  `max_angular_z`；超出部分截断并标记 `clipped`；
- `false`：模型输出已是 m/s、rad/s，直接按 `max_*` 限幅。

限幅顺序：归一化缩放 → 取反 → 死区 → 四舍五入。`clipped` 标记任一轴
超出归一化范围/物理上限或关节限位。

其他参数：`action.deadband`（m/s，小于该值归零）、`action.invert`（逐轴取反）、
`action.joint_limits`（关节限位）、`action.arm_start`、`action.round_digits`。

> 本车机械臂按 **5 关节 + 1 夹爪**配置，`action.joint_names` 默认是
> `["j1", "j2", "j3", "j4", "j5", "gripper"]`，目标动作空间为 9 维
> `[vx, vy, wz, j1..j5, gripper]`。j1..j5 的具体物理轴由机械臂定义；
> `gripper` 限位暂用 `[0, 1]` 占位，需按实际夹爪协议修改。通用 6 维
> checkpoint 仍只能映射 j1..j3，要控制 j4/j5/夹爪需 9 维微调权重。

> 对通用 `lerobot/smolvla_base`，输出动作通常对应训练机器人的关节/末端。
> 请先把 `action.mode` 设为 `raw` 或 `joint` 验证链路，再微调出适合本车的
> 动作空间。控制本车建议在微调数据中定义 `[vx, vy, wz]`（可选接机械臂），
> 并把 `action.mode`/`base_indices`/`normalized` 与训练配置对齐。

---

## 6. 配置

### 6.1 配置优先级

1. `--config`；
2. `CENTER_SERVER_CONFIG`；
3. 仓库 `config.yaml`（CLI 默认探测）；
4. 内置默认值。

启动时会先加载系统级 env 文件（Linux `/etc/rush-mog-center/rush-mog.env`、Windows
`C:\ProgramData\rush-mog-center\rush-mog.env`，可用 `RUSH_MOG_ENV_FILE` 覆盖），
再合并 YAML。对 `_apply_env_overrides` 支持的字段，优先级为：
**进程环境变量 > env 文件 > `config.yaml` > 内置默认值**。

可被环境变量覆盖的字段：host/port/api_key/backend/path/device/dtype，
以及握手地址 `edge_url`/`public_host`（由 `EDGE_SERVER_IP` /
`CENTER_SERVER_IP` 自动拼装）。配置校验在启动时完成，非法值直接退出
（exit 2），不会带病运行。

### 6.2 配置表

完整默认值见 [`config.yaml`](config.yaml)。

| 配置 | 默认 | 说明 |
|---|---|---|
| `server.host` / `server.port` | `0.0.0.0:8000` | 监听地址 |
| `server.api_key` | 空 | 非空时保护写接口 |
| `server.max_body_bytes` | 16 MiB | 请求体上限 |
| `server.max_image_bytes` | 6 MiB | 单张图像解码前上限 |
| `server.request_timeout_sec` | 30 s | 连接读写超时 |
| `model.backend` | `smolvla` | `smolvla` 或 `stub` |
| `model.path` | `lerobot/smolvla_base` | HF 仓库名或本地目录 |
| `model.device` | `auto` | `cuda`/`cuda:0`/`cpu`/`mps` |
| `model.dtype` | `auto` | 保持 checkpoint dtype；可显式设 float16/bfloat16 |
| `model.image_keys` | `camera1..3` | 加载后被 checkpoint config 覆盖 |
| `model.image_aliases` | `front→camera1` 等 | 请求相机名映射 |
| `model.missing_image_policy` | `copy_first` | 缺失相机处理 |
| `model.require_images` | true | 是否必须有图像 |
| `model.require_state` | false | 是否必须有 state |
| `model.state_dim` | 6 | 加载后被 checkpoint state 维度覆盖 |
| `model.pad_state` | true | state 不足补零 |
| `model.chunk_size` | 50 | 加载后被 checkpoint chunk 覆盖 |
| `model.preload` | false | 启动即加载 |
| `model.apply_postprocessor` | true | 是否执行 LeRobot 后处理（反归一化） |
| `action.mode` | `hybrid` | 动作解释方式；`hybrid`=底盘+机械臂 |
| `action.normalized` | true | 模型输出是否归一化 |
| `action.max_linear_x` 等 | 0.5/0.4/1.0 | 速度限幅 |
| `handshake.enabled` | true | 是否向 Edge 握手（`edge_url` 为空时亦不发送） |
| `handshake.edge_url` | 空（自动） | 留空时由 `EDGE_SERVER_IP` + `EDGE_SERVER_HTTP_PORT` 拼装 |
| `handshake.path` | `/api/center/handshake` | 握手指令路径（兼容旧版可改 `/api/modules/report`） |
| `handshake.interval_sec` | 10 s | 成功后的心跳间隔 |
| `handshake.retry_sec` / `max_retry_sec` | 2 s / 30 s | 失败指数退避 |
| `handshake.timeout_sec` | 3 s | 单次握手 HTTP 超时 |
| `handshake.api_key` | 空 | Edge 启用鉴权时使用 |
| `handshake.public_host` | 空（自动） | 留空时由 `CENTER_SERVER_IP` 提供；仍为空则自动探测出口 IP |
| `handshake.service_name` | `SmolVLA Center Server` | dashboard 展示名 |

### 6.3 环境变量

拓扑（安装前配置）：

- `EDGE_SERVER_IP`、`EDGE_SERVER_HTTP_PORT`、`EDGE_SERVER_URL`：
  握手目标；`edge_url` 留空时由它们拼装；
- `CENTER_SERVER_IP`：上报给 Edge 的本机 IP（`public_host` 留空时使用）；
- `CENTER_SERVER_PORT`、`CENTER_SERVER_URL`：本机端口/完整地址覆盖；
- `RUSH_MOG_ENV_FILE`：自定义 env 文件路径（默认 Linux
  `/etc/rush-mog-center/rush-mog.env`、Windows `C:\ProgramData\rush-mog-center\rush-mog.env`）。

本机部署参数：`CENTER_SERVER_CONFIG`、`CENTER_SERVER_HOST`、`CENTER_SERVER_PORT`、
`CENTER_SERVER_API_KEY`、`CENTER_SERVER_BACKEND`、`CENTER_SERVER_MODEL_PATH`、
`CENTER_SERVER_DEVICE`、`CENTER_SERVER_DTYPE`、`CENTER_SERVER_EDGE_URL`、
`CENTER_SERVER_HANDSHAKE_ENABLED`、`CENTER_SERVER_HANDSHAKE_PATH`、
`CENTER_SERVER_PUBLIC_HOST`、`CENTER_SERVER_EDGE_API_KEY`。

部署时的环境变量模板（Windows `start_center.ps1` / Docker `.env` / systemd
`center.env`）见 [`deploy/DEPLOY.md`](deploy/DEPLOY.md)；共享拓扑模板见
[`../tools/rush-mog.env.example`](../tools/rush-mog.env.example)。

---

## 7. ROS 接入契约

ROS 侧应把本服务当作**无状态动作块生成器**：

```text
request:  instruction + images + state
response: actions[T][D] + base_cmd(第 1 步) + arm_cmd(第 1 步)
```

接入原则：

1. **发原始相机帧**，不要发 `MultiModalPreprocessor` 缩放后的 224×224 图；
   SmolVLA 需要较高分辨率。
2. **state 顺序固定**：例如 `[x, y, yaw, j1..j5]`（有夹爪反馈时再加 `gripper`），与微调数据一致；
   服务端只做补零/截断，不猜测语义。
3. **按 8–15 Hz 发请求**，但不要阻塞 ROS 定时器：用后台线程/异步队列，
   只保留最新帧，避免 Wi-Fi/GPU 抖动拖垮控制循环。
4. **只执行 `base_cmd`**，并再次经过 `safety_manager_node` 和
   `velocity_mux_node`；服务端限幅不是安全兜底。
5. **超时/失败降级**：HTTP 超时（建议 1–3 s）或非 200 时回退规则桩/停车，
   不要在无推理结果时继续执行旧动作。
6. **confidence**：SmolVLA 不提供校准置信度，服务端不伪造。ROS 侧以
   HTTP 成功 + 安全检查作为执行条件；可额外用动作块一致性做启发式门控。
7. **动作块执行**：按时间顺序执行；执行期间可并发请求下一块。`base_cmd` 先写
   `/cmd_vel_raw`，经 `velocity_mux`/`safety` 后再到 `/cmd_vel`，不得绕过。

```python
# ROS 节点内（示意）
import os

from center_server.clients import CenterServerClient, CenterServerError

center_host = os.environ.get("CENTER_SERVER_IP", "127.0.0.1")
center_port = os.environ.get("CENTER_SERVER_PORT", "8000")
client = CenterServerClient(f"http://{center_host}:{center_port}", timeout_sec=2.0)

try:
    result = client.infer(
        instruction=task.language_instruction,
        images={"front": rgb_frame},
        state=[x, y, yaw, *joint_values],
        chunk_size=8,
        task_id=task.task_id,
    )
    cmd = result["base_cmd"]
    # 再发布 /cmd_vel_raw，交给 velocity_mux/safety，而不是直接发 /cmd_vel
except CenterServerError as exc:
    node.get_logger().warn(f"VLA center server unavailable: {exc}")
    # fallback: 规则桩 / 停车
```

机载已实现（`software/edge_server`）：

- `core/center_client.py`：HTTP 客户端 + 图像编码（默认 BGR）+ 注册表发现；
- `core/vla_engine.py`：`backend: auto/remote/stub`，`base_cmd` → 意图映射，
  失败按 `retry_after_sec` 回退规则桩；
- `ros_nodes/vla_inference_node.py`：`ThreadPoolExecutor(max_workers=1)` 异步
  推理，单飞 + 只保留最新帧，避免阻塞 ROS 定时器；急停/切模式后丢弃过期结果；
- Edge `edge_web.py`：`POST /api/center/handshake` / `GET /api/center` 注册表。

客户端在
[`edge_server/core/center_client.py`](../edge_server/edge_server/core/center_client.py)，
图像默认按 BGR（`cv_bridge bgr8`）编码，state 为 `[x,y,yaw]+关节`。

---

## 8. 并发、性能、资源与安全

### 8.1 并发与性能

- **HTTP**：`ThreadingHTTPServer`，每请求一个线程；适合低频（5–15 Hz）推理。
- **引擎**：`RLock` 串行化加载与推理；多请求排队，避免 GPU 并发导致 OOM。
- **动作块**：`chunk_size` 越大，推理频率越低，但客户端开环执行越久；
  建议 1–8 步，并保证底层速度看门狗/超时。
- **GPU**：SmolVLA 约 450M 参数，float16 权重约 1 GB；建议 ≥6 GB 显存。
  本现场 GTX 1050 Ti 4GB 实测可跑（float16、256×256、单步 ~1.2s），但显存
  余量小；CPU 可运行，单次推理明显更慢，不适合闭环。
- **延迟**：局域网 HTTP + JPEG 传输通常 <20 ms；模型推理是主要耗时。
  用 `chunk_size` 摊薄推理频率，客户端顺序执行动作块。
- **请求体**：base64 比二进制大约 33%；高分辨率多相机时优先 JPEG + 限流。
- **日志**：每请求一行 method/path/status/latency；不记录图像/Key。
- **就绪探针**：默认懒加载，`/v1/ready` 在首次推理前返回 503。若用
  Kubernetes/负载均衡的 readiness 探针，请设置 `model.preload: true`，
  或把探针指向 `/healthz`（仅表示进程存活）。

### 8.2 安全

1. **网络**：默认监听 `0.0.0.0` 便于局域网调试；生产建议绑定内网地址，
   由 Nginx/Caddy 终止 TLS，公网不直接暴露。
2. **鉴权**：可选 Bearer/X-API-Key；`/v1/health`、`/v1/ready` 保持开放供
   探针使用。
3. **输入限制**：body/图像大小、像素数、图像数量、instruction 长度、
   state 数值有限性、chunk 上限。
4. **不接收 URL/文件路径**：只接受 base64，避免 SSRF/任意文件读取。
5. **模型代码**：`trust_remote_code` 默认 false；只加载可信 checkpoint。
6. **控制安全**：服务端限幅不是急停；ROS 必须保留 `safety_manager_node`、
   速度看门狗、硬件急停。网络失败时底盘应自动回零。
7. **握手信任边界**：Edge 以 TCP 源地址登记，只接受内网/本机地址；握手
   payload 里的 `ip` 不参与地址构造；握手不携带 API Key。默认明文 HTTP，
   跨不可信网络时用 WireGuard/反向代理。

反向代理示例：

```nginx
location /v1/ {
    proxy_pass http://127.0.0.1:8000;
    client_max_body_size 16m;
    proxy_read_timeout 60s;
}
```

---

## 9. 测试策略

| 层级 | 测试 | 是否需要 GPU |
|---|---|---|
| 配置 | 默认值/合并/非法端口/未知 backend | 否 |
| 图像 | PNG/JPEG、data URI、dict、损坏、超限、round-trip | 否 |
| 动作 | 归一化/物理单位/限幅/取反/死区/hybrid/joint/raw/NaN | 否 |
| 服务 | 图像补齐策略、state 补零/截断、未知相机、chunk 校验 | 否 |
| HTTP | 路由/鉴权/CORS/405/413/422/503、socket 端到端 | 否 |
| 握手 | 负载字段、成功/失败状态、指数退避、真实 HTTP 上报、`/v1/handshake` | 否 |
| 客户端 | health/model/infer/reset、错误码解析 | 否 |
| 真实模型 | 加载/推理/动作 shape/延迟 | 是（手工/nightly） |

运行：

```bash
cd software/center_server
pip install -r requirements-dev.txt
python3 -m pytest tests -q
```

覆盖：配置校验、动作映射/限幅/关节限位、图像编解码、HTTP 路由/鉴权/错误码、
socket 服务与自带客户端、模型缺失时 503、`/v1/params` 参数查询/修改/校验、
握手负载/重试/心跳/`/v1/handshake`。机载侧另有
`edge_server/tests/test_center_handshake.py`、`test_vla_remote.py` 覆盖
注册表与远程推理降级。

手工联调（stub，不需要 GPU/模型）：

```bash
python -m center_server --config config.stub.yaml
curl -s -X POST http://127.0.0.1:8000/v1/infer \
  -H 'Content-Type: application/json' \
  -d '{"instruction":"前进","images":{},"state":[0,0,0]}' | python3 -m json.tool
```

---

## 10. 当前限制与后续工作

### 10.1 当前限制

1. **base checkpoint 不是本车策略**：必须微调动作空间/数据；当前只保证
   推理管线、HTTP 协议和动作映射可运行。
2. **无校准置信度**：SmolVLA 输出动作块，不提供可靠 uncertainty；低置信度
   门控需在 ROS/上层实现。
3. **动作块非闭环**：服务无跨请求会话状态；`session_id` 仅回显。若策略依赖
   历史，需在客户端维护或扩展服务端 session。
4. **单模型/单进程**：不支持多模型热切换、多租户、批处理。
5. **图像语义**：服务端按 RGB 解码；机载客户端已把 OpenCV BGR 帧编码为
   JPEG 后再上传（`CenterClient.color_order="bgr"`），自定义客户端需自行保证。
6. **握手注册表在内存**：Edge 重启后需等待下一次 heartbeat（默认 ≤10s）才能
   重新发现；不落盘、不支持多 Center 同时注册（同 module 覆盖）。
7. **Edge 最小部署未默认启动 `vla_inference_node`**：需要远程 VLA 闭环时，
   把该节点加入 Edge launch 并提供 `/center/synced_data`；Edge 侧部署/launch
   见 [`../edge_server/README.md`](../edge_server/README.md)。

### 10.2 后续工作

1. **微调 Rush-MOG 策略**：动作空间 `[vx, vy, wz]`（可选 + 机械臂），
   采集遥操作/规则控制演示数据，输出可用的 SmolVLA checkpoint。
2. **动作块执行器**：ROS 侧按时间戳/速度积分执行 chunk，支持随时抢占/急停。
3. **会话管理**：若策略依赖历史，增加 `session_id` → 状态/队列隔离。
4. **异步推理**：服务端队列 + 最新帧丢弃，避免旧帧浪费 GPU。
5. **可观测性**：Prometheus 指标（请求数/延迟/队列/显存）、结构化日志。
6. **多模型/多租户**：模型注册表、按 `model_id` 路由、GPU 配额。
7. **安全增强**：mTLS、请求签名、审计日志、模型文件校验和。
8. **实车压测**：Wi-Fi 抖动、相机断流、GPU 降频、急停优先级。
9. **注册表持久化**：Edge 把最近一次 CENTER 握手落盘，重启后先恢复再等心跳。

---

## 11. 部署与运维

本文**不展开部署/运维步骤**，完整手册见
[`deploy/DEPLOY.md`](deploy/DEPLOY.md)：

| 需求 | 入口 |
|---|---|
| Windows 计划任务部署（当前现场） | [DEPLOY.md §2](deploy/DEPLOY.md#2-windows-部署当前现场) |
| Linux Docker（CPU/stub、GPU） | [DEPLOY.md §3](deploy/DEPLOY.md#3-linux-docker-部署) |
| 模型下载、GPU 检查、日志、升级回滚、WSL2 注意 | 同上 |
| Edge Server 部署/健康检查 | [`../edge_server/README.md`](../edge_server/README.md) |
| OpenAPI 归档 | [`../api.yaml`](../api.yaml) |

部署相关的端口、路径、环境变量和握手报文示例也集中在 DEPLOY.md，避免本文
与部署手册出现两份不一致的命令。
