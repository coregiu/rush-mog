/*
 * Host side of the STM32 simulator (stm32_sim.exe).
 *
 *  - maps RAM at the STM32F103 peripheral addresses
 *  - runs the RCC model, a 1 kHz pin/PWM monitor and a 9600-baud RX line model
 *  - talks to the hub over TCP (line protocol, see simulation/README.md)
 *  - calls the original SystemInit() and the firmware main() (renamed fw_main)
 *
 * Firmware code runs in FreeRTOS task threads of the Win32 port; this file's
 * threads are plain Windows threads and are the only ones doing I/O.
 */
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <mmsystem.h>
#include "../../tools/sim_win.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

#include "sim_hal.h"

/* FreeRTOS / port symbols used here (declared manually: the FreeRTOS headers
 * pull in the firmware config which we keep out of this Win32 file). */
typedef uint32_t TickType_t;
TickType_t xTaskGetTickCount(void);
size_t xPortGetFreeHeapSize(void);
size_t xPortGetMinimumEverFreeHeapSize(void);
void vPortGenerateSimulatedInterrupt(uint32_t ulInterruptNumber);
void vPortSetInterruptHandler(uint32_t ulInterruptNumber, uint32_t (*pvHandler)(void));
extern uint32_t SystemCoreClock;
void SystemInit(void);
int fw_main(void);
void sim_isr_usart2(void);
void sim_isr_usart3(void);

#define SIM_INT_USART2 2
#define SIM_INT_USART3 3

/* ------------------------------------------------------------------ time */

static LARGE_INTEGER qpf, qp0;

uint64_t sim_now_us(void)
{
    LARGE_INTEGER n;
    QueryPerformanceCounter(&n);
    return (uint64_t)((n.QuadPart - qp0.QuadPart) * 1000000.0 / qpf.QuadPart);
}

/* Precise sleep without burning a host core: per-thread high-resolution
 * waitable timer (~0.5 ms accuracy), a short spin only for the last 100 us. */
static void sleep_until_us(uint64_t t)
{
    static __thread HANDLE timer = NULL;
    static __thread int timer_tried = 0;
    if (!timer_tried) {
        timer_tried = 1;
        timer = CreateWaitableTimerExW(NULL, NULL, 0x00000002 /* HIGH_RESOLUTION */, TIMER_ALL_ACCESS);
    }
    for (;;) {
        uint64_t now = sim_now_us();
        if (now >= t) return;
        uint64_t d = t - now;
        if (d > 600 && timer) {
            LARGE_INTEGER due;
            due.QuadPart = -(LONGLONG)((d - 400) * 10);
            SetWaitableTimer(timer, &due, 0, NULL, NULL, FALSE);
            WaitForSingleObject(timer, INFINITE);
        } else if (d > 2000) {
            Sleep((DWORD)((d - 1500) / 1000));
        } else if (d > 100) {
            Sleep(0);
        } else {
            YieldProcessor();
        }
    }
}

/* delay.c replacement (the original busy-waits on SysTick COUNTFLAG) */
void delay_init(void) {}
void delay_us(uint32_t nus) { sleep_until_us(sim_now_us() + nus); }
void delay_ms(uint16_t nms) { sleep_until_us(sim_now_us() + (uint64_t)nms * 1000u); }

/* ------------------------------------------------------- event ring (MPSC) */

#define RING_SIZE 8192
struct ev { uint64_t t; volatile int32_t ready; int16_t type; uint8_t a, b; uint32_t c; };
static struct ev ring[RING_SIZE];
static volatile uint32_t ring_head; /* next slot to reserve */
static uint32_t ring_tail;          /* consumer only */
static volatile uint32_t ring_dropped;

void sim_event_push(int type, int a, int b, uint32_t c)
{
    uint32_t idx = __atomic_fetch_add(&ring_head, 1, __ATOMIC_ACQ_REL);
    struct ev *e = &ring[idx % RING_SIZE];
    if (__atomic_load_n(&e->ready, __ATOMIC_ACQUIRE)) { /* consumer too slow */
        __atomic_fetch_add(&ring_dropped, 1, __ATOMIC_RELAXED);
        return;
    }
    e->t = sim_now_us();
    e->type = (int16_t)type;
    e->a = (uint8_t)a;
    e->b = (uint8_t)b;
    e->c = c;
    __atomic_store_n(&e->ready, 1, __ATOMIC_RELEASE);
}

