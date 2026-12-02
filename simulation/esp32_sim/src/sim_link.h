// Internal glue of esp32_sim (not seen by the firmware sources).
#pragma once
#include <cstdint>
#include <cstddef>
#include <string>
#include <vector>

struct SimOptions {
    std::string hub_host = "127.0.0.1";
    int hub_port = 7102;
    int http_port = 8001;      // firmware port 80
    int stream_port = 8080;    // firmware port 8080
    std::string bind_addr = "127.0.0.1";
    std::string public_host = "127.0.0.1";
    std::string littlefs_dir;  // edge_server/data
    std::string sdcard_dir;    // edge_server/sdcard
    bool sdcard_present = true;
    bool camera_present = true;
};
extern SimOptions g_sim;

uint64_t sim_now_us();
int sim_map_port(int fw_port);
void sim_link_send(const char *data, size_t len);
void sim_link_sendf(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
void sim_log(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

void sim_camera_push_frame(std::vector<uint8_t> &&jpeg, unsigned long long seq, unsigned long long t_us);
void sim_camera_announce();
void sim_camera_set_fault(int fault);
bool sim_camera_ready();
