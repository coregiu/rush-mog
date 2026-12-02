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

## 自动化测试

```
node tests/run_tests.js            # 全部用例（仿真没开会自动启动）
node tests/run_tests.js motion     # 只跑名字含 motion 的
node tests/run_tests.js health --soak 30   # 30 分钟稳定性
```

覆盖：所有按键/摇杆方向与引脚、速度档、加减速、微调、/stop、撞墙被挡、推轻箱/推不动重箱、延迟、
视频流帧率与分辨率、摄像头卡死、物体识别、语音模块、丢字节故障复现、录制回放、网页点击端到端。
结果写到 `tests/results.json`，详细数据见 [REPORT.md](REPORT.md)。

## 目录

| 路径 | 内容 |
|---|---|
| `stm32_sim/` | STM32 的“硬件”：外设寄存器映射到真实地址、StdPeriph 函数、USART/TIM/GPIO/RCC 模型、FreeRTOS Win32 移植 |
| `esp32_sim/` | ESP32 的“硬件”：Arduino 核心、Wi‑Fi/WebServer（Winsock）、LittleFS/SD 映射到目录、esp_camera |
| `hub/` | 物理世界（`lib/world.js`、`lib/car_model.js`、`lib/scenes.js`）、进程管理、API、网页（`web/`） |
| `tools/` | 1 kHz 时钟、MCP 服务器 |
| `tests/` | 自动化测试 |
| `build.js` | 编译脚本（输出 `dist/bin/stm32_sim.exe`、`esp32_sim.exe`、`simclock.exe`） |

## 和真车的差别（要知道的）

- 物理是近似：轮子按麦克纳姆滚子方向出力，电机按 12 V/333 rpm 直流电机模型，地面摩擦系数 0.55；
  没有建模电池掉电、地毯、轮子打滑的细节差异。速度与真车会有出入，建议后续用真车实测标定。
- 摄像头画面是程序化 3D 渲染，不是照片；车载相机离地 16 cm，coco-ssd 对“从地板仰视”的家具识别率有限
  （椅子、瓶子、玩具熊、球、电视能认出来）。
- 时间：固件跑在 Windows 线程上（FreeRTOS Win32 移植），抖动在毫秒级，真车是微秒级。
- 不包含：SLAM / 中心服务器、语音识别模块 ASR-PRO（可用 `/api/uart` 往 USART2 注入它会发的指令）、机械臂、ToF/IMU 实物
  （`/api/state` 里有基于真值的前向距离和陀螺数据，供以后接）。
