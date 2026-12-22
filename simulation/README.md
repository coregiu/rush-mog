# Rush-MOG 仿真器（Windows）

在一台 Windows 电脑上跑起整辆小车：**原版 STM32 固件 + 原版 ESP32 固件**编译成 PC 程序，
接到一个**物理世界**（Rapier 刚体 + 麦克纳姆轮/电机模型）里；车载摄像头看到的画面由物理世界实时渲染，
再经 ESP32 固件推成 MJPEG 视频流。打开网页就能用原来的手机遥控页面开车。

固件源码一行没改：仿真只替换了“硬件”（寄存器、串口、Wi‑Fi、摄像头、SD 卡）。

```
 浏览器 ── 原版遥控页 (ESP32 :8001) ──HTTP──▶ esp32_sim.exe ──UART──▶ stm32_sim.exe ──引脚/PWM──▶ 物理世界 (hub, 1 kHz)
   │                                           ▲  MJPEG :8080                                         │
   └── 3D 视图 / 仪表 / 日志 (:8000) ◀─────────┴──── 摄像头渲染器（无头 Edge，按车载相机位姿渲染）◀──┘
```

## 怎么用

1. 第一次：双击 `install.cmd`（安装 Node 依赖并编译固件；需要 Node.js 20+ 和 MinGW-w64 gcc，
   例如 `winget install BrechtSanders.WinLibs.POSIX.UCRT`）。编译好的程序在 `dist/bin/`。
2. 以后：双击 `start_sim.cmd`，浏览器会自动打开 <http://127.0.0.1:8000/>。关掉黑色窗口即全部退出。
   - 手机/局域网其他电脑访问：`start_sim.cmd --lan`
3. 页面左边就是小车原版遥控页（跟手机上看到的一样），按方向键、摇杆、三角/叉（加减速）、方块/圆（左右微调）开车；
   点图片区域开视频流（看到的是仿真摄像头画面）。
4. 右边看小车在物理世界里的表现：
   - 视角：跟随 / 俯视 / 自由（鼠标拖动） / 车载摄像头；“ESP 视频流”按钮显示固件实际推出来的视频。
   - 仪表：位置、速度、每个轮子的模式/占空比/转速/打滑、STM32 的 IN1–IN8 引脚和 PWM、语音模块播放、碰撞、延迟。
   - 撞墙推不动时顶部会提示“被挡住：轮子在转，车不动”。
   - 场景：客厅、测试场、户外公园（80×80 m 起伏地形）、多房间公寓、办公室、仓库、超市、城市街区，见下面“写实地图”。
   - 录制按钮：录下串口输入和轨迹，之后可以回放复现。
   - 地图：<http://127.0.0.1:8000/map.html> 是八个场景的实景俯视图 + 3D 驾驶地图（见下面“交互地图”）。

## 给程序/Agent 用的 API

所有能力都有 HTTP 接口（<http://127.0.0.1:8000/api> 列出全部）。常用的：

| 接口 | 作用 |
|---|---|
| `POST /api/esp/cmd {"msg":"button:up:down"}` | 走跟网页一样的路径给 ESP32 发指令（`stick:left-analog:uprt:5` 等） |
| `GET /api/state` | 真值：位置/朝向/速度/是否被挡住/接触物体/轮子/引脚/PWM/固件状态 |
| `GET /api/camera.jpg` | 当前摄像头画面（保证是请求之后渲染的帧） |
| `GET /api/detect` | 用 SD 卡里同一个 coco-ssd 模型识别当前画面 + 视野内物体真值 |
| `POST /api/reset {"x":0,"z":0,"yawDeg":90,"scene":true}` | 摆放小车 / 复位场景 |
| `POST /api/fault {...}` | 故障注入：串口丢字节/丢 `\n`、Wi‑Fi 延迟/抖动/重传/断开、相机卡死/延迟/丢帧、电池掉压、里程计中断、陀螺零偏、ToF 失效、STM32 掉电重启（见“仿真到真车”） |
| `POST /api/randomize {seed}` | 域随机化：物理、网络、光照外观、布局，同一种子可复现；`{reset:true}` 恢复 |
| `GET /api/capture` | 一帧相机图像 + 同一帧的物体标注（生成检测器训练数据） |
| `POST /api/record/start` / `stop`，`POST /api/replay {"id":...}` | 录制与回放（比较轨迹偏差） |
| `POST /api/proc/restart {"name":"stm32"}` | 给某个部件“断电重启” |
| `POST /api/config {"motorSpread":0}` | 噪声/物理参数（默认 4 个电机有 ±3% 差异，所以直行会略微跑偏，跟真车一样） |

坐标：x 向前（初始朝向）、z 向右、单位米；朝向角逆时针为正。

### MCP（给大模型直接调用）

`tools/mcp_server.js` 是一个最小 MCP 服务器，工具：`move`（方向+秒数+速度）、`turn`（原地/单侧转）、`stop`、
`snapshot`（拍照），以及仅仿真可用的 `sim_state` / `sim_reset` / `sim_detect`。
运动和拍照走的是 ESP32 的 `/cmd`、`/stop`、`:8080/stream`，**把 `ESP_URL`/`STREAM_URL` 指向真车就能开真车**。

```
claude mcp add rushmog -- node C:/path/to/rush-mog/simulation/tools/mcp_server.js
```

## 大模型 Agent：本地原子能力 + 模型编排

参照具身智能的分层做法：**快的闭环放在本地**（原子能力，100 Hz），**慢的推理交给大模型**（本地或云侧），
大模型只负责“用哪几个能力、什么顺序、什么参数”，从不进入控制环。

