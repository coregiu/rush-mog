#pragma once
#include "Arduino.h"
#include "WiFiClient.h"

typedef enum { WIFI_OFF = 0, WIFI_STA = 1, WIFI_AP = 2, WIFI_AP_STA = 3 } wifi_mode_t;

// Simulated soft-AP: "joining the RUSH-MOG hotspot" means opening the page on
// this PC (or from the LAN when the simulator is started with --lan).
class WiFiClass {
public:
    bool mode(wifi_mode_t m);
    bool setSleep(bool enable);
    bool softAPConfig(IPAddress local_ip, IPAddress gateway, IPAddress subnet);
    bool softAP(const char *ssid, const char *passphrase = nullptr, int channel = 1, int ssid_hidden = 0,
                int max_connection = 4);
    IPAddress softAPIP();
};
extern WiFiClass WiFi;
