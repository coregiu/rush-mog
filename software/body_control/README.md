# Rush-MoG Body Control（STM32 底盘控制固件）

`software/body_control` 是 Rush-MoG 小车的 **STM32F103C8T6 底盘控制固件**，负责：

- 接收树莓派 Edge Server 通过 UART 下发的 ASCII 运动/配置命令；
- 驱动 L298N + 四路直流电机（方向 IO + 左右两组 PWM）；
- 采集四路 JGB37-520 增量编码器，计算轮速并周期上报 `$B` 遥测；
- 监测左前/右前两路 TCRT5000 悬崖传感器，触发后立即封锁运动并停车；
- 通过 PC13 LED 指示命令执行活动。

> 底盘与 ROS 2 的桥接在 [`software/edge_server`](../edge_server/README.md)：`edge_server_node` 负责把 `/cmd_vel` 转成 ASCII 命令，把 `$B` 遥测转成 `/odom`、`/joint_states`、`/base/status` 与 `/body/cliff_status`。

## 1. 总体架构

![body_control architecture](body_control_arch.png)

总体采用 **命令模式 + FreeRTOS 队列**：

- **Receiver（接收层）**：`ps2_receiver.c`（历史文件名，实际是 UART3 底盘接收器）在 USART3 中断中按换行切帧，生成 `struct command_context` 放入 `command_queue`；
- **Command / Controller（命令路由层）**：`command.c` 定义命令表、命令码与队列操作，`controller.c` 的 `execute_command()` 把命令码映射到模块并分发给执行器；
- **Executor（执行层）**：`motor_direct_executor` 控制 L298N 方向，`motor_pwm_executor` 控制 TIM3 PWM 档位；`arm_roboot_executor`、`audio_executor` 为保留/未启用模块；
- **FreeRTOS 任务层**：`CONSUMER_TASK` 从队列消费命令；`ENC_TLM` 周期发送编码器遥测；`CLIFF` 周期检查悬崖并执行安全封锁；
- **Driver / Protocol 层**：`src/src/driver/` 与 `src/src/protocol/` 提供 OLED、PCA9685、MPU6050、ToF、延时、软件 IIC、串口日志等底层代码，其中多数当前未启用（见 §2.5）。

### 1.1 数据流

```text
树莓派 Edge Server
        │  USART3 / 115200 8N1，ASCII 命令 + '\n'/'\r'
        ▼
  USART3_IRQHandler ──► command_queue ──► CONSUMER_TASK ──► execute_command()
                                                               │
                    ┌──────────────────────────────────────────┼──────────────────────────┐
                    ▼                                          ▼                          ▼
          motor_direct_executor                     motor_pwm_executor           arm/audio/legacy
          IN1..IN8 -> L298N 方向                    TIM3 CH3/CH4 -> 左右 PWM     （当前未启用）
                    ▲
                    │ motor_direct_executor_set_inhibit()
             cliff_sensor_task（10ms）
             PB3/PB4 -> 触发时：清空队列 + 封锁 + STOP

  encoder_sensor（PA0..PA7 EXTI 四倍频）
        └──► encoder_telemetry_task（50ms）
                    │
                    ▼
              USART3 TX：$B,<seq>,<uptime_ms>,<fl>,<fr>,<rl>,<rr>,<distance_mm>,<cliff_mask>\n
                    │
                    ▼
              树莓派 edge_server_node
```

### 1.2 启动初始化顺序

`main.c` 的启动顺序对引脚复用很关键：

```c
clock_init();          // HSE 8MHz -> PLL 72MHz，SysTick 1kHz
delay_init();
init_protocols();      // 初始化 PC13 LED
LED = 0;               // LED 点亮（低电平有效）作为启动指示
init_modules();        // 依次初始化各模块 + 创建 FreeRTOS 队列/任务
uart_log_start_info();
delay_ms(500);
LED = !LED;            // 500ms 后熄灭，再启动调度器
vTaskStartScheduler();
```

`init_modules()` 顺序：

1. `audio_receiver.init()`：USART2（PA2/PA3，9600），**历史遗留**；
2. `ps2_receiver.init()`：USART3（PB10/PB11，115200），底盘命令链路；
3. `motor_direct_executor.init()`：L298N 方向 IO；
4. `init_freertos()`：创建命令队列（1000 项）和 `CONSUMER_TASK`（优先级 2）；
5. `motor_pwm_executor.init()`：TIM3 PWM（PB0/PB1）；
6. `arm_roboot_executor.init()`：预留机械臂执行器；
7. `audio_executor.init()` 当前**被注释**（JQ6500 音频关闭）；
8. `encoder_sensor_init()`：PA0~PA7 编码器 EXTI + `ENC_TLM` 任务（优先级 1）；
9. `cliff_sensor_init()`：PB3/PB4 悬崖输入 + `CLIFF` 任务（优先级 3）。

