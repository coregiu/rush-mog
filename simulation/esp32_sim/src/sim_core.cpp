// Host runtime for the PC build of edge_server (esp32_sim.exe):
// time base, FreeRTOS shim, serial ports, file systems, hub link, main().
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <mmsystem.h>
#include "../../tools/sim_win.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdarg>
#include <cstdio>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
#include <sys/stat.h>

#include "Arduino.h"
#include "Esp.h"
#include "FS.h"
#include "LittleFS.h"
#include "SD_MMC.h"
#include "WiFi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "sim_link.h"

// ------------------------------------------------------------------ options
SimOptions g_sim;

// --------------------------------------------------------------------- time
static LARGE_INTEGER qpf, qp0;
static void time_init()
{
    QueryPerformanceFrequency(&qpf);
    QueryPerformanceCounter(&qp0);
}
uint64_t sim_now_us()
{
    LARGE_INTEGER n;
    QueryPerformanceCounter(&n);
    return (uint64_t)((n.QuadPart - qp0.QuadPart) * 1000000.0 / qpf.QuadPart);
}
unsigned long millis() { return (unsigned long)(sim_now_us() / 1000); }
unsigned long micros() { return (unsigned long)sim_now_us(); }
// Precise sleep without burning a core: a per-thread high-resolution
// waitable timer (Windows 10 1803+), Sleep() as fallback.
static void sleep_us(uint64_t us)
{
    static thread_local HANDLE timer = CreateWaitableTimerExW(NULL, NULL, 0x00000002 /* HIGH_RESOLUTION */, TIMER_ALL_ACCESS);
    uint64_t end = sim_now_us() + us;
    for (;;) {
        uint64_t now = sim_now_us();
        if (now + 50 >= end) return;
        uint64_t d = end - now;
        if (timer) {
            LARGE_INTEGER due;
            due.QuadPart = -(LONGLONG)(d * 10); // 100 ns units, relative
            SetWaitableTimer(timer, &due, 0, NULL, NULL, FALSE);
            WaitForSingleObject(timer, INFINITE);
        } else {
            Sleep(d > 1500 ? (DWORD)(d / 1000) : 1);
        }
    }
}
void delay(uint32_t ms)
{
    if (ms == 0) { Sleep(0); return; }
    sleep_us((uint64_t)ms * 1000);
}
void yield() { Sleep(0); }

// ----------------------------------------------------------- FreeRTOS shim
void vTaskDelay(TickType_t ticks)
{
    if (ticks == 0) { Sleep(0); return; }
    sleep_us((uint64_t)ticks * 1000);
}
TickType_t xTaskGetTickCount() { return (TickType_t)(sim_now_us() / 1000); }

BaseType_t xTaskCreatePinnedToCore(TaskFunction_t fn, const char *name, uint32_t stack, void *arg, UBaseType_t prio,
                                   TaskHandle_t *handle, BaseType_t core)
{
    (void)stack; (void)core;
    std::string nm = name ? name : "task";
    std::thread t([fn, arg, nm, prio]() {
        // ESP-IDF priorities 1..24; map the time-critical ones up a notch
        if (prio >= 4) SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
        fn(arg);
        sim_log("task '%s' returned (on ESP-IDF this aborts)", nm.c_str());
    });
    if (handle) *handle = (TaskHandle_t)(uintptr_t)t.native_handle();
    t.detach();
    return pdPASS;
}
BaseType_t xTaskCreate(TaskFunction_t fn, const char *name, uint32_t stack, void *arg, UBaseType_t prio,
                       TaskHandle_t *handle)
{
    return xTaskCreatePinnedToCore(fn, name, stack, arg, prio, handle, 0);
}

struct SimSemaphore {
    std::timed_mutex m;
};
SemaphoreHandle_t xSemaphoreCreateMutex() { return new SimSemaphore(); }
BaseType_t xSemaphoreTake(SemaphoreHandle_t h, TickType_t ticks)
{
    if (!h) return pdFALSE;
    if (ticks == portMAX_DELAY) { h->m.lock(); return pdTRUE; }
    return h->m.try_lock_for(std::chrono::milliseconds(ticks)) ? pdTRUE : pdFALSE;
}
BaseType_t xSemaphoreGive(SemaphoreHandle_t h)
{
    if (!h) return pdFALSE;
    h->m.unlock();
    return pdTRUE;
}

// ---------------------------------------------------------------- hub link
static SOCKET link_sock = INVALID_SOCKET;
static std::mutex link_send_m;
static std::atomic<bool> link_up{false};

