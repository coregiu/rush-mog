// WiFiClient / WiFiServer over Winsock (loopback or LAN).  Same API and
// blocking behaviour as arduino-esp32 2.0.x: write() blocks until sent or the
// peer stalls, available()/read() never block, copies share one socket.
#pragma once
#include <cstdint>
#include <cstddef>
#include <memory>

struct SimSocket;

class WiFiClient {
public:
    WiFiClient() {}
    explicit WiFiClient(std::shared_ptr<SimSocket> s) : s_(std::move(s)) {}
    int available();
    int read();
    int read(uint8_t *buf, size_t n);
    size_t write(const uint8_t *buf, size_t n);
    size_t write(uint8_t c) { return write(&c, 1); }
    uint8_t connected();
    void stop();
    int setNoDelay(bool nodelay);
    explicit operator bool() const;
    bool operator!() const { return !static_cast<bool>(*this); }

private:
    std::shared_ptr<SimSocket> s_;
};

class WiFiServer {
public:
    explicit WiFiServer(uint16_t port);
    ~WiFiServer();
    void begin();
    WiFiClient available(); // non-blocking accept
    WiFiClient accept() { return available(); }

private:
    uint16_t port_;
    uintptr_t listen_ = ~(uintptr_t)0;
};