void sim_assert_failed(const char *file, int line)
{
    const char *base = strrchr(file, '/');
    base = base ? base + 1 : file;
    (void)base;
    sim_event_push(SIM_EV_ASSERT, 0, 0, (uint32_t)line);
    for (;;) Sleep(1000); /* MCU: taskDISABLE_INTERRUPTS(); for(;;); */
}

void vApplicationMallocFailedHook(void) { sim_event_push(SIM_EV_MALLOC_FAIL, 0, 0, 0); }

/* ------------------------------------------------------------- hub link */

static char hub_host[64] = "127.0.0.1";
static int hub_port = 7101;
static SOCKET hub_sock = INVALID_SOCKET;
static CRITICAL_SECTION send_lock; /* only Windows threads in this file take it */
static volatile LONG scheduler_running;

static void hub_send(const char *line)
{
    EnterCriticalSection(&send_lock);
    if (hub_sock != INVALID_SOCKET) {
        int len = (int)strlen(line);
        if (send(hub_sock, line, len, 0) != len) {
            closesocket(hub_sock);
            hub_sock = INVALID_SOCKET;
        }
    }
    LeaveCriticalSection(&send_lock);
}

static void hub_sendf(const char *fmt, ...)
{
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    hub_send(buf);
}

/* RX line model ----------------------------------------------------- */

#define RXQ 4096
struct rxline {
    CRITICAL_SECTION lock;
    uint8_t q[RXQ];
    uint32_t baud[RXQ];
    int head, tail;
    uint64_t line_free_us, byte_due_us; /* when the wire is free for the next byte */
    uint64_t busy_since_us; /* RXNE still set since (ISR latency guard) */
};
static struct rxline rxl[4];
static HANDLE rx_event;

static void rx_enqueue(int usart, uint32_t baud, const uint8_t *data, int n)
{
    struct rxline *l = &rxl[usart];
    EnterCriticalSection(&l->lock);
    for (int i = 0; i < n; i++) {
        int nh = (l->head + 1) % RXQ;
        if (nh == l->tail) break;
        l->q[l->head] = data[i];
        l->baud[l->head] = baud;
        l->head = nh;
    }
    LeaveCriticalSection(&l->lock);
    SetEvent(rx_event);
}

extern uint32_t sim_usart_baud(int index);