```
 一句话指令 ──▶ 规则直达（简单指令，0 ms）──────────────────────────────┐
     │                                                                  ▼
     └──▶ 大模型（本地 Ollama/vLLM/llama.cpp，或云 DeepSeek/千问/Claude…） 执行器 ──▶ 原子能力（闭环 100 Hz + 反射）──▶ ESP32 /cmd ──▶ 小车
            一次写出整段计划，JSON 行流式输出：写完一行就开始执行一行        ▲              │
            失败/需要观察时才再问一次（带上结果 + 位姿 + 视野物体 + 物体记忆） └── 结果 ◀────┘
```

**用法**：仿真页右上角“大模型 Agent”面板——选模型、输入一句话（例如“找到球并停在它前面”“走一个边长半米的正方形”），回车。
面板逐条显示计划、每一步结果和耗时（首个动作、模型首字、全程）。随时按“停止”。不配模型也能用：规则能直接听懂
“前进1米”“左转90度然后后退半米”“右移30厘米”“掉头”“找球”“去沙发”“回原点”这类指令（中英文都行），不经过大模型。

**原子能力**（`agent/skills.js`，全部闭环 + 反射：前方障碍小于 0.18 m 或“轮子转车不动”立即停，并取消剩余计划）：

| 能力 | 作用 | 仿真实测 |
|---|---|---|
| `move` | 前后/左右平移/斜向，按距离闭环；直行用固件左右微调（方块/圆）保持航向 | 1 m ±1 cm 约 1.2 s；2 m 航向漂移 8°→1.5° |
| `turn` / `turn_to` | 原地转相对/绝对角度，先快转后慢修，按转速预测惯性提前停 | 90° 约 0.5 s，180° 约 0.7 s，±3° |
| `go_to` | 麦轮不转身直接斜着开到坐标点，可指定到点朝向 | 1.7 m + 转 90°：约 2.7 s，±5 cm |
| `find` | 慢速原地转，检测器连续跑在视频流上，同一物体连续 2 帧确认后停、正对它；草地/碎石上转不动（滚阻）会自动升档 | 球约 0.3 s（已在视野内），椅子（YOLOX）约 2 s |
| `approach` | 找到→对准→开过去，边开边更新目标位置，偏了重新瞄准；最后十几厘米交给前向 ToF，停在物体前 gap 米并正对；目标出画（高处的标志牌近处会出画）后按跟踪的世界坐标 + 里程计收尾，开过头（超过本段估计距离 1.3 倍）就停下报 OVERSHOOT | 1.3 m 到球前 2–3 s，停距 ±2 cm |
| `look` / `state` / `snapshot` | 检测器当前认出的物体（估计距离、方位）、位姿、相机图片（给多模态模型） | look 约 15 ms（simcam）/ 80 ms（YOLOX） |
| `stop` / `wait` | | |

惯性（停车后滑行距离/角度）按每个速度档、每个方向在线学习，存在 `agent/learned.json`，换车/换地面会自动重新学。

**为什么快**：
1. 控制环在本地，模型不在环里；一句话通常只调用 1 次模型。
2. **流式执行**：模型输出第一行（约 15 个 token）小车就开始动，后面的步骤边生成边执行。测试里模型 3.2 s 才写完，小车 0.77 s 就动了。
3. 简单指令走规则直达，首个动作 < 10 ms。
4. 观测用紧凑文本（位姿、视野物体、物体记忆坐标），不传图片；system prompt 固定不变（Claude 下开 prompt cache），temperature 0 / effort low，输出短。
5. 某一步失败（反射停车）立即取消剩余计划和模型流，带着原因重新规划。
6. Agent 记住看见过的物体的世界坐标（“物体记忆”），下次可以直接 `go_to`。

**接哪个模型**：`agent/config.example.json` 复制成 `agent/config.json`，或用环境变量：

| 方式 | 说明 |
|---|---|
| 本地 | Ollama（`http://127.0.0.1:11434/v1`）、llama.cpp / vLLM / LM Studio：任何 OpenAI 兼容接口，不需要 key |
| 云侧 | DeepSeek（`DEEPSEEK_API_KEY`）、通义千问 DashScope（`DASHSCOPE_API_KEY`）、OpenAI 兼容（`OPENAI_API_KEY`）、Claude（官方 SDK，`ant auth login` 或 `ANTHROPIC_API_KEY`；默认 `claude-opus-5-5` + effort low，开启了服务端拒答回退） |
| 本机 Claude Code（订阅，无 API key） | 选“本机 Claude Code CLI”（profile `claude-cli`）：每次规划起一个 `claude -p` 进程，stream-json 进出，系统提示词换成 Agent 自己的、关掉所有工具 / MCP / 设置、不存会话；默认 `opus` + effort low，每次约 2 s（模型约 1 s + 进程启动约 1 s），首字约 1 s |
| 临时 | `LLM_BASE_URL` + `LLM_MODEL` + `LLM_API_KEY` 环境变量；或 `POST /api/agent/profile {name, define:{provider:"openai", baseUrl, model}}` |

**接口**（hub 代理在 `/api/agent/*`，Agent 进程本身在 :8002，由 hub 自动启动，`--no-agent` 可关）：

| 接口 | 作用 |
|---|---|
| `POST /api/agent/run {"instruction":"找到球","wait":true}` | 一句话任务（新任务会打断正在执行的任务） |
| `POST /api/agent/plan {"steps":[{"do":"turn","degrees":90},{"do":"move","direction":"forward","distance":1}],"wait":true}` | 外部规划器（别的大模型/程序）直接下发技能序列 |
| `POST /api/agent/skill {"name":"approach","args":{"label":"ball"}}` | 单个原子能力 |
| `POST /api/agent/stop`、`GET /api/agent/status`、`GET /api/agent/events`（SSE，每一步实时推送） | |