> 注意初始化顺序：
> - `encoder_sensor_init()` 必须放在 `audio_receiver.init()` 之后：编码器占用 PA2/PA3，会覆盖 USART2 的复用配置；当前音频功能已停用，PA2/PA3 作为 FR 编码器使用；
> - `cliff_sensor_init()` 放在最后，PB3/PB4 复位后是 JTAG 引脚，初始化会关闭 JTAG、保留 SWD；之后 ST-Link 仍可通过 PA13/PA14 使用 SWD 烧录调试。

## 2. 硬件与引脚接口

### 2.1 MCU / 时钟 / 调试

| 项目 | 配置 |
| --- | --- |
| MCU | STM32F103C8T6（STM32F10X_MD，64KB Flash / 20KB SRAM） |
| 外部晶振 | 8MHz，PLL ×9 -> 72MHz |
| FreeRTOS | V8.2.3，1kHz tick，抢占式调度，heap 16KB，最大优先级 5 |
| 调试/烧录 | SWD：PA13（SWDIO）、PA14（SWCLK）；PA13/PA14 不受 JTAG 关闭影响 |
| LED | PC13，低电平点亮，每执行一条命令翻转一次 |

### 2.2 电机与 L298N

| 功能 | STM32 引脚 | 说明 |
| --- | --- | --- |
| IN1 | PA11 | 左前电机方向输入 |
| IN2 | PA10 | 左前电机方向输入 |
| IN3 | PA9 | 左后电机方向输入 |
| IN4 | PA8 | 左后电机方向输入 |
| IN5 | PB15 | 右前电机方向输入 |
| IN6 | PB14 | 右前电机方向输入 |
| IN7 | PB13 | 右后电机方向输入 |
| IN8 | PB12 | 右后电机方向输入 |
| ENL | PB0 | TIM3_CH3，左侧电机 PWM |
| ENR | PB1 | TIM3_CH4，右侧电机 PWM |

- PWM：TIM3 输出约 1kHz；档位 **0~9**，0=停止，9=100% 占空比（`MAX_PWM_RATE=9`，`DEFAULT_PWM_RATE=9`）；
- L298N 当前只有 **左右两路使能**，左前/左后、右前/右后分别共用 ENL/ENR，不是四轮独立调速；
- `motor_direct_executor.c` 中的 `VEHICLE_STATE_LIST[13][8]` 给出每个运动状态对应的 IN1~IN8 电平（顺序：`IN1..IN8`）：

| 状态 | 命令 | 含义 | IN1..IN8 |
| --- | --- | --- | --- |
| 0 | `0` | STOP | `00000000` |
| 1 | `1` | 前进 | `10101010` |
| 2 | `2` | 后退 | `01010101` |
| 3 | `3` | 左移 | `01101001` |
| 4 | `4` | 右移 | `10010110` |
| 5 | `5` | 左前 | `00101000` |
| 6 | `6` | 右前 | `10000010` |
| 7 | `7` | 左后 | `01000001` |
| 8 | `8` | 右后 | `00010100` |
| 9 | `9` | 原地左转 | `00001010` |
| 10 | `A` | 原地右转 | `10100000` |
| 11 | `B` | 左大转 | `10100101` |
| 12 | `C` | 右大转 | `01011010` |

### 2.3 编码器

| 编码器 | A/B 相引脚 | EXTI | 说明 |
| --- | --- | --- | --- |
| FL（左前） | PA0 / PA1 | EXTI0 / EXTI1 | 四倍频 |
| FR（右前） | PA2 / PA3 | EXTI2 / EXTI3 | 四倍频；与 USART2 复用冲突，音频关闭后使用 |
| RL（左后） | PA4 / PA5 | EXTI4 / EXTI9_5(line5) | 四倍频 |
| RR（右后） | PA6 / PA7 | EXTI9_5(line6/line7) | 四倍频 |