static DWORD WINAPI rx_thread(LPVOID arg)
{
    (void)arg;
    for (;;) {
        int pending = 0;
        uint64_t earliest = UINT64_MAX;
        for (int u = 1; u <= 3; u++) {
            struct rxline *l = &rxl[u];
            EnterCriticalSection(&l->lock);
            int has = l->head != l->tail;
            uint8_t byte = has ? l->q[l->tail] : 0;
            uint32_t baud = has ? l->baud[l->tail] : 0;
            LeaveCriticalSection(&l->lock);
            if (!has) continue;
            pending = 1;
            uint64_t now = sim_now_us();
            uint32_t byte_us = 10000000u / (baud ? baud : 9600);
            /* The byte at the head of the queue starts on the wire when the
             * line is free (back-to-back after the previous byte, or now if the
             * line was idle) and is complete one frame time later.  Its due
             * time is fixed once; waking up late must not push it back. */
            if (!l->byte_due_us) l->byte_due_us = (l->line_free_us > now ? l->line_free_us : now) + byte_us;
            if (now < l->byte_due_us) {
                if (l->byte_due_us < earliest) earliest = l->byte_due_us;
                continue;
            }
            if (!scheduler_running) { earliest = now + 1000; continue; }
            /* On silicon the RXNE interrupt is serviced within microseconds, long
             * before the next byte (1.04 ms at 9600 baud) completes.  The Win32
             * port can delay a simulated ISR by a few ms, which would show up as
             * overruns that the real board never has.  So hold the next byte
             * until the ISR has read DR; only a firmware that really does not
             * service the UART for 20 ms gets a (genuine) overrun. */
            if (sim_usart_rx_busy(u)) {
                if (!l->busy_since_us) l->busy_since_us = now;
                if (now - l->busy_since_us < 20000) {
                    if (now + 50 < earliest) earliest = now + 50;
                    continue;
                }
            }
            l->busy_since_us = 0;
            /* byte complete on the wire */
            uint32_t rx_baud = sim_usart_baud(u);
            uint8_t got = byte;
            if (rx_baud && rx_baud != baud) got = (uint8_t)(byte ^ 0xA5); /* baud mismatch: garbage */
            int ovr = 0;
            int irq = sim_usart_deliver(u, got, &ovr);
            sim_event_push(SIM_EV_UART_RX, u, got, (uint32_t)ovr | ((rx_baud && rx_baud != baud) ? 2u : 0u));
            if (irq) vPortGenerateSimulatedInterrupt(u == 3 ? SIM_INT_USART3 : SIM_INT_USART2);
            EnterCriticalSection(&l->lock);
            l->tail = (l->tail + 1) % RXQ;
            LeaveCriticalSection(&l->lock);
            l->line_free_us = l->byte_due_us;
            l->byte_due_us = 0;
        }
        if (!pending) {
            WaitForSingleObject(rx_event, 100);
        } else if (earliest != UINT64_MAX) {
            sleep_until_us(earliest);
        }
    }
    return 0;
}