MCP 服务器新增 `execute_plan`（一次下发整段技能序列，最快）和 `car_task`（交给车侧 Agent），所以 Claude Code 这类
MCP 客户端也可以直接当“远端大模型”来编排。

**开真车**：`node agent/server.js --esp http://<小车IP> --no-sim`。真车没有编码器/IMU，此时没有闭环位姿，
自动就是老车模式：按标定模型计时的开环（先跑 `node tools/calibrate.js --esp http://<小车IP> --measure manual --write`，用卷尺量几次，结果写进 `config.json` 的 `model`），感知自动用 YOLOX
跑在 ESP32 的 `/stream` 上（相机安装参数在 `config.json` 的 `camera` 里改）。接上 IMU/编码器后，在 `agent/car_io.js` 里提供位姿源即可恢复闭环。

**老车模式**：老车没有任何回传：没有位姿、车速、受阻检测、前方测距。面板“车况”选“老车”（或 `POST /api/agent/car_mode {"mode":"legacy"}`，
启动参数 `--car-mode legacy`，`config.json` 的 `carMode`）后，Agent 收不到这些仿真真值，只剩摄像头画面（YOLOX，simcam 不可选）和
标定过的速度模型：

- `move` / `turn` 按时间开环走；`go_to`、`approach`、`find` 用推算位姿 + 单目测距；坐标从切换那一刻的位置重新算起，物体记忆清空。
- 状态里“前方障碍”写“未知（没有距离传感器）”，大模型不会把“没测到”当成“前面是空的”。
- 没有反射停车：撞上东西车会顶着走完这一段。误差会一路累积，走得越长越偏；看到目标时会按画面重新对准。
- 内置模型是用 `tools/calibrate.js` 在标准仿真车上量的；真车务必自己标定一次。
- `{"mode":"full"}` 切回完整传感器。
- 没有 YOLOX 模型文件时会拒绝切换（先跑 `node agent/vision/get_model.js`）。默认用原版模型，仿真里的足球等它认不出，要在“感知”里选仿真微调版。

**注意**：完整传感器模式下，仿真里的位姿和前向测距是“理想传感器”（物体识别不是，见下节）；主机 CPU 被占满时（例如再开一个软件渲染的 3D 页面）仿真自己的 1 kHz 时钟都会卡顿，动作会变慢变抖。

## 自动化测试

```
node tests/run_tests.js            # 全部用例（仿真没开会自动启动）
node tests/run_tests.js motion     # 只跑名字含 motion 的（"a|b" 表示含 a 或 b）
node tests/run_tests.js health --soak 30   # 30 分钟稳定性
```

覆盖：所有按键/摇杆方向与引脚、速度档、加减速、微调、/stop、撞墙被挡、推轻箱/推不动重箱、延迟、
视频流帧率与分辨率、摄像头卡死、物体识别、语音模块、丢字节故障复现、录制回放、网页点击端到端；
Agent：转向/直行/go_to 精度、规则直达、找球并靠近、模型流式执行（`tests/mock_llm.js` 模拟模型，不需要 key）、反射停车后重新规划、停止打断、本机 Claude Code CLI 后端（`tests/fake_claude.js` 代替 CLI，检查调用参数和 stream-json 协议）。
户外公园：场景加载与物理步长预算、不同地面的附着与阻力、爬坡、陡坡爬不上、掉沟、坡上停车溜车、撞栅栏桩报物件名、
Agent 闭环过桥、找停车标志并停在它前面（标志牌近处出画、不开过头）。
写实地图：布局检查、五张新地图的物理预算 / 相机帧率 / 可见物体、路缘和坡道、撞到东西报名字；老车模式：真值不外泄、开环精度、只靠摄像头找球。
仿真到真车：域随机化可复现、6 辆随机车上的技能精度、弱网/断网/里程计中断/ToF 失效/电池掉压/相机延迟丢帧下的 Agent 行为、
行驶日志回放与参数拟合、标定后的开环精度、微调检测器对比原版。
结果写到 `tests/results.json`，详细数据见 [REPORT.md](REPORT.md)。

## 目录

| 路径 | 内容 |
|---|---|
| `stm32_sim/` | STM32 的“硬件”：外设寄存器映射到真实地址、StdPeriph 函数、USART/TIM/GPIO/RCC 模型、FreeRTOS Win32 移植 |
| `esp32_sim/` | ESP32 的“硬件”：Arduino 核心、Wi‑Fi/WebServer（Winsock）、LittleFS/SD 映射到目录、esp_camera |
| `hub/` | 物理世界（`lib/world.js`、`lib/car_model.js`、`lib/scenes.js`、户外公园 `lib/outdoor.js`、写实场景 `lib/realscenes.js`）、进程管理、API、网页（`web/`，写实渲染 `web/real3d.js`、户外渲染 `web/outdoor3d.js`，Sculta 资产 `web/assets/`） |
| `agent/` | 大模型 Agent：`vision/`（检测器、单目测距、跟踪）、`car_io.js`（执行/位姿/相机流）、`skills.js`（原子能力）、`planner.js`（提示词、流式解析、规则直达）、`llm.js`（本地/云模型）、`agent.js`（循环）、`server.js`（:8002） |
| `tools/` | 1 kHz 时钟、MCP 服务器、`calibrate.js`（标定）、`drive_log.js`（行驶日志：录制/回放/拟合）、`dataset/`（自动标注 + YOLOX 微调）、`outdoor/`（用 Sculta 生成户外资产）、`mission/`（任务录像：录制 + 渲染第一视角视频）、`realistic/`（写实素材：下载、减面、打包、出图）、`map/`（生成交互地图 `hub/web/map.html`） |
| `tests/` | 自动化测试 |
| `build.js` | 编译脚本（输出 `dist/bin/stm32_sim.exe`、`esp32_sim.exe`、`simclock.exe`） |