- 参数：`ENCODER_CPR=1320`（11PPR × 减速比 × 4 倍频），轮径 `125mm`；
- 引脚配置为内部上拉输入，A/B 双边沿 EXTI 中断；
- 方向修正：`src/inc/encoder_sensor.h` 中 `ENCODER_SIGN_FL/FR/RL/RR`，默认均为 `1`，镜像安装某轮时改为 `-1`；
- EXTI 抢占优先级 `4`，低于 USART3/命令接收（优先级 3），避免编码器边沿阻塞串口接收；
- `encoder_sensor_get_counts()` 在临界区中一次性读取四路累计计数。

### 2.4 UART 与悬崖传感器

| 接口 | 引脚 | 参数 | 用途 |
| --- | --- | --- | --- |
| USART3 | PB10=TX / PB11=RX | 115200 8N1 | 树莓派 Edge Server 底盘链路：接收命令 + 发送 `$B` 遥测 |
| USART2 | PA2=TX / PA3=RX | 9600 8N1 | JQ6500 音频（历史代码；当前被编码器 PA2/PA3 覆盖，音频未启用） |
| 悬崖左前 | PB3 | 输入上拉，默认高电平触发 | TCRT5000 DO |
| 悬崖右前 | PB4 | 输入上拉，默认高电平触发 | TCRT5000 DO |

悬崖触发宏在 `src/inc/cliff_sensor.h`：`CLIFF_LEFT_TRIGGER_LEVEL` / `CLIFF_RIGHT_TRIGGER_LEVEL`，默认均为 `1`（高电平=触发/无反射）；若模块 DO 为低有效，可独立改成 `0`。

### 2.5 当前启用 / 休眠的模块

| 模块 | 文件 | 当前状态 |
| --- | --- | --- |
| 底盘命令接收 | `ps2_receiver.c` | **启用**（USART3，115200；文件名保留历史命名） |
| 电机方向 | `motor_direct_executor.c` | **启用**（L298N IN1~IN8） |
| 电机 PWM | `motor_pwm_executor.c` | **启用**（TIM3 CH3/CH4，1~9 档） |
| 编码器/遥测 | `encoder_sensor.c` | **启用**（PA0~PA7 EXTI + UART3 遥测） |
| 悬崖保护 | `cliff_sensor.c` | **启用**（PB3/PB4，10ms 轮询） |
| 音频接收/执行 | `audio_receiver.c`、`audio_executor.c` | **关闭**：`audio_executor.init()` 被注释，且 PA2/PA3 已改作编码器；`K~P` 命令当前为 no-op（代码保留） |
| 机械臂执行器 | `arm_roboot_executor.c` | 预留桩实现，当前未接入舵机/无动作命令 |
| OLED/I2C | `driver/oled.c`、`protocol/iic.c` | 未初始化（`IIC_Init()` 在 `init_protocols()` 中被注释；且 PB10/PB11 已用于 USART3） |
| MPU6050 / ToF | `driver/mpu6050.c`、`driver/tof.c` | 代码保留，当前未初始化/未使用 |
| PCA9685 | `driver/pca9685.c` | 代码保留，当前未初始化 |

## 3. 主机侧接口协议（Edge Server ↔ STM32）

### 3.1 串口参数

| 项目 | 值 |
| --- | --- |
| 物理链路 | USART3：PB10(TX) / PB11(RX) |
| 波特率 | **115200**（`BODY_UART_BAUD_RATE`） |
| 数据格式 | 8 位数据、1 位停止位、无校验、无流控 |
| 编码 | ASCII |
| 帧结束 | `\n` 或 `\r`；`\r\n` 只产生一条命令，空行忽略 |
| 单条长度 | 最多 `DEFAULT_BUFFER_SIZE=4` 字节（首字节命令码，第二字节可选 PWM 档位）；不要附加多余字符/空格 |

> 树莓派侧必须把 `robot.yaml` 的 `base.baud` 配置为 `115200`，并保证与 STM32 共地。调试时若不带换行符，固件会一直缓存命令，不会执行。

### 3.2 下行命令格式

推荐格式：

```text
<命令码>\n               # 仅改变方向，保持当前 PWM 档位
<命令码><PWM档位>\n      # 同时设置左右 PWM 档位，再改变方向
```

- 方向命令后带第二字节 `'0'~'9'` 时，先更新左右 PWM 档位再执行方向；
- 第二字节非数字或超出 0~9 会被当作 `0`（`convert_pwm_rate` 返回 0）；
- 例：`15\n` = 前进 + 5 档 PWM；`0\n` = 停车；`2\n` = 以当前 PWM 后退；`E\n` = 当前 PWM +1；`J\n` = 复位。

