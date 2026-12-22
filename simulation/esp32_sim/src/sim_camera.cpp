// Simulated esp32-camera driver.
//
// The OV2640 is replaced by the simulator's 3D world: the hub forwards JPEG
// frames rendered from the car's camera pose (resolution / quality as
// configured here by esp_camera_init()).  Driver semantics kept:
//   - fb_count frame buffers, CAMERA_GRAB_LATEST returns the newest frame
//   - esp_camera_fb_get() waits for a frame that was not handed out before
//     and gives up after 4 s (FB_GET_TIMEOUT in cam_hal.c) returning NULL
//   - every fb must be returned; with all buffers taken fb_get blocks
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <mutex>
#include <vector>

#include "Arduino.h"
#include "esp_camera.h"
#include "sim_link.h"

const resolution_info_t resolution[FRAMESIZE_INVALID] = {
    {96, 96}, {160, 120}, {176, 144}, {240, 176}, {240, 240}, {320, 240}, {400, 296},
    {480, 320}, {640, 480}, {800, 600}, {1024, 768}, {1280, 720}, {1280, 1024}, {1600, 1200},
};

namespace {
struct Slot {
    camera_fb_t fb{};
    std::vector<uint8_t> data;
    bool taken = false;
    unsigned long long seq = 0;
};

std::mutex m;
std::condition_variable cv;
bool inited = false;
int fault = 0; // 1 = sensor not detected on next init, 2 = stop delivering frames
camera_config_t cfg{};
std::vector<uint8_t> latest;
unsigned long long latest_seq = 0, latest_t = 0, handed_seq = 0;
std::vector<Slot> slots;
sensor_t sensor{};
int brightness = 0, quality = 12;

int set_brightness(sensor_t *, int level)
{
    brightness = level;
    sim_camera_announce();
    return 0;
}
int set_quality(sensor_t *, int q)
{
    quality = q;
    sim_camera_announce();
    return 0;
}
int set_noop(sensor_t *, int) { return 0; }
int set_framesize(sensor_t *, framesize_t fs)
{
    cfg.frame_size = fs;
    sim_camera_announce();
    return 0;
}
} // namespace

void sim_camera_announce()
{
    if (!inited) return;
    const auto &r = resolution[cfg.frame_size];
    sim_link_sendf("CAMCFG %u %u %d %d %u\n", r.width, r.height, quality, brightness, (unsigned)cfg.fb_count);
}

bool sim_camera_ready() { return inited; }

void sim_camera_set_fault(int f)
{
    std::lock_guard<std::mutex> g(m);
    fault = f;
}

void sim_camera_push_frame(std::vector<uint8_t> &&jpeg, unsigned long long seq, unsigned long long t_us)
{
    std::lock_guard<std::mutex> g(m);
    if (!inited || fault == 2) return;
    latest = std::move(jpeg);
    latest_seq = seq;
    latest_t = t_us;
    cv.notify_all();
}

esp_err_t esp_camera_init(const camera_config_t *config)
{
    if (!g_sim.camera_present || fault == 1) {
        delay(300);
        sim_link_sendf("CAMINIT fail\n");
        return ESP_ERR_CAMERA_NOT_DETECTED;
    }
    if (config->pixel_format != PIXFORMAT_JPEG || config->frame_size >= FRAMESIZE_INVALID) {
        sim_log("esp_camera_init: simulator only renders JPEG frames");
        return ESP_FAIL;
    }
    delay(150); // SCCB probe + sensor register init
    std::lock_guard<std::mutex> g(m);
    cfg = *config;
    quality = config->jpeg_quality;
    slots.assign(config->fb_count ? config->fb_count : 1, Slot());
    sensor = sensor_t{};
    sensor.id.PID = OV2640_PID;
    sensor.id.MIDH = 0x7F;
    sensor.id.MIDL = 0xA2;
    sensor.pixformat = PIXFORMAT_JPEG;
    sensor.set_brightness = set_brightness;
    sensor.set_contrast = set_noop;
    sensor.set_saturation = set_noop;
    sensor.set_quality = set_quality;
    sensor.set_framesize = set_framesize;
    sensor.set_vflip = set_noop;
    sensor.set_hmirror = set_noop;
    inited = true;
    sim_link_sendf("CAMINIT ok\n");
    sim_camera_announce();
    return ESP_OK;
}

esp_err_t esp_camera_deinit(void)
{
    std::lock_guard<std::mutex> g(m);
    inited = false;
    return ESP_OK;
}

sensor_t *esp_camera_sensor_get(void) { return inited ? &sensor : nullptr; }

camera_fb_t *esp_camera_fb_get(void)
{
    std::unique_lock<std::mutex> lk(m);
    if (!inited) return nullptr;
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(4000);
    // tell the hub someone is pulling frames (the renderer idles at a low rate otherwise)
    sim_link_sendf("FBWANT %llu\n", (unsigned long long)sim_now_us());
    Slot *slot = nullptr;
    while (true) {
        slot = nullptr;
        for (auto &s : slots)
            if (!s.taken) { slot = &s; break; }
        bool fresh = latest_seq > handed_seq && !latest.empty();
        if (slot && fresh) break;
        if (cv.wait_until(lk, deadline) == std::cv_status::timeout) {
            lk.unlock();
            Serial.println("cam_hal: Failed to get the frame on time!");
            return nullptr;
        }
    }
    slot->data = latest;
    slot->seq = latest_seq;
    slot->taken = true;
    handed_seq = latest_seq;
    const auto &r = resolution[cfg.frame_size];
    slot->fb.buf = slot->data.data();
    slot->fb.len = slot->data.size();
    slot->fb.width = r.width;
    slot->fb.height = r.height;
    slot->fb.format = PIXFORMAT_JPEG;
    slot->fb.timestamp.tv_sec = (long)(latest_t / 1000000ULL);
    slot->fb.timestamp.tv_usec = (long)(latest_t % 1000000ULL);
    unsigned long long seq = latest_seq;
    lk.unlock();
    sim_link_sendf("FBGET %llu %llu %zu\n", (unsigned long long)sim_now_us(), seq, slot->fb.len);
    return &slot->fb;
}

void esp_camera_fb_return(camera_fb_t *fb)
{
    std::lock_guard<std::mutex> g(m);
    for (auto &s : slots) {
        if (&s.fb == fb) {
            s.taken = false;
            break;
        }
    }
    cv.notify_all();
}