### 车载感知：相机 → 检测框 → 单目测距（不用真值）

Agent 只能通过车载感知知道物体在哪（`agent/vision/`），跟真车一致：

```
相机帧（MJPEG 流，记下拍摄时刻）──▶ 检测器：只输出 类别 + 置信度 + 2D 框
                                       │
                                       ▼
            单目测距 monoRange()：框底边中点的射线与地面求交（相机高 16.5 cm、俯 6°、焦距由视场角算）；
            框底被画面截断时改用类别尺寸先验（框高 ↔ 物体实际高度）；框顶被截断时（近处的高标志牌）改用宽度先验，
            没有宽度先验就只用来确认已有跟踪、不更新距离；方位 = 框中心的水平角
                                       │
                                       ▼
            用“拍摄时刻”的位姿把检测转成世界坐标 ──▶ 跟踪器：同类、距离门限内关联，平滑，
            连续 2 帧才算确认（滤掉单帧误检），离开视野保留 20 s ──▶ look / find / approach / 物体记忆
```

两个可切换的检测器后端（面板里“感知”下拉框，或 `POST /api/agent/perception {"backend":"yolox"}`；`config.json` 的 `perception`）：

| 后端 | 是什么 | 用在哪 |
|---|---|---|
| `yolox` | YOLOX-tiny（Megvii，Apache-2.0，COCO 80 类）ONNX，onnxruntime-node 在 CPU 上跑真实的相机 JPEG，约 45–80 ms/帧 | 真车默认；仿真里也能用 |
| `simcam` | 仿真专用的“相机检测器模型”：只取渲染器算出的物体剪影 2D 框和类别，再加传感器误差——被遮挡/太小/在画面边缘的物体会漏检，框有抖动，偶尔认错类别、偶尔凭空多一个框。**不给距离、方位、坐标** | 仿真默认（仿真画面是玩具风格，YOLOX 认不全） |

无论哪个后端，距离和方位都由同一套单目测距从 2D 框算出来，所以测距误差是真实的。真值只用在评测脚本里打分：

```
node tests/vision_eval.js --backend simcam      # 或 --backend yolox；随机 60 个位姿，与渲染器真值比对
```

仿真客厅随机 60 个位姿的实测（`tests/vision_eval.js`）：

| | 召回 | 精确率 | 测距相对误差 p50 / p90 | 方位误差 p50 |
|---|---|---|---|---|
| simcam | 0.63 | 0.93 | 12% / 41% | 0.7° |
| YOLOX-tiny | 0.13 | 0.48 | 10% / 46% | 0.3° |

YOLOX 在仿真画面上只稳定认得椅子和玩具熊（2.6 m 处测距误差 5–10%），球、沙发、电视、狗、植物等几乎都认不出或认错
（球被认成钟、狗被认成飞机）——渲染出来的物体太“玩具”，这是仿真和真实之间的域差，不是测距的问题。真车拍到的是真实物体，
YOLOX 会好得多。用仿真自动标注的图片微调 YOLOX 见下面“仿真到真车”第 3 节；测距以后可以加 ToF 融合。

模型文件不进仓库：`install.cmd` 会自动下载，或手动 `node agent/vision/get_model.js tiny`（校验 SHA-256，放到 `agent/models/`）。
没有模型时仿真照常可用（simcam），相关 YOLOX 测试会跳过。

## 任务录像：大模型完成复杂任务的第一视角视频

录下一次完整的 Agent 任务，再渲染成带叠加层的第一视角视频（1280×720，25 fps，MP4）：

```
node tools/mission/record.js --task tools/mission/tasks/park_patrol.json      # 用本机 Claude 跑任务并录制 → recordings/mission_<时间>/
node tools/mission/render.js recordings/mission_<时间>                        # 渲染 → 同目录 mission.mp4
```

- **录制**（`record.js`）只旁听，不打扰 1 kHz 仿真：hub 的 viewer WebSocket（车和物体位姿 30 Hz、HUD 状态 10 Hz）、Agent 的
  SSE 事件（每次规划的提示词、流式输出、首字/总耗时、token 数；每个原子能力的开始/结束/结果）、ESP32 真实 MJPEG 流
  （小车真正发出的 320×240 画面）、`/api/metrics`（2 Hz）。任务文件给出场景、起点、模型和一句话指令。
- **渲染**（`render.js` + `hub/web/mission.html`）：无头 Edge 按录下的位姿逐帧重放车载相机（全分辨率渲染，逐帧驱动，
  渲染快慢不影响视频时间轴），再用 OpenCV 编码（`encode.py`，本机已装的 `opencv-python`）。画面布局：
  - 左：第一视角大画面，左上任务，右上任务计时 / 仿真时间，左下当前原子能力和参数，规划时中央显示“Claude 规划中…”，结束时显示结果；
  - 下：速度、航向、俯仰/横滚、地面材质、四轮转速、物理步长、指令→GPIO 时延、里程；
  - 右：大模型每一轮的输出（按真实首字/结束时刻逐字出现，标出首字、总耗时、token），原子能力调用列表（运行中 / ✔ / ✘ + 结果），
    累计调用统计，ESP32 实拍流小窗，俯视轨迹图。

示例任务 `park_patrol.json`（户外公园巡检）：找到消防栓停在 0.5 m 处 → 找停车标志靠近到约 1 m → 到桥头对正、过 1 m 宽的木桥到对岸 →
原路返回 → 回广场找足球停在 0.3 m 处 → 汇报。本机 Claude（Opus，订阅）完成实录：129 s，10 次规划，29 次原子能力调用；
途中两次被溪岸卡住、一次在桥上偏到桥栏，都由大模型看结果后自己换路线 / 后退横移纠正，最后如实汇报（停车标志出画后“相机未再确认”）。