#### 3.2.1 命令表

| 命令码 | 名称 | 模块 | 行为 |
| --- | --- | --- | --- |
| `0` | STOP | MOTOR_DIRECT | 运动状态置 STOP（可选第二字节同时设 PWM） |
| `1` | RUN | MOTOR_DIRECT | 前进 |
| `2` | BACK | MOTOR_DIRECT | 后退；**悬崖触发时只允许 `0` 和 `2`** |
| `3` | LEFT_RUN | MOTOR_DIRECT | 左移 |
| `4` | RIGHT_RUN | MOTOR_DIRECT | 右移 |
| `5` | LEFT_FRONT | MOTOR_DIRECT | 左前 |
| `6` | RIGHT_FRONT | MOTOR_DIRECT | 右前 |
| `7` | LEFT_BACK | MOTOR_DIRECT | 左后 |
| `8` | RIGHT_BACK | MOTOR_DIRECT | 右后 |
| `9` | LEFT_TURN | MOTOR_DIRECT | 原地左转 |
| `A` | RIGHT_TURN | MOTOR_DIRECT | 原地右转 |
| `B` | TURN_OUT_L | MOTOR_DIRECT | 左大转（TURN_OVER_L） |
| `C` | TURN_OUT_R | MOTOR_DIRECT | 右大转（TURN_OVER_R） |
| `D` | TEST_VEHICLE | MOTOR_DIRECT | 自检序列：依次入队前进/后退/左移/右移/左前/右前/左后/右后/左转/右转/左大转/右大转/停止，每条间隔约 1s（约 13s）；**会移动车辆，慎用** |
| `E` | FAST | MOTOR_PWM | 公共 PWM 档位 +1（上限 9） |
| `F` | SLOW | MOTOR_PWM | 公共 PWM 档位 -1（下限 1） |
| `G` | LEFT_MICRO | MOTOR_PWM | 左侧 PWM 比公共档位低 1 档，用于直行微调 |
| `H` | RIGHT_MICRO | MOTOR_PWM | 右侧 PWM 比公共档位低 1 档，用于直行微调 |
| `I` | DIRECT | MOTOR_PWM | 左右恢复为公共 PWM 档位 |
| `J` | RESET | RESET | 清空命令队列（插队执行），PWM 恢复默认 9 档，方向 STOP，机械臂复位；编码器累计值不清零 |
| `K` | AUDIO_NEXT | AUDIO | 历史音频命令（当前 no-op） |
| `L` | AUDIO_PREV | AUDIO | 历史音频命令（当前 no-op） |
| `M` | AUDIO_VOL_UP | AUDIO | 历史音频命令（当前 no-op） |
| `N` | AUDIO_VOL_DOWN | AUDIO | 历史音频命令（当前 no-op） |
| `O` | AUDIO_STOP | AUDIO | 历史音频命令（当前 no-op） |
| `P` | AUDIO_PLAY | AUDIO | 历史音频命令（当前 no-op） |

说明：

- 命令码仅支持大写字母；小写字母/未定义字符会落入未知处理（no-op）；
- `D` 自检序列命令通过 `send_to_queue()` 插入队列，每条命令的 `time_sleep_milsec=1000`、`DELAY_AFTER_EXE`；执行期间 `CONSUMER_TASK` 用 `vTaskDelay` 等待，队列中的后续命令会排队；
- `J` 复位命令在 USART3 中断中通过 `send_to_queue_front_isr()` 插到队首；`execute_command()` 执行时再 `xQueueReset()` 清空队列，因此可丢弃排队中的旧运动命令（但 `CONSUMER_TASK` 当前正在执行的那一条之后立即处理复位）；
- 当前固件**没有额外的命令超时/看门狗**：主机停止发送后，STM32 会保持最后的方向/PWM 状态；主机必须在通信超时/急停时显式发送 `0\n`（Edge Server 已通过 `watchdog`/keepalive 做这件事）。

### 3.3 上行遥测协议 `$B`

USART3 在启动后约每 **50ms** 发送一行 ASCII 遥测（标称约 20Hz；115200 下每帧发送耗时约 4~5ms）：

```text
$B,<seq>,<uptime_ms>,<fl>,<fr>,<rl>,<rr>,<distance_mm>,<cliff_mask>\n
```

