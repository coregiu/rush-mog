#!/usr/bin/env node
// Builds the PC versions of the firmware into simulation/dist/bin:
//   stm32_sim.exe  <- software/body_control (unchanged sources) + stm32_sim/
//   esp32_sim.exe  <- software/edge_server  (unchanged sources) + esp32_sim/
//   simclock.exe   <- tools/simclock.c
// Requires MinGW-w64 gcc/g++ on PATH (e.g. WinLibs).  Usage: node build.js [--clean]
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const SIM = __dirname;
const REPO = path.resolve(SIM, '..');
const BC = path.join(REPO, 'software', 'body_control');
const ES = path.join(REPO, 'software', 'edge_server');
const OUT = path.join(SIM, 'dist');
const OBJ = path.join(OUT, 'obj');
const BIN = path.join(OUT, 'bin');

if (process.argv.includes('--clean')) fs.rmSync(OUT, { recursive: true, force: true });
for (const d of [OBJ, BIN, path.join(OBJ, 'stm32'), path.join(OBJ, 'esp32'), path.join(OBJ, 'rtos_inc')]) fs.mkdirSync(d, { recursive: true });

const ls = (dir, ext) => fs.readdirSync(dir).filter(f => f.endsWith(ext)).map(f => path.join(dir, f));
function run(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    process.stderr.write(`\n$ ${cmd} ${args.join(' ')}\n${e.stderr || e.stdout || e.message}\n`);
    process.exit(1);
  }
}
function newer(src, dst) {
  if (!fs.existsSync(dst)) return true;
  return fs.statSync(src).mtimeMs > fs.statSync(dst).mtimeMs;
}

// ---------------------------------------------------------------- STM32
// FreeRTOS kernel headers from the firmware tree, minus the Cortex-M port and
// config (the Win32 port / sim config take their place).
const RTOS_INC = path.join(OBJ, 'rtos_inc');
for (const f of ls(path.join(BC, 'ThirdParty', 'FreeRTOS', 'Include'), '.h')) {
  const n = path.basename(f);
  if (n === 'portmacro.h' || n === 'FreeRTOSConfig.h') continue;
  fs.copyFileSync(f, path.join(RTOS_INC, n));
}
const stmInc = [
  path.join(SIM, 'stm32_sim', 'include'), RTOS_INC, path.join(SIM, 'stm32_sim', 'port'), path.join(SIM, 'stm32_sim', 'src'),
  path.join(BC, 'src', 'inc'), path.join(BC, 'src', 'inc', 'driver'), path.join(BC, 'src', 'inc', 'protocol'),
  path.join(BC, 'STM32F1', 'std_peripheral', 'inc'), path.join(BC, 'STM32F1', 'std_peripheral', 'inc', 'cmsis', 'core'),
  path.join(BC, 'STM32F1', 'std_peripheral', 'inc', 'cmsis', 'device'),
].map(d => '-I' + d);
// Same language mode / ABI choices as arm-none-eabi-gcc for this code base:
// gnu11 (pre-C23 "()" prototypes), short enums (bare-metal ARM EABI default).
const stmFlags = ['-std=gnu11', '-O1', '-g', '-fshort-enums', '-include', path.join(SIM, 'stm32_sim', 'include', 'sim_prelude.h'),
  '-DUSE_STDPERIPH_DRIVER', '-DSTM32F10X_MD', '-DHSE_VALUE=8000000', '-w',
  // CMSIS polls HSERDY 0x500 times (~1.5 ms on the 8 MHz chip, ~2 us on a PC);
  // scale the poll count so the simulated crystal gets comparable wall time
  '-DHSE_STARTUP_TIMEOUT=0x7FFFFFFF',
  '-Wno-error=implicit-function-declaration', '-Wno-error=int-conversion', '-Wno-error=incompatible-pointer-types'];

const fwSources = [
  ...ls(path.join(BC, 'src', 'src'), '.c'),
  ...ls(path.join(BC, 'src', 'src', 'driver'), '.c'),
  // protocol/: sys.c (Cortex-M asm) and delay.c (SysTick busy-wait) are replaced by sim_main.c
  path.join(BC, 'src', 'src', 'protocol', 'iic.c'),
  path.join(BC, 'src', 'src', 'protocol', 'uart_log.c'),
  path.join(BC, 'STM32F1', 'core', 'src', 'system_stm32f10x.c'),
  ...['tasks.c', 'queue.c', 'list.c', 'timers.c', 'heap_4.c', 'event_groups.c'].map(f => path.join(BC, 'ThirdParty', 'FreeRTOS', 'Source', f)),
  path.join(SIM, 'stm32_sim', 'port', 'port.c'),
  path.join(SIM, 'stm32_sim', 'src', 'hal_periph.c'),
  path.join(SIM, 'stm32_sim', 'src', 'fw_trace.c'),
];
const stmObjs = [];
for (const src of fwSources) {
  const obj = path.join(OBJ, 'stm32', path.basename(src, '.c') + '.o');
  const extra = path.basename(src) === 'main.c' ? ['-Dmain=fw_main'] : [];
  if (newer(src, obj) || process.argv.includes('--force')) run('gcc', ['-c', ...stmFlags, ...extra, ...stmInc, src, '-o', obj]);
  stmObjs.push(obj);
}
const simMain = path.join(OBJ, 'stm32', 'sim_main.o');
run('gcc', ['-c', '-std=gnu11', '-O2', '-g', '-Wall', '-Wno-unused-function', '-D_WIN32_WINNT=0x0A00', path.join(SIM, 'stm32_sim', 'src', 'sim_main.c'), '-o', simMain]);
run('gcc', [...stmObjs, simMain, '-static', '-Wl,--wrap=execute_command,--wrap=send_to_queue_isr,--wrap=send_to_queue_front_isr,--wrap=SystemCoreClockUpdate',
  '-lwinmm', '-lws2_32', '-o', path.join(BIN, 'stm32_sim.exe')]);
console.log('built dist/bin/stm32_sim.exe');

// ---------------------------------------------------------------- ESP32
const espInc = ['-I' + path.join(SIM, 'esp32_sim', 'include'), '-I' + path.join(SIM, 'esp32_sim', 'src'), '-I' + path.join(ES, 'include')];
const espObjs = [];
for (const src of [...ls(path.join(ES, 'src'), '.cpp'), ...ls(path.join(SIM, 'esp32_sim', 'src'), '.cpp')]) {
  const obj = path.join(OBJ, 'esp32', path.basename(src, '.cpp') + '.o');
  run('g++', ['-c', '-std=gnu++17', '-O2', '-g', '-D_WIN32_WINNT=0x0A00', ...espInc, src, '-o', obj]);
  espObjs.push(obj);
}
run('g++', [...espObjs, '-static', '-lws2_32', '-lwinmm', '-o', path.join(BIN, 'esp32_sim.exe')]);
console.log('built dist/bin/esp32_sim.exe');

// ---------------------------------------------------------------- clock
run('gcc', ['-O2', '-D_WIN32_WINNT=0x0A00', path.join(SIM, 'tools', 'simclock.c'), '-static', '-lwinmm', '-o', path.join(BIN, 'simclock.exe')]);
console.log('built dist/bin/simclock.exe');