void sim_link_send(const char *data, size_t len)
{
    std::lock_guard<std::mutex> g(link_send_m);
    if (link_sock == INVALID_SOCKET) return;
    size_t off = 0;
    while (off < len) {
        int n = send(link_sock, data + off, (int)(len - off), 0);
        if (n <= 0) {
            closesocket(link_sock);
            link_sock = INVALID_SOCKET;
            link_up = false;
            return;
        }
        off += (size_t)n;
    }
}
void sim_link_sendf(const char *fmt, ...)
{
    char buf[1024];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    if (n < 0) return;
    if (n >= (int)sizeof buf) n = (int)sizeof buf - 1;
    sim_link_send(buf, (size_t)n);
}
void sim_log(const char *fmt, ...)
{
    char buf[900];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    fprintf(stdout, "[sim] %s\n", buf);
    sim_link_sendf("SIMLOG %llu %s\n", (unsigned long long)sim_now_us(), buf);
}

static int hexv(int c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

extern HardwareSerial SerialSTM32;
extern HardwareSerial SerialLiDAR;

static bool recv_exact(SOCKET s, char *buf, size_t n)
{
    size_t off = 0;
    while (off < n) {
        int r = recv(s, buf + off, (int)(n - off), 0);
        if (r <= 0) return false;
        off += (size_t)r;
    }
    return true;
}

static void handle_link_line(SOCKET s, const std::string &line)
{
    if (line.rfind("FRAME ", 0) == 0) {
        unsigned long long len = 0, seq = 0, t = 0;
        if (sscanf(line.c_str() + 6, "%llu %llu %llu", &len, &seq, &t) >= 2 && len < 4 * 1024 * 1024) {
            std::vector<uint8_t> jpg(len);
            if (!recv_exact(s, (char *)jpg.data(), len)) return;
            sim_camera_push_frame(std::move(jpg), seq, t);
        }
    } else if (line.rfind("RXU ", 0) == 0) {
        int uart = atoi(line.c_str() + 4);
        const char *p = strchr(line.c_str() + 4, ' ');
        std::vector<uint8_t> b;
        if (p) {
            for (p++; p[0] && p[1]; p += 2) {
                int h = hexv(p[0]), l = hexv(p[1]);
                if (h < 0 || l < 0) break;
                b.push_back((uint8_t)(h * 16 + l));
            }
        }
        if (uart == 1) SerialSTM32.sim_push_rx(b.data(), b.size());
        else if (uart == 2) SerialLiDAR.sim_push_rx(b.data(), b.size());
    } else if (line.rfind("PING", 0) == 0) {
        sim_link_sendf("PONG %s %llu\n", line.size() > 5 ? line.c_str() + 5 : "", (unsigned long long)sim_now_us());
    } else if (line.rfind("CAMFAULT ", 0) == 0) {
        sim_camera_set_fault(atoi(line.c_str() + 9));
    }
}

static void link_thread()
{
    for (;;) {
        SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_port = htons((u_short)g_sim.hub_port);
        inet_pton(AF_INET, g_sim.hub_host.c_str(), &a.sin_addr);
        if (connect(s, (sockaddr *)&a, sizeof a) != 0) {
            closesocket(s);
            Sleep(500);
            continue;
        }
        BOOL nd = TRUE;
        setsockopt(s, IPPROTO_TCP, TCP_NODELAY, (const char *)&nd, sizeof nd);
        {
            std::lock_guard<std::mutex> g(link_send_m);
            link_sock = s;
        }
        link_up = true;
        sim_link_sendf("HELLO esp32 %lu %llu\n", (unsigned long)GetCurrentProcessId(), (unsigned long long)sim_now_us());
        sim_camera_announce();
        if (SerialSTM32.baud()) sim_link_sendf("UARTCFG 1 %lu\n", SerialSTM32.baud());
        if (SerialLiDAR.baud()) sim_link_sendf("UARTCFG 2 %lu\n", SerialLiDAR.baud());
        std::string line;
        char c;
        for (;;) {
            int r = recv(s, &c, 1, 0);
            if (r <= 0) break;
            if (c == '\n') {
                if (!line.empty() && line.back() == '\r') line.pop_back();
                handle_link_line(s, line);
                line.clear();
            } else if (line.size() < 65536) {
                line.push_back(c);
            }
        }
        {
            std::lock_guard<std::mutex> g(link_send_m);
            if (link_sock == s) {
                closesocket(link_sock);
                link_sock = INVALID_SOCKET;
            }
        }
        link_up = false;
        Sleep(300);
    }
}

// ---------------------------------------------------------- HardwareSerial
HardwareSerial Serial(0);

void HardwareSerial::begin(unsigned long baud, uint32_t config, int8_t rxPin, int8_t txPin)
{
    (void)config; (void)rxPin; (void)txPin;
    baud_ = baud;
    if (uart_ != 0) sim_link_sendf("UARTCFG %d %lu\n", uart_, baud);
}

size_t HardwareSerial::write(const uint8_t *buf, size_t n)
{
    if (uart_ == 0) {
        // debug console -> stdout + hub log, line by line
        for (size_t i = 0; i < n; i++) {
            char c = (char)buf[i];
            if (c == '\n') {
                if (!linebuf_.empty() && linebuf_.back() == '\r') linebuf_.pop_back();
                fprintf(stdout, "%s\n", linebuf_.c_str());
                sim_link_sendf("LOG %llu %s\n", (unsigned long long)sim_now_us(), linebuf_.c_str());
                linebuf_.clear();
            } else {
                linebuf_.push_back(c);
            }
        }
        return n;
    }
    if (baud_ == 0) return 0; // UART not started: nothing leaves the pin
    std::string hex;
    static const char *H = "0123456789abcdef";
    for (size_t i = 0; i < n; i++) {
        hex.push_back(H[buf[i] >> 4]);
        hex.push_back(H[buf[i] & 15]);
    }
    sim_link_sendf("TX %llu %d %lu %s\n", (unsigned long long)sim_now_us(), uart_, baud_, hex.c_str());
    return n;
}

size_t HardwareSerial::printf(const char *fmt, ...)
{
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    if (n < 0) return 0;
    if (n >= (int)sizeof buf) n = (int)sizeof buf - 1;
    return write((const uint8_t *)buf, (size_t)n);
}

int HardwareSerial::available()
{
    std::lock_guard<std::mutex> g(rxm_);
    return (int)rx_.size();
}
int HardwareSerial::read()
{
    std::lock_guard<std::mutex> g(rxm_);
    if (rx_.empty()) return -1;
    int c = rx_.front();
    rx_.pop_front();
    return c;
}
void HardwareSerial::sim_push_rx(const uint8_t *buf, size_t n)
{
    std::lock_guard<std::mutex> g(rxm_);
    for (size_t i = 0; i < n && rx_.size() < 256; i++) rx_.push_back(buf[i]); // 256 B RX buffer
}

// ------------------------------------------------------------------- ESP
EspClass ESP;
uint32_t EspClass::getFreeHeap() { return 236000u; }               // typical S3 Arduino after WiFi AP + WebServer
uint32_t EspClass::getFreePsram() { return sim_camera_ready() ? 8257000u : 8386000u; } // 8 MB OPI minus 2 FBs

// ------------------------------------------------------------------ WiFi
WiFiClass WiFi;
static IPAddress ap_ip(192, 168, 4, 1);
bool WiFiClass::mode(wifi_mode_t m) { sim_link_sendf("WIFI mode %d\n", (int)m); return true; }
bool WiFiClass::setSleep(bool enable) { (void)enable; return true; }
bool WiFiClass::softAPConfig(IPAddress local_ip, IPAddress gateway, IPAddress subnet)
{
    (void)gateway; (void)subnet;
    ap_ip = local_ip;
    return true;
}
bool WiFiClass::softAP(const char *ssid, const char *passphrase, int channel, int ssid_hidden, int max_connection)
{
    sim_link_sendf("WIFI softap %s ch=%d hidden=%d max=%d\n", ssid, channel, ssid_hidden, max_connection);
    (void)passphrase;
    return ssid && strlen(ssid) > 0 && (!passphrase || strlen(passphrase) >= 8);
}
// The page builds stream URLs from location.hostname, so only the legacy
// /stream redirect uses this; answer with the address the browser can reach.
IPAddress WiFiClass::softAPIP()
{
    unsigned a, b, c, d;
    if (sscanf(g_sim.public_host.c_str(), "%u.%u.%u.%u", &a, &b, &c, &d) == 4) return IPAddress(a, b, c, d);
    return ap_ip;
}

// ------------------------------------------------------------------- FS
LittleFSFS LittleFS;
SDMMCFS SD_MMC;

int fs::File::available()
{
    if (!f_) return 0;
    long pos = ftell(f_.get());
    return pos < 0 ? 0 : (int)(size_ - (size_t)pos);
}
int fs::File::read()
{
    if (!f_) return -1;
    return fgetc(f_.get());
}
size_t fs::File::read(uint8_t *buf, size_t n)
{
    if (!f_) return 0;
    return fread(buf, 1, n, f_.get());
}

std::string fs::FS::resolve(const String &path) const
{
    std::string p = path.str();
    if (p.empty() || p[0] != '/') p = "/" + p;
    return root_ + p;
}
bool fs::FS::exists(const String &path)
{
    if (!mounted_) return false;
    struct _stat64 st;
    return _stat64(resolve(path).c_str(), &st) == 0 && !(st.st_mode & _S_IFDIR);
}
fs::File fs::FS::open(const String &path, const char *mode)
{
    if (!mounted_ || !mode || mode[0] != 'r') return File(); // firmware only reads
    std::string full = resolve(path);
    FILE *f = fopen(full.c_str(), "rb");
    if (!f) return File();
    struct _stat64 st;
    _stat64(full.c_str(), &st);
    return File(std::shared_ptr<FILE>(f, fclose), (size_t)st.st_size, path);
}

bool LittleFSFS::begin(bool formatOnFail, const char *basePath, uint8_t maxOpenFiles, const char *partitionLabel)
{
    (void)formatOnFail; (void)basePath; (void)maxOpenFiles; (void)partitionLabel;
    struct _stat64 st;
    mounted_ = !g_sim.littlefs_dir.empty() && _stat64(g_sim.littlefs_dir.c_str(), &st) == 0;
    root_ = g_sim.littlefs_dir;
    return mounted_;
}
bool SDMMCFS::setPins(int clk, int cmd, int d0, int d1, int d2, int d3)
{
    sim_link_sendf("SDPINS %d %d %d %d %d %d\n", clk, cmd, d0, d1, d2, d3);
    return true;
}
bool SDMMCFS::begin(const char *mountpoint, bool mode1bit, bool format_if_mount_failed, int sdmmc_frequency,
                    uint8_t maxOpenFiles)
{
    (void)mountpoint; (void)mode1bit; (void)format_if_mount_failed; (void)sdmmc_frequency; (void)maxOpenFiles;
    struct _stat64 st;
    mounted_ = g_sim.sdcard_present && !g_sim.sdcard_dir.empty() && _stat64(g_sim.sdcard_dir.c_str(), &st) == 0;
    root_ = g_sim.sdcard_dir;
    return mounted_;
}

// ------------------------------------------------------------------ main
static void usage()
{
    printf("esp32_sim [--hub host:port] [--http-port N] [--stream-port N] [--bind addr] [--public-host addr]\n"
           "          [--littlefs dir] [--sdcard dir] [--no-sdcard] [--no-camera]\n");
}

int sim_map_port(int fw_port)
{
    if (fw_port == 80) return g_sim.http_port;
    if (fw_port == 8080) return g_sim.stream_port;
    return fw_port;
}

int main(int argc, char **argv)
{
    setvbuf(stdout, nullptr, _IONBF, 0);
    SetConsoleOutputCP(CP_UTF8);
    time_init();
    sim_win_realtime_setup();
    for (int i = 1; i < argc; i++) {
        std::string a = argv[i];
        auto next = [&](void) -> std::string { return i + 1 < argc ? argv[++i] : ""; };
        if (a == "--hub") {
            std::string v = next();
            auto c = v.rfind(':');
            if (c != std::string::npos) {
                g_sim.hub_host = v.substr(0, c);
                g_sim.hub_port = atoi(v.c_str() + c + 1);
            }
        } else if (a == "--http-port") g_sim.http_port = atoi(next().c_str());
        else if (a == "--stream-port") g_sim.stream_port = atoi(next().c_str());
        else if (a == "--bind") g_sim.bind_addr = next();
        else if (a == "--public-host") g_sim.public_host = next();
        else if (a == "--littlefs") g_sim.littlefs_dir = next();
        else if (a == "--sdcard") g_sim.sdcard_dir = next();
        else if (a == "--no-sdcard") g_sim.sdcard_present = false;
        else if (a == "--no-camera") g_sim.camera_present = false;
        else if (a == "-h" || a == "--help") { usage(); return 0; }
    }
    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);
    std::thread(link_thread).detach();
    // give the link a moment so boot logs reach the hub (ESP boot ROM time)
    for (int i = 0; i < 50 && !link_up; i++) Sleep(10);

    setup();
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_NORMAL);
    for (;;) {
        loop(); // Arduino loopTask
    }
}