| 字段 | 说明 |
| --- | --- |
| `$B` | 帧头（固定） |
| `<seq>` | 帧序号，每帧 +1（uint32） |
| `<uptime_ms>` | 自 FreeRTOS 调度器启动以来的毫秒数（uint32） |
| `<fl>` `<fr>` `<rl>` `<rr>` | 左前/右前/左后/右后轮速，有符号整数，单位 **mm/s**（已按 `ENCODER_SIGN_*` 做方向修正） |
| `<distance_mm>` | 四轮累计**绝对**计数换算后取平均的累计行程，单位 mm；单调不减，不区分前进/后退 |
| `<cliff_mask>` | 悬崖稳定状态位掩码：bit0=左前 PB3，bit1=右前 PB4，1=触发；0=正常 |

示例：

```text
$B,123,45678,120,-118,115,-120,1520,0
$B,124,45728,0,0,0,0,1520,1
```

- 旧固件可能只有 8 个字段（无 `cliff_mask`）；Edge Server 已兼容解析，并在界面提示“无悬崖遥测”；
- `uart_log.c` 中的 `uart_log_data()` 当前为空实现（调试打印被注释），所以固件不会额外输出日志，只有 `$B` 遥测；
- 编码器遥测发送采用轮询 `TXE/TC` 阻塞写，发送期间 `CONSUMER_TASK`、`CLIFF` 等高优先级任务仍可抢占 CPU，不影响电机控制。

## 4. 任务与并发模型

| 任务 / 中断 | 优先级 | 周期/触发 | 职责 |
| --- | --- | --- | --- |
| `CLIFF` | 3 | `vTaskDelayUntil` 10ms | PB3/PB4 采样、3 次消抖、触发时封锁+清队列+STOP |
| `CONSUMER_TASK` | 2 | 队列阻塞（100ms 超时） | 从 `command_queue` 取命令并执行；支持命令前后延时 |
| `ENC_TLM` | 1 | `vTaskDelay` 50ms | 读取编码器计数、计算轮速/里程、写 USART3 `$B` |
| USART3_IRQHandler | NVIC 抢占优先级 3 | 字节到达/换行 | 接收命令帧，`xQueueSendFromISR` / `xQueueSendToFrontFromISR` |
| EXTI0/1/2/3/4/9_5 | NVIC 抢占优先级 4 | 编码器边沿 | 四倍频更新编码器计数 |
| USART2_IRQHandler | NVIC 抢占优先级 3 | 音频历史链路 | 当前音频关闭，且 PA2/PA3 被编码器占用 |

并发与安全细节：

- FreeRTOS `configLIBRARY_MAX_SYSCALL_INTERRUPT_PRIORITY=2`；USART3/EXTI 的抢占优先级（3/4）数值上都低于 2，允许在 ISR 中调用 `FromISR` API；不要把 USART3 抢占优先级改到 0~2；
- `motor_direct_executor_set_inhibit()` + `exec_vehicle_state_update()` 在临界区内原子检查保护标志并写 IN1~IN8，避免命令任务和悬崖任务并发时“先 STOP 后被运动命令覆盖”；
- 命令队列长度 `MAX_COMMAND_QUEUE_SIZE=1000`；USART3 中断中入队失败不会阻塞；`send_to_queue()`（任务上下文）最多等待 100ms；
- `CLIFF` 优先级高于 `CONSUMER_TASK`，可抢占正在执行的运动命令；
- 编码器 EXTI 优先级低于 USART3，避免高密度编码器边沿导致命令串口丢字节。

## 5. 悬崖保护（TCRT5000 ×2）

### 5.1 接线

| 模块 | 模块引脚 | STM32 引脚 | 说明 |
| --- | --- | --- | --- |
| 左前悬崖 | VCC | 3.3V | 推荐 3.3V；5V 模块也可，PB3 为 5V 容忍 |
| 左前悬崖 | GND | GND | 必须与 STM32 共地 |
| 左前悬崖 | DO | PB3 | 左前检测 |
| 右前悬崖 | VCC | 3.3V | 推荐 3.3V；5V 模块也可，PB4 为 5V 容忍 |
| 右前悬崖 | GND | GND | 必须与 STM32 共地 |
| 右前悬崖 | DO | PB4 | 右前检测 |

### 5.2 行为