static int hexval(int c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static void handle_hub_line(char *line)
{
    if (strncmp(line, "RX ", 3) == 0) {
        int usart = 0;
        unsigned baud = 9600;
        int off = 0;
        if (sscanf(line + 3, "%d %u %n", &usart, &baud, &off) >= 2 && usart >= 1 && usart <= 3) {
            uint8_t buf[1024];
            int n = 0;
            for (char *p = line + 3 + off; p[0] && p[1] && n < (int)sizeof(buf); p += 2) {
                int h = hexval(p[0]), l = hexval(p[1]);
                if (h < 0 || l < 0) break;
                buf[n++] = (uint8_t)(h * 16 + l);
            }
            rx_enqueue(usart, baud, buf, n);
        }
    } else if (strncmp(line, "PING", 4) == 0) {
        hub_sendf("PONG %s %llu\n", line + 4 + (line[4] == ' '), (unsigned long long)sim_now_us());
    }
}

static DWORD WINAPI link_rx_thread(LPVOID arg)
{
    (void)arg;
    char buf[8192];
    int len = 0;
    for (;;) {
        SOCKET s = hub_sock;
        if (s == INVALID_SOCKET) { Sleep(100); len = 0; continue; }
        int n = recv(s, buf + len, (int)sizeof(buf) - len - 1, 0);
        if (n <= 0) {
            EnterCriticalSection(&send_lock);
            if (hub_sock == s) { closesocket(hub_sock); hub_sock = INVALID_SOCKET; }
            LeaveCriticalSection(&send_lock);
            continue;
        }
        len += n;
        buf[len] = 0;
        char *start = buf, *nl;
        while ((nl = strchr(start, '\n')) != NULL) {
            *nl = 0;
            if (nl > start && nl[-1] == '\r') nl[-1] = 0;
            handle_hub_line(start);
            start = nl + 1;
        }
        len = (int)(buf + len - start);
        memmove(buf, start, (size_t)len);
        if (len >= (int)sizeof(buf) - 1) len = 0;
    }
    return 0;
}

static void hub_connect_once(void)
{
    struct addrinfo hints = {0}, *res = NULL;
    char port[16];
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    snprintf(port, sizeof(port), "%d", hub_port);
    if (getaddrinfo(hub_host, port, &hints, &res) != 0) return;
    SOCKET s = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (s != INVALID_SOCKET && connect(s, res->ai_addr, (int)res->ai_addrlen) == 0) {
        BOOL nd = TRUE;
        setsockopt(s, IPPROTO_TCP, TCP_NODELAY, (const char *)&nd, sizeof(nd));
        EnterCriticalSection(&send_lock);
        hub_sock = s;
        LeaveCriticalSection(&send_lock);
        hub_sendf("HELLO stm32 %lu %llu\n", (unsigned long)GetCurrentProcessId(), (unsigned long long)sim_now_us());
    } else if (s != INVALID_SOCKET) {
        closesocket(s);
    }
    freeaddrinfo(res);
}

/* Event drain + IO monitor (1 kHz) -------------------------------------- */

static void drain_events(void)
{
    for (;;) {
        struct ev *e = &ring[ring_tail % RING_SIZE];
        if (!__atomic_load_n(&e->ready, __ATOMIC_ACQUIRE)) break;
        char line[160];
        unsigned long long t = (unsigned long long)e->t;
        switch (e->type) {
        case SIM_EV_UART_TX: snprintf(line, sizeof line, "TX %llu %d %02x\n", t, e->a, e->b); break;
        case SIM_EV_UART_RX: snprintf(line, sizeof line, "RXD %llu %d %02x %u\n", t, e->a, e->b, e->c); break;
        case SIM_EV_EXEC:
            snprintf(line, sizeof line, "EXEC %llu %02x %02x %u %u %u\n", t, e->a, e->b, e->c & 0xFF,
                     (e->c >> 8) & 0xFF, (e->c >> 16) & 0xFF);
            break;
        case SIM_EV_ENQUEUE: snprintf(line, sizeof line, "ENQ %llu %02x %02x %u %u\n", t, e->a, e->b, e->c & 0xFF, (e->c >> 8) & 1); break;
        case SIM_EV_NOTE: snprintf(line, sizeof line, "NOTE %llu %d %d %u\n", t, e->a, e->b, e->c); break;
        case SIM_EV_ASSERT: snprintf(line, sizeof line, "ASSERT %llu line=%u\n", t, e->c); break;
        case SIM_EV_MALLOC_FAIL: snprintf(line, sizeof line, "MALLOCFAIL %llu\n", t); break;
        default: line[0] = 0; break;
        }
        __atomic_store_n(&e->ready, 0, __ATOMIC_RELEASE);
        ring_tail++;
        if (line[0]) { hub_send(line); fputs(line, stdout); }
    }
}

static DWORD WINAPI monitor_thread(LPVOID arg)
{
    (void)arg;
    struct sim_io last;
    memset(&last, 0xFF, sizeof(last));
    uint64_t next = sim_now_us(), next_hb = 0, next_conn = 0;
    for (;;) {
        uint64_t now = sim_now_us();
        if (hub_sock == INVALID_SOCKET && now >= next_conn) {
            hub_connect_once();
            next_conn = now + 500000;
            if (hub_sock != INVALID_SOCKET) memset(&last, 0xFF, sizeof(last)); /* resend state */
        }
        if (!scheduler_running && xTaskGetTickCount() > 0) scheduler_running = 1;
        drain_events();
        struct sim_io io;
        sim_snapshot(&io);
        if (io.in_bits != last.in_bits || io.led != last.led || io.duty_left != last.duty_left ||
            io.duty_right != last.duty_right || io.pwm_hz != last.pwm_hz) {
            char line[200];
            snprintf(line, sizeof line, "IO %llu %u %d %.4f %.4f %u %u %u %.1f\n",
                     (unsigned long long)now, io.in_bits, io.led, io.duty_left, io.duty_right,
                     io.pwm_ccr_left, io.pwm_ccr_right, io.pwm_arr, io.pwm_hz);
            hub_send(line);
            last = io;
        }
        if (now >= next_hb) {
            hub_sendf("HB %llu %u %u %u %u %u %u\n", (unsigned long long)now, (unsigned)xTaskGetTickCount(),
                      (unsigned)xPortGetFreeHeapSize(), (unsigned)xPortGetMinimumEverFreeHeapSize(),
                      io.usart_overruns, (unsigned)SystemCoreClock, (unsigned)ring_dropped);
            next_hb = now + 250000;
        }
        next += 1000;
        if (next < now) next = now + 1000;
        sleep_until_us(next);
    }
    return 0;
}

static volatile LONG rcc_alive = 0;
static DWORD WINAPI rcc_thread(LPVOID arg)
{
    (void)arg;
    for (;;) {
        rcc_alive = 1;
        sim_rcc_model_step();
        if (scheduler_running) {
            static int lowered = 0;
            if (!lowered) { lowered = 1; SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_NORMAL); }
            Sleep(1);
        }
        else YieldProcessor(); /* boot: oscillators "start" within microseconds */
    }
    return 0;
}