## 户外公园：80×80 m 自然地形 + Sculta 资产

场景下拉框选“户外公园”（`POST /api/scene {"name":"outdoor_park"}`）。小车在中央碎石广场上，面朝东：

| 区域 | 位置 | 小车遇到什么 |
|---|---|---|
| 碎石广场 | 原点，半径 7 m | 长椅、野餐桌、消防栓、停车标志（东路口）、垃圾桶、小鸟、球、狗、纸箱、0.2 m 高的木坡道（0, -6），北边一排栅栏（车能从横杆下钻过，撞桩会停） |
| 土路 | 半径 18 m 的环路 + 往东的直路 | 土路附着好、阻力小 |
| 排水沟 + 木桥 | 沟沿 x ≈ 13 南北贯穿，深 0.45 m，沟底是泥；东路在 (13, 0) 过桥 | 掉进沟里出不来；桥面宽 1.1 m，开环直行会偏出桥面，闭环保持航向能过 |
| 山坡 | (22, -18)，高 2.4 m，坡度约 12° | 爬得上去，侧坡会横滑 |
| 土丘 | (-21, 19)，坡度 25–30° | 爬不上去，会被挤偏 |
| 沙坑 | (-14, -14)，半径 4.5 m | 滚动阻力大，同样占空比慢约 15% |
| 西北树林 | x、z < -6 | 约 100 棵松树，树干是障碍 |
| 其余草地 | — | 橡树、大石头、灌木、树桩、倒木（固定），小石头、树枝（树枝能推动） |
| 边界 | 距中心 37–40 m | 土堤把车挡在场内 |

坐标里 z < 0 是北。场景整体由一个种子生成（`hub/lib/outdoor.js`）：`POST /api/randomize {"seed":5,"layout":true}`
会换一整套地形起伏和物件分布（广场道具、沟、桥、山坡位置不变，测试才有依据），`{"reset":true}` 回到种子 1。

**物理。** 地面是 0.5 m 网格的高度场，渲染和物理用同一份采样。地面分草地 / 土路 / 碎石 / 泥 / 沙五种材质（1 m 一格），
各自有附着系数（相对室内地板）和滚动阻力，车轮按自己脚下的材质受力。在坡上，法向力按坡度减小，驱动力沿车身平面作用。
`GET /api/state` 的 `car.ground`（四个轮子下面的材质）、`pitchDeg`、`rollDeg`、`pos[1]`（海拔）可以直接读；页面“小车”一栏也显示。
一个真车上同样会有的现象：固件“停车”只是让 L298N 把电机短接刹车，没有保持力矩，停在 12° 的坡上车会慢慢往下溜（3 秒约 0.3 m）。