- `CLIFF` 任务每 **10ms** 采样一次 PB3/PB4，连续 **3 次**一致才更新稳定状态（约 30ms 消抖，最坏约 40ms 停车）；
- 任一模块触发（`0 -> 非 0`）：
  - `motor_direct_executor_set_inhibit(1)`；
  - 清空 `command_queue`；
  - `motor_direct_executor.reset()` 写入 STOP；
  - 触发期间 `cliff_sensor_command_allowed()` 只允许 `0`（停车）和 `2`（后退），其他 `MODULE_MOTOR_DIRECT` 命令在 `execute_command()` 中被强制改写成 `0`；
- `0 -> 非 0` 时保留当前 PWM 档位（方向 STOP，电机不转）；允许的 `2` 后退会使用当前 PWM 档位；
- 传感器恢复（`非 0 -> 0`，通常是后退离开桌沿）后自动解除封锁；
- 上电初始化时会先同步采样一次，如果开机就在悬崖边，调度器启动前就会置 inhibit，不存在“先动几十毫秒再停”的窗口；
- 如果 `CLIFF` 任务创建失败（heap 不足），初始化会直接把 `s_stable_mask` 置为 `CLIFF_ANY_MASK` 并封锁运动；
- 遥测第 9 字段 `cliff_mask` 即稳定状态 `s_stable_mask`；Edge Server 1Hz 发布 `/body/cliff_status`，health `cliff` 与 dashboard 卡片读取。

### 5.3 接线与标定注意

- PB3/PB4 复位后是 JTAG 的 JTDO/NJTRST。`cliff_sensor_init()` 会关闭 JTAG、保留 SWD，ST-Link 仍可通过 PA13/PA14 烧录调试，但不要再用 JTAG 方式连接；
- 悬崖模块 DO 是电位器阈值比较输出，不能测距。要得到约 10cm 的停车余量，应把探头朝前下方倾斜，让红外光斑落在车头前方约 10cm 的地面上，再用模块电位器调到该距离刚好触发；
- 默认按“悬崖模式”配置：`CLIFF_LEFT_TRIGGER_LEVEL` / `CLIFF_RIGHT_TRIGGER_LEVEL` 均为 `1`（高电平触发，即无反射=高），输入上拉，掉线时按触发处理（安全侧）；若模块 DO 低有效，把对应宏改成 `0`；
- 上电自检：车放桌面、模块朝前下方看地面时应不触发；移到桌沿外应翻转触发。若桌面上电就不能前进，先检查电位器/DO 电平，仍相反再改触发宏。

## 6. LED、日志与调试接口

### 6.1 PC13 LED

- `init_command_led_module()` 将 PC13 配置为推挽输出并置高（灭）；
- 启动时 `main()` 先置低点亮约 500ms，再置高熄灭后启动调度器；
- `execute_command()` 每执行一条命令都会执行 `LED = !LED`，**LED 闪烁频率反映命令执行活动**（不是心跳灯）：
  - 周期性收到 `/cmd_vel` 运动命令（例如导航/搜索过程中）会快速闪；
  - 主机通信正常但 LED 常亮/常灭且不闪，说明没有命令进入消费者任务。

### 6.2 UART3 接收调试计数

`ps2_receiver.c` 暴露三个可直接用 ST-Link watch 的 `volatile` 变量：

| 变量 | 含义 |
| --- | --- |
| `g_ps2_rx_bytes` | USART3 收到的原始字节计数 |
| `g_ps2_rx_frames` | 收到完整换行帧的计数 |
| `g_ps2_rx_last_byte` | 最近收到的字节 |

定位思路：

- `g_ps2_rx_bytes` 不涨：接线/波特率/共地问题；
- `g_ps2_rx_bytes` 涨但 `g_ps2_rx_frames` 不涨：发送端没带换行、或换行被过滤/线路干扰；
- 两者都涨但 LED 不闪：检查命令队列/`CONSUMER_TASK`/`execute_command` 是否正常运行（如栈/heap/异常）。

### 6.3 串口调试示例

**注意：下发运动命令会让电机转动，调试前确保车轮悬空或车辆周围安全，并确认悬崖未触发。**

使用 USB-TTL 或 Pi 的 UART 调试时（115200 8N1，每条命令带 `\n`）：

```text
15\n     # 前进 5 档
0\n      # 停车
2\n      # 后退（当前档位）
E\n      # PWM +1 档
F\n      # PWM -1 档
J\n      # 复位：清队列，PWM=9，STOP
```

Python 示例：

```python
import serial, time

with serial.Serial("/dev/ttyAMA1", 115200, timeout=0.1) as ser:
    ser.write(b"15\n")
    time.sleep(0.5)
    ser.write(b"0\n")
    for _ in range(5):
        print(ser.readline().decode("ascii", "replace").strip())
```