/* ------------------------------------------------------- memory mapping */

static int map_region(uintptr_t base, size_t size, const char *name)
{
    void *p = VirtualAlloc((void *)base, size, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
    if (p != (void *)base) {
        fprintf(stderr, "stm32_sim: cannot map %s at 0x%08llx (err %lu)\n", name,
                (unsigned long long)base, GetLastError());
        return 0;
    }
    return 1;
}

static uint32_t isr_usart2(void) { sim_isr_usart2(); return 1; }
static uint32_t isr_usart3(void) { sim_isr_usart3(); return 1; }

int main(int argc, char **argv)
{
    setvbuf(stdout, NULL, _IONBF, 0);
    QueryPerformanceFrequency(&qpf);
    QueryPerformanceCounter(&qp0);
    sim_win_realtime_setup();

    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--hub") && i + 1 < argc) {
            const char *v = argv[++i];
            const char *c = strrchr(v, ':');
            if (c) {
                size_t n = (size_t)(c - v);
                if (n >= sizeof(hub_host)) n = sizeof(hub_host) - 1;
                memcpy(hub_host, v, n);
                hub_host[n] = 0;
                hub_port = atoi(c + 1);
            } else {
                hub_port = atoi(v);
            }
        }
    }

    if (!map_region(0x40000000u, 0x00030000u, "APB/AHB peripherals") ||
        !map_region(0x42000000u, 0x02000000u, "peripheral bit-band alias") ||
        !map_region(0xE0000000u, 0x00100000u, "Cortex-M3 private peripherals")) {
        return 2;
    }

    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);
    InitializeCriticalSection(&send_lock);
    for (int i = 0; i < 4; i++) InitializeCriticalSection(&rxl[i].lock);
    rx_event = CreateEvent(NULL, FALSE, FALSE, NULL);

    sim_regs_reset_state();
    vPortSetInterruptHandler(SIM_INT_USART2, isr_usart2);
    vPortSetInterruptHandler(SIM_INT_USART3, isr_usart3);

    HANDLE th[4];
    th[0] = CreateThread(NULL, 0, rcc_thread, NULL, 0, NULL);
    /* CMSIS SetSysClockTo72() gives HSE only HSE_STARTUP_TIMEOUT (0x500) poll
     * iterations - a few microseconds on a PC.  The RCC model must already be
     * spinning when SystemInit() runs, otherwise "HSE failed" and the chip
     * stays on HSI (the firmware then ends up at 44 MHz). */
    SetThreadPriority(th[0], THREAD_PRIORITY_TIME_CRITICAL);
    while (!rcc_alive) Sleep(0);
    th[1] = CreateThread(NULL, 0, monitor_thread, NULL, 0, NULL);
    th[2] = CreateThread(NULL, 0, rx_thread, NULL, 0, NULL);
    th[3] = CreateThread(NULL, 0, link_rx_thread, NULL, 0, NULL);
    SetThreadPriority(th[1], THREAD_PRIORITY_ABOVE_NORMAL);
    SetThreadPriority(th[2], THREAD_PRIORITY_TIME_CRITICAL);

    printf("stm32_sim: body_control firmware starting (hub %s:%d)\n", hub_host, hub_port);
    SystemInit();       /* Reset_Handler: bl SystemInit */
    return fw_main();   /* Reset_Handler: bl main */
}
