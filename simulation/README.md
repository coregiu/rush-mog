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
   - 场景：客厅（桌椅、沙发、电视、箱子、球、瓶子、杯子、植物、玩具熊、狗）/ 测试场（空地 + 挡墙 + 轻箱/重箱）。
   - 录制按钮：录下串口输入和轨迹，之后可以回放复现。

## 给程序/Agent 用的 API

所有能力都有 HTTP 接口（<http://127.0.0.1:8000/api> 列出全部）。常用的：

| 接口 | 作用 |
|---|---|
| `POST /api/esp/cmd {"msg":"button:up:down"}` | 走跟网页一样的路径给 ESP32 发指令（`stick:left-analog:uprt:5` 等） |
| `GET /api/state` | 真值：位置/朝向/速度/是否被挡住/接触物体/轮子/引脚/PWM/固件状态 |
| `GET /api/camera.jpg` | 当前摄像头画面（保证是请求之后渲染的帧） |
| `GET /api/detect` | 用 SD 卡里同一个 coco-ssd 模型识别当前画面 + 视野内物体真值 |
| `POST /api/reset {"x":0,"z":0,"yawDeg":90,"scene":true}` | 摆放小车 / 复位场景 |
| `POST /api/fault {...}` | 故障注入：丢串口字节、丢一个 `\n`、摄像头卡死 |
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
| `find` | 慢速原地转，检测器连续跑在视频流上，同一物体连续 2 帧确认后停、正对它 | 球约 0.3 s（已在视野内），椅子（YOLOX）约 2 s |
| `approach` | 找到→对准→开过去，边开边更新目标位置，偏了重新瞄准；最后十几厘米交给前向 ToF，停在物体前 gap 米并正对 | 1.3 m 到球前 2–3 s，停距 ±2 cm |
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
技能退化为按标定模型计时的开环（`config.json` 里的 `model.speed` / `model.spin` 用真车实测填），感知自动用 YOLOX
跑在 ESP32 的 `/stream` 上（相机安装参数在 `config.json` 的 `camera` 里改）。接上 IMU/编码器后，在 `agent/car_io.js` 里提供位姿源即可恢复闭环。

**注意**：仿真里的位姿和前向测距仍是“理想传感器”（物体识别不是，见下节）；主机 CPU 被占满时（例如再开一个软件渲染的 3D 页面）仿真自己的 1 kHz 时钟都会卡顿，动作会变慢变抖。

## 自动化测试

```
node tests/run_tests.js            # 全部用例（仿真没开会自动启动）
node tests/run_tests.js motion     # 只跑名字含 motion 的
node tests/run_tests.js health --soak 30   # 30 分钟稳定性
```

覆盖：所有按键/摇杆方向与引脚、速度档、加减速、微调、/stop、撞墙被挡、推轻箱/推不动重箱、延迟、
视频流帧率与分辨率、摄像头卡死、物体识别、语音模块、丢字节故障复现、录制回放、网页点击端到端；
Agent：转向/直行/go_to 精度、规则直达、找球并靠近、模型流式执行（`tests/mock_llm.js` 模拟模型，不需要 key）、反射停车后重新规划、停止打断。
结果写到 `tests/results.json`，详细数据见 [REPORT.md](REPORT.md)。

## 目录

| 路径 | 内容 |
|---|---|
| `stm32_sim/` | STM32 的“硬件”：外设寄存器映射到真实地址、StdPeriph 函数、USART/TIM/GPIO/RCC 模型、FreeRTOS Win32 移植 |
| `esp32_sim/` | ESP32 的“硬件”：Arduino 核心、Wi‑Fi/WebServer（Winsock）、LittleFS/SD 映射到目录、esp_camera |
| `hub/` | 物理世界（`lib/world.js`、`lib/car_model.js`、`lib/scenes.js`）、进程管理、API、网页（`web/`） |
| `agent/` | 大模型 Agent：`vision/`（检测器、单目测距、跟踪）、`car_io.js`（执行/位姿/相机流）、`skills.js`（原子能力）、`planner.js`（提示词、流式解析、规则直达）、`llm.js`（本地/云模型）、`agent.js`（循环）、`server.js`（:8002） |
| `tools/` | 1 kHz 时钟、MCP 服务器 |
| `tests/` | 自动化测试 |
| `build.js` | 编译脚本（输出 `dist/bin/stm32_sim.exe`、`esp32_sim.exe`、`simclock.exe`） |

### 车载感知：相机 → 检测框 → 单目测距（不用真值）

Agent 只能通过车载感知知道物体在哪（`agent/vision/`），跟真车一致：

```
相机帧（MJPEG 流，记下拍摄时刻）──▶ 检测器：只输出 类别 + 置信度 + 2D 框
                                       │
                                       ▼
            单目测距 monoRange()：框底边中点的射线与地面求交（相机高 16.5 cm、俯 6°、焦距由视场角算）；
            框底被画面截断时改用类别尺寸先验（框高 ↔ 物体实际高度）；方位 = 框中心的水平角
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
YOLOX 会好得多。下一步可以：用仿真自动标注（剪影框就是标签）的图片微调 YOLOX，或换更写实的模型/贴图；测距可以加 ToF 融合。

模型文件不进仓库：`install.cmd` 会自动下载，或手动 `node agent/vision/get_model.js tiny`（校验 SHA-256，放到 `agent/models/`）。
没有模型时仿真照常可用（simcam），相关 YOLOX 测试会跳过。

## 和真车的差别（要知道的）

- 物理是近似：轮子按麦克纳姆滚子方向出力，电机按 12 V/333 rpm 直流电机模型，地面摩擦系数 0.55；
  没有建模电池掉电、地毯、轮子打滑的细节差异。速度与真车会有出入，建议后续用真车实测标定。
- 摄像头画面是程序化 3D 渲染，不是照片；车载相机离地 16 cm，coco-ssd 对“从地板仰视”的家具识别率有限
  （椅子、瓶子、玩具熊、球、电视能认出来）。
- 时间：固件跑在 Windows 线程上（FreeRTOS Win32 移植），抖动在毫秒级，真车是微秒级。
- 不包含：SLAM / 中心服务器、语音识别模块 ASR-PRO（可用 `/api/uart` 往 USART2 注入它会发的指令）、机械臂、ToF/IMU 实物
  （`/api/state` 里有基于真值的前向距离和陀螺数据，供以后接）。