> `edge_server.config` 中的 `base.port` 在实车上通常为 `/dev/ttyAMA1`（UART3，GPIO4/5）或 USB 串口；请与硬件接线一致。

## 7. 构建与烧录

### 7.1 开发环境

- IDE：VS Code（可选）；
- 编译器：`arm-none-eabi-gcc`；
- 构建工具：`cmake`、`make`；
- 烧录/调试：`stlink-tools`（ST-Link）或 OpenOCD/JLink；
- 代码格式化：`./code-format.sh`（astyle）；
- 串口终端：`picocom`（`make monitor`）。

Ubuntu 依赖示例：

```bash
sudo apt-get install -y cmake make gcc-arm-none-eabi \
  libusb-1.0-0 libgtk-3-dev libreadline-dev stlink-tools picocom
st-flash --version
```

### 7.2 编译

```bash
cd software/body_control
./build.sh                 # 创建 build/ 并生成 Makefile（Release）
cd build
make -j$(nproc)
```

Debug 构建：

```bash
./build-debug.sh
cd build && make -j$(nproc)
```

产物位于 `build/src/`：

```text
body_control.elf   # 带符号 ELF，调试/反汇编
body_control.bin   # 烧录镜像
body_control.hex   # Intel HEX
body_control.lss   # 反汇编 + 源码
body_control.map   # 链接 map
```

- CMake 使用 `CMake/GNU-ARM-Toolchain.cmake`，目标 `STM32F10X_MD`，链接脚本 `linker/stm32f103c8.ld`；
- 构建时会根据 `src/inc/version.h.in` 生成 `src/inc/version.h`（当前工程版本 1.2.3）；
- 新增 `.c` 源文件后，沿用 `aux_source_directory` 的构建目录需要重新执行一次 `cmake ..`（或删除 `build/` 重新 `./build.sh`）。

### 7.3 烧录

**方式一：ST-Link CLI（SWD）**

```bash
# ST-Link/SWD 烧录时 boot0 保持 0（从 Flash 启动）
sudo st-flash write build/src/body_control.bin 0x8000000
sudo st-flash reset
```

仅在串口 ISP（USART1）烧录时才需要把 boot0 拉高、烧录完成后恢复为 0。

WSL 中使用 ST-Link 需要先在 Windows 终端把 USB 设备挂到 WSL：

```powershell
usbipd list
usbipd bind --busid <BUSID>
usbipd attach --wsl --busid <BUSID>
```

**方式二：OpenOCD / CMake target**

```bash
cd build
make flash      # 需要 cmake 找到 openocd，使用 tools/stm32f103c8-jlink.cfg
```

**方式三：ST-Link GUI / STM32CubeProgrammer**

连接 SWDIO/SWCLK/GND/3.3V，选择 `build/src/body_control.bin`，烧录地址 `0x08000000`。

完成烧录后确认 boot0 跳线恢复为 0（从 Flash 启动）。

![st-link](st-link.png)

### 7.4 串口终端 / GDB

```bash
cd build
make monitor        # picocom -b 115200 /dev/ttyUSB0（可在 CMake/platform.cmake 调整端口）
make gdb            # 需要 OpenOCD + arm-none-eabi-gdb
```

## 8. 无硬件仿真（SIL）与联调

没有 `body_control` 硬件时，可用 `edge_server` 的 **Tier 0 协议级 SIL** 调试主机侧链路：

`body_sim` 创建 PTY，按本固件的 ASCII 命令 / `$B` 遥测格式模拟 STM32；`edge_server_node` 像连真车一样打开它。

```bash
cd <ros2_ws>
colcon build --packages-select custom_msgs edge_server
source /opt/ros/humble/setup.bash && source install/setup.bash
ros2 launch edge_server sim.launch.py
```

注意：`body_sim` 复现的是**对外协议**，不编译/执行本目录的 C 代码。固件内部命令表/队列/PWM 逻辑的仿真路线（host 测试 / Renode）见 [`../edge_server/docs/SIMULATION.md`](../edge_server/docs/SIMULATION.md)。

实车联调时：

1. 确认 Edge Server 的 `robot.yaml`：
   - `base.port` 指向 STM32 的串口设备（如 `/dev/ttyAMA1`）；
   - `base.baud: 115200`；
   - `base.odom_rate_hz`、轮径/轮距/编码器 CPR/符号与固件一致；