**资产。** 31 种物件由 [Sculta](https://github.com/wrong-nebula/sculta)（纯 Rust 的无头多面体建模引擎，npm 包 `sculta-3d`）建模，
每种是一段 Sculta-Pipe 参数化脚本，变体由带种子的随机数生成：

```
cd tools/outdoor && npm install && node build_assets.mjs     # 约 3 s
```

输出 `hub/web/assets/outdoor.glb`（全部物件，共约 4600 个三角形）、`outdoor_manifest.json`（每个物件的标签、质量、
碰撞件的三角形或凸包点）、`tools/outdoor/assets.sculta`（生成出来的 Sculta 源码）和 `preview_*.png`（Sculta 渲染的总览图）。
改资产就改 `build_assets.mjs` 里的脚本再跑一遍；hub 和网页只读这两个文件。

**性能。** 1 kHz 物理每步约 0.5–0.7 ms（室内约 0.25 ms）。做法：
- 所有固定物件（约 350 个石头、树干、长椅……）合并成一个三角网格碰撞体。Rapier 对每个碰撞体每步都有约 2.5 µs 的固定开销，
  逐个建会多花约 1 ms。碰撞时按离车最近的物件报名字（`contacts` 里是 `fence1`、`rock_big_a_12` 这类 id）。
- 固定物件之间、固定物件和地面之间不做碰撞检测（碰撞分组）。
- 50–100 kg 的倒木小车推不动，按固定物件处理；能推动的树枝、球、纸箱一开始处于睡眠状态，被碰到才参与计算。
- 渲染：地形切成 10 m 一块（视锥裁剪），不带标签的固定物件按 20 m 分块合批绘制，车载相机加雾、远裁剪面约 45 m，阴影跟着车走。

## 写实地图

八个场景都用真实扫描 / 建模的家具、PBR 材质、环境光、接触阴影渲染。素材全部来自 Poly Haven（CC0，清单见
[tools/realistic/SOURCES.md](tools/realistic/SOURCES.md)），减面压缩后约 32 MB，随仓库一起。

![八张地图](docs/maps/overview.jpg)

| 场景 | 大小 | 有什么 | 对小车的看点 |
|---|---|---|---|
| `living_room` 客厅 | 6×5 m | 桌椅、沙发、电视、玩具、门窗、地毯 | 碰撞体跟以前完全一样，旧测试、旧日志仍可比 |
| `test_track` 测试场 | 8×8 m | 空地、挡墙、轻箱 / 重箱 | 标尺地面，量精度用 |
| `outdoor_park` 户外公园 | 80×80 m | 起伏地形、树林、沟、桥 | 见“户外公园” |
| `apartment` 公寓 | 12×9 m | 客厅、厨房、卫生间、书房、卧室、过道 | 穿门、过门槛（8 mm）、地毯 / 瓷砖 / 木地板 |
| `office` 办公室 | 14×10 m | 工位、会议室、休息区、茶水间 | 地毯、椅子腿丛、地面线槽 |
| `warehouse` 仓库 | 24×16 m | 四排重型货架、装卸平台、工具区 | 长通道、重复景物、上平台的坡道 |
| `supermarket` 超市 | 18×14 m | 十组货架、冷柜、果蔬台、收银台 | 瓷砖、窄通道、长得一样的货架 |
| `city_block` 城市街区 | 50×50 m | 十字路口、店铺、停车场、口袋公园 | 12 cm 路缘上不去，只能走路口的坡道 |

- 切换：网页“场景”下拉框，或 `POST /api/scene {"name":"apartment"}`。`POST /api/randomize {"layout":true}` 会把能推动的东西换位置，家具不动。
- 地面按材质有不同附着和滚阻（木地板、瓷砖、地毯、水泥、沥青、人行道），`GET /api/state` 的 `car.ground` 能读到。**数值是估计的**，没有实测。
- 碰撞体是模型的低处体块，小车能从桌子底下、椅子腿之间钻过去；撞到东西 `contacts` 报物件名。
- 两档画质：浏览器用高画质；车载摄像头在 CPU 上软件渲染，用轻量版（低模、球谐环境光、只画视野内的东西）。帧率见 [REPORT.md](REPORT.md) 第 9 节。
- 程序化建模、不是扫描素材的：狗、玩具熊、足球、瓶子、杯子、电视、马桶、冰箱、浴缸、货架、楼房。

改素材或加场景：

```
cd tools/realistic && npm install
node fetch.mjs && node build_all.mjs        # 下载原始素材（约 900 MB，只在本机 cache/）→ 减面压缩到 hub/web/assets/real/
node shoot.mjs <输出目录> apartment lite     # 不开仿真器直接看场景（lite | high，加 orbit 看全景）
cd ../.. && node tests/check_scenes.js      # 布局检查：不穿插、起点空着、每个房间都开得到
node tools/realistic/shoot.mjs hub/web/assets/map apartment high photo && node tools/map/build_map.js   # 更新交互地图
```

新场景写在 `hub/lib/realscenes.js`。

## 交互地图与第一人称驾驶

`hub/web/map.html` 是一个单文件的交互地图（内嵌 Three.js 和场景数据，约 2 MB；俯视实景图在旁边的 `assets/map/`）：直接双击打开即可离线看，这时 3D 视角只有简单形体；仿真运行时打开
<http://127.0.0.1:8000/map.html> 会自动连上 hub，3D 视角也用写实模型。

- 默认进入第一人称，顶部切换八个场景。用 WASD 或方向键前进、倒退、转向，按住 Shift 加速。拖动环顾，双击回正，V 切换跟车视角，R 返回起点。
- 自由驾驶在浏览器本地运行，按地形高度和简化碰撞轮廓移动，不能推动物体。连接 hub 并选择同一场景后，点击“跟随仿真小车”可查看实际仿真位姿，驾驶键不会向固件发送指令。
- 点击“平面”使用以下工具。拖动平移、滚轮缩放，`F` 适配窗口。浏览器无 WebGL 2 时自动使用平面视图。默认显示按比例的实景俯视图，可在“图层”里关掉看示意图。
- 户外公园的地面可按 **材质**（草地 / 土路 / 碎石 / 泥地 / 沙地，图例里有抓地和滚阻）、**高程**、**坡度** 着色，叠加 0.25 m 等高线。
- 鼠标悬停：左下角显示坐标、地面高度、坡度、材质；物体弹出名称和是否可推动。点击物体看详情（位置、朝向、尺寸、高度、质量、离起点距离）。
- 右侧可按类别隐藏物体、按名称 / id 查找并飞过去；“只显示碰撞轮廓”只画小车会撞到的部分（如树只剩树干）。
- `R` 测距：点两点得到距离、方位、高差，户外还画出沿线的高程剖面和最大坡度（> 20° 提示小车爬不上）。
- 连接仿真后：实时显示小车位置、朝向、速度和轨迹，可动物体跟着移动；hub 换场景地图跟着换。右键地图可以
  “把小车放到这里”（`/api/reset`）或“在仿真中加载这个场景”（`/api/scene`）。

首次构建先执行 `npm ci --prefix hub`。场景、模型或渲染代码改动后重新生成：`node tools/map/build_map.js`。无头测试：`node tools/map/test_map.mjs`
（用 Edge 的 DevTools 协议检查驾驶、转向、碰撞、视角切换、悬停、查找、测距、着色、切场景；hub 在跑时再测实时位置、右键放车和切场景）。

## 仿真到真车：没有真车时能先做的准备

页面右侧“仿真 → 真车”面板可以一键随机一辆车/一个房间、勾选各种故障，然后用上面的 Agent 面板下指令看它怎么应对。
下面每一项都有自动化测试（`node tests/run_tests.js "randomize|robustness|fault|drive log|calibrate|vision"`）。

### 1. 域随机化：不让 Agent 只适应一辆“标准车”

`POST /api/randomize {seed, strength?, physics?, network?, appearance?, layout?}`（都不写 = 四项全随机；同一种子完全复现）：

| 项 | 随机什么（strength 1 时的范围） |
|---|---|
| physics | 地面附着 μ 0.38–0.8、滚动阻力、电池 10.2–12.6 V、L298N 压降 1.5–2.8 V、电机间差异 0–8%、减速箱摩擦 ×0.6–1.8、电机强弱 ×0.85–1.12、整车质量 ×0.9–1.2 |
| network | Wi‑Fi 单向延迟 1–25 ms、抖动 0–20 ms、重传 0–2% |
| appearance | 天光/阳光强度、色温、方向，曝光，传感器噪声，地板/墙/物体颜色 |
| layout | 可移动物体和小家具重新摆放（桌子、沙发、电视只小幅平移）；公寓、办公室等新地图只移动推得动的东西 |

实测：6 辆随机车上闭环技能的最差误差：转 90° 2.4°，直行 1 m 6 cm，go_to 7.6 cm（全部通过）。

### 2. 故障注入：链路、传感器、电源出问题时 Agent 怎么办

`POST /api/fault {...}`（`{clear:true}` 全部清除，`GET` 查看当前）。Wi‑Fi 故障加在一个模拟无线链路上：ESP32 固件现在监听内部端口
（9001 / 9080），对外的 8001 / 8080 由 hub 逐字节转发（`hub/lib/wifi.js`，在独立线程里跑，不加故障时每个请求约多 2.5 ms），所以网页、Agent、测试走的都是这条“无线”。
不需要这层时 `hub.js --no-wifi-model` 让固件直接监听对外端口（Wi‑Fi 故障随之不可用）。

| 故障 | 参数 | Agent 的应对（本次新增的处理加粗） | 测试结果 |
|---|---|---|---|
| 弱网 | `wifi:{latencyMs, jitterMs, lossProb}` | **2 s 一次链路心跳测往返时间；停车预测提前一个单程延迟；链路差时自动降速（p90 > 70 ms 最高 6 档，> 150 ms 最高 4 档），转向修正改用最低档；航向微调命令不再阻塞控制环**；弱网时不学习惯性参数 | 60±40 ms、2% 重传：转 90° 误差 1–4°，走 0.8 m 误差 1–9 cm |
| Wi‑Fi 断开 | `wifi:{down:true}` | **命令 0.9 s 超时即报告；停车发不出去就在后台一直重发 `/stop`，恢复后再补发两次（断网期间积压的旧命令可能晚到）** | 断网 1.5 s 期间车继续跑（固件保活重发、没有失联停车，见 REPORT 第 3 节第 5 条）；恢复后 15–60 ms 停车 |
| 里程计中断 | `odomDropout` | **闭环运动中位姿流停了就反射停车**；航位推算接着最后一个实测位姿 | 停在中断后约 0.5 s 处 |
| ToF 失效 | `tof:"dead"`/`"stuck"`、`tofNoiseM` | 前向测距没了，靠“轮子在转、车不动”反射 | 撞墙后约 0.35 s 停车 |
| 电池掉压 | `battery:{voltage, rInt}` | 闭环按距离停，只是变慢 | 9.6 V 带内阻：1.2 m 落点误差 4 cm，用时 1.3 → 1.5 s |
| 相机延迟/丢帧/卡死 | `cameraDelayMs`、`cameraDropProb`、`cameraFrozen` | 检测结果带拍摄时刻，用当时的位姿换算；**1.5 s 没有画面就不再盲找/盲开** | 晚 250 ms + 丢 30% 帧仍能找到球并停在球前 |
| 陀螺零偏 | `gyroBiasDegS` | （给以后接 IMU 用：航向随时间漂移） | — |
| 串口丢字节 / STM32 掉电 | `uartDrop*`、`stm32Reset` | 固件问题复现（已有） | — |

顺带修掉两个真车上同样会出现的问题：

- **固件速度档是共享状态**：手机页面、复位键（select → `J`）、标定工具都会改它，Agent 却以为还是自己上次设的档，
  于是“慢速原地扫描找物体”实际转得飞快、检测器来不及确认。现在 Agent 3 秒没发命令就认为档位未知，扫描前总是先归位
  （连按 8 次减速到 1 档，固件在 1 档封顶，再升到目标档）。
- **扫描转速跟着帧率走**：保证物体在约 55° 视野里停留 4 个处理帧（2 帧确认），相机慢、丢帧时自动转得更慢。

### 3. 检测器：用仿真自动标注的图片微调 YOLOX

```
node tools/dataset/gen.js --train 2000 --val 240 --per-layout 10   # 约 9 分钟：7 个场景，每 10 张换一次随机布局 + 光照，标注来自渲染器
python tools/dataset/finetune.py                         # CPU 上约 25 分钟：只训检测头，输出 agent/models/yolox_tiny_sim.onnx
node tests/vision_eval.js --model agent/models/yolox_tiny_sim.onnx   # 在没参与训练的默认客厅上评测
```

- 训练依赖（只在训练时需要，CPU 版即可）：`pip install torch onnx onnx2torch onnxruntime opencv-python numpy`。
- `gen.js` 用 `/api/capture` 取同一帧的图像和物体剪影框，40% 以上可见的 COCO 物体是正样本，被遮挡/太小的标成“忽略”
  （训练时既不奖励也不惩罚）。默认客厅布局不进训练集，留作测试。
- `finetune.py` 把 ONNX 转成 PyTorch（onnx2torch），冻结主干，按 YOLOX 的做法（SimOTA 分配、IoU 感知的分类目标、
  objectness BCE、1 − IoU² 框损失）训练三个尺度的检测头，再导出成输入输出完全相同的 ONNX，`detector.js` 不用改。
  真车上用手机/视频流拍的照片按同样的 JSON 格式标好，也能直接拿来训。
- 用法：面板“感知”选“YOLOX 仿真微调版”，或 `POST /api/agent/perception {"backend":"yolox","model":"yolox_tiny_sim"}`。

本次结果（2026-12-22 换写实画面后重训：2000 张训练 + 240 张验证，CPU 12 轮约 25 分钟；测试用没参与训练的默认客厅，随机 60 个位姿，`tests/vision_eval.js`）：

| | 召回 | 精确率 | 测距相对误差 p50 / p90 | 方位误差 p50 |
|---|---|---|---|---|
| YOLOX-tiny 原版 | 0.32 | 0.53 | 8% / 32% | 0.9° |
| 旧微调版（在旧画面上训练） | 0.86 | 0.61 | 8% / 53% | 1.3° |
| YOLOX-tiny 仿真微调（重训） | **0.78** | **0.83** | 8% / 29% | 0.8° |
| simcam（仿真检测器模型，对照） | 0.59 | 0.94 | 11% / 32% | 0.7° |

验证集（7 个场景混合）mAP50 0.36 → 0.76。画面变写实后，原版模型的召回从 0.14 升到 0.32；足球、狗、电视仍是程序化模型，原版基本认不出。
旧微调版在新画面上误检多，所以重训。模型文件不进仓库（`agent/models/` 被忽略），换电脑要按上面的命令重新训练。

**注意**：这个模型只在仿真画面上更好，它学的是仿真渲染，不是照片。真车请用原版模型，或者用真车照片再微调；
这一步验证的是“数据 → 训练 → 部署 → 评测”这条流水线。

### 4. 行驶日志：真车数据回到仿真里对比

```
node tools/drive_log.js run --script square --esp http://<小车IP> --measure manual   # 真车跑固定脚本，最后量终点位置
node tools/drive_log.js replay recordings/drive-xxx.json                              # 仿真里同样的命令、同样的时序，比轨迹
node tools/drive_log.js fit recordings/drive-xxx.json --params supplyVoltage:9.5:12.6,mu:0.35:0.8   # 反推仿真参数
```

日志格式（`agent/drive_log.js`）：发给 ESP32 的每条命令及时刻 + 起点坐标系下的轨迹（有里程计时）+ 手量的位姿 `marks`。
Agent 的驾驶也能录：`POST /api/agent/record/start`、`/record/stop`。内置脚本：`square`（走方块）、`mecanum`（横移斜行）、`speeds`（变速）。

自测（仿真里假装有一辆 10.4 V 的“真车”）：同一辆车回放误差 1.8 cm；换成标准 12 V 车，误差 18.6 cm、路程多 20%；
`fit` 反推出 10.28 V，误差回到 1.6 cm。

### 5. car_io 后端：同一套技能开仿真车和真车

`agent/car_io.js` 拆成三块，每块都有仿真实现和真车实现：

| 部分 | 仿真 | 真车 |
|---|---|---|
| 执行 `EspHttpActuator` | ESP32 固件 `/cmd`、`/stop` | 同一个接口，`--esp http://<小车IP>` |
| 位姿 `WsOdometry` | hub 推的 100 Hz 位姿（`--odometry sim`） | 现在没有：开环 + 标定模型（`--odometry none`）。装上 IMU/编码器后，板子按同样的 JSON 推送 `{type:'odom', x, z, yaw, yawRate, vf, vr, speed, tof?}`，用 `--odometry ws://...` 接入，闭环技能直接可用 |
| 相机 | ESP32 `:8080/stream` | 同一个 |

`GET /api/agent/status` 的 `backend` 字段显示当前接的是什么，以及链路状态。

### 6. 标定：把真车的速度、转速、惯性量出来

```
node tools/calibrate.js --esp http://<小车IP> --measure manual --write     # 真车：每次跑完输入量到的厘米数/角度
node tools/calibrate.js --measure sim --write                               # 仿真：用真值量（验证方法）
```

每个动作跑两种时长，用 `距离 = 速度 × (时长 + 惯性)` 两式联立同时解出速度和惯性（启动滞后与滑行合在一起）。
得到各档速度、各档原地转速、横移/斜行/后退系数、停车惯性和不动的低档（死区），写进 `agent/config.json` 的 `model`；
开环技能会避开死区档。手动模式约 20 次测量。

自测：仿真里把车改弱（10 V，桥压降 2.6 V），标定 46 s；开环“前进 1 m + 左转 90°”：默认模型 0.57 m / 49°，标定后 0.99 m / 85°。

### 真车到手后的顺序

1. `tools/calibrate.js --measure manual --write`，得到开环模型（约 15 分钟）。
2. `tools/drive_log.js run --script square` 和 `mecanum` 各跑一次并量终点，`replay` + `fit` 把仿真参数对上真车。
3. 用对齐后的仿真复跑 `node tests/run_tests.js robustness`，再上真车：`node agent/server.js --esp http://<小车IP> --no-sim`。
4. 拍一些真车视频帧，按 `datasets/*/train.json` 格式标注，用 `finetune.py` 微调检测器。

## 和真车的差别（要知道的）

- 物理是近似：轮子按麦克纳姆滚子方向出力，电机按 12 V/333 rpm 直流电机模型，地面摩擦系数 0.55；
  电池掉压只在故障注入里有（内阻模型），地毯、瓷砖等地面的附着和滚阻是估计值。速度与真车会有出入，
  用 `tools/calibrate.js` 标定，用 `tools/drive_log.js fit` 对齐。
- 摄像头画面是实时 3D 渲染（扫描素材 + PBR 材质），比照片干净；车载相机离地 16 cm，coco-ssd 对“从地板仰视”的家具识别率有限
  （椅子、瓶子、玩具熊、球、电视能认出来）。
- 时间：固件跑在 Windows 线程上（FreeRTOS Win32 移植），抖动在毫秒级，真车是微秒级。
- 不包含：SLAM / 中心服务器、语音识别模块 ASR-PRO（可用 `/api/uart` 往 USART2 注入它会发的指令）、机械臂、ToF/IMU 实物
  （`/api/state` 里有基于真值的前向距离和陀螺数据，供以后接）。