2. 启动 `edge_server` 与 `rush-mog-autonomy`；
3. 验证 `/api/body` 的 `valid=true`、`wheel_mm_s`、`cliff` 字段刷新；
4. 验证 `/odom`、`/body/cliff_status` 与 Web dashboard 的底盘/悬崖卡片。

## 9. 目录结构

```text
software/body_control/
├── CMakeLists.txt
├── build.sh / build-debug.sh
├── body_control_arch.png / body_control_arch.mdj
├── linker/stm32f103c8.ld
├── STM32F1/                  # STM32F10x 标准外设库
├── ThirdParty/FreeRTOS/      # FreeRTOS V8.2.3
├── tools/                    # OpenOCD/GDB 配置
├── CMake/
└── src/
    ├── CMakeLists.txt
    ├── inc/
    │   ├── command.h         # 命令码/模块/队列接口
    │   ├── controller.h      # 初始化与 execute_command()
    │   ├── task_manager.h    # FreeRTOS 命令消费者任务
    │   ├── motor_direct_executor.h
    │   ├── motor_pwm_executor.h
    │   ├── encoder_sensor.h
    │   ├── cliff_sensor.h
    │   ├── ps2_receiver.h    # 实际为 UART3 底盘接收器
    │   └── ...
    └── src/
        ├── main.c
        ├── controller.c      # 命令映射、分发、队列发送/复位
        ├── command.c         # 命令表辅助、LED 初始化、队列定义
        ├── task_manager.c    # CONSUMER_TASK 与 init_freertos
        ├── ps2_receiver.c    # USART3 中断接收 + 行切帧
        ├── encoder_sensor.c  # EXTI 四倍频 + ENC_TLM 遥测
        ├── cliff_sensor.c    # CLIFF 任务 + 安全锁定
        ├── motor_direct_executor.c
        ├── motor_pwm_executor.c
        ├── arm_roboot_executor.c
        ├── audio_receiver.c / audio_executor.c   # 历史音频代码（关闭）
        ├── driver/           # OLED/PCA9685/MPU6050/ToF（当前未启用）
        └── protocol/         # delay/iic/sys/uart_log
```

## 10. 已知限制与注意事项

1. **主机必须显式发送停车命令**：STM32 没有独立的命令超时看门狗；通信断开时最后运动状态会保持，需由 Edge Server 的 watchdog/keepalive 发送 `0\n` 或硬件急停兜底。
2. **串口调试必须换行**：接收以 `\n`/`\r` 为帧结束；发送不带换行会一直缓存。
3. **中断优先级**：使用 `NVIC_PriorityGroup_4`；USART3 抢占优先级 3（数值大于 `configLIBRARY_MAX_SYSCALL_INTERRUPT_PRIORITY=2`），不要在 FreeRTOS 下把会调用 `FromISR` 的中断优先级设到 0~2。
4. **PA2/PA3 冲突**：`audio_receiver` 的 USART2 与 FR 编码器共用 PA2/PA3；当前编码器初始化在后，音频已停用。恢复音频前必须先重新规划引脚或分时复用。
5. **L298N 只有两路使能**：左右两侧并联，不是四轮独立调速；不要把 `navigation.direct.holonomic` 当成四轮独立闭环。
6. **编码器电平**：PA0~PA7 不是 5V 容忍；编码器若为 5V 推挽输出，必须使用 3.3V 供电或分压/电平转换。
7. **PB3/PB4 与 JTAG**：悬崖初始化关闭 JTAG、保留 SWD；不要同时使用 JTAG 调试。
8. **音频/OLED/MPU6050/ToF**：相关代码仅保留，当前未接入主流程；`K~P` 音频命令为空操作。
9. **新加 `cliff_sensor.c` 等源文件后**：已有 `build/` 目录需重新执行 `cmake ..` 或清理重跑 `./build.sh`，否则 `aux_source_directory` 不会自动收录新文件。

## 11. 参考

- [Edge Server README](../edge_server/README.md)
- [Edge Server 设计文档](../edge_server/docs/DESIGN.md)
- [仿真与无硬件调试](../edge_server/docs/SIMULATION.md)
- [硬件说明](../../hardware/README.md)
- https://github.com/larriti/stm32f10x-template
- https://github.com/erhankur/stm32f103-bluepill
- CMake-based STM32F103C8 Template（Blue Pill），基于 https://github.com/ahessling/STM32F4Template
