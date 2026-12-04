// HardwareSerial for the PC build.  UART0 (Serial) is the debug console and
// goes to stdout + hub log; UART1/UART2 bytes go to the hub, which wires them
// to the simulated STM32 (UART1 -> STM32 USART3) or drops them (UART2, LiDAR).
#pragma once
#include <cstdint>
#include <cstddef>
#include <mutex>
#include <deque>
#include "WString.h"
#include "IPAddress.h"

#define SERIAL_8N1 0x800001c

class HardwareSerial {
public:
    explicit HardwareSerial(int uart_nr) : uart_(uart_nr) {}
    void begin(unsigned long baud, uint32_t config = SERIAL_8N1, int8_t rxPin = -1, int8_t txPin = -1);
    void end() {}

    size_t write(uint8_t c) { return write(&c, 1); }
    size_t write(const uint8_t *buf, size_t n);
    size_t write(const char *s) { return write((const uint8_t *)s, strlen(s)); }

    size_t print(const String &s) { return write((const uint8_t *)s.c_str(), s.length()); }
    size_t print(const char *s) { return write(s); }
    size_t print(char c) { return write((uint8_t)c); }
    size_t print(int v) { return print(String(v)); }
    size_t print(unsigned v) { return print(String(v)); }
    size_t print(long v) { return print(String(v)); }
    size_t print(unsigned long v) { return print(String(v)); }
    size_t print(const IPAddress &ip) { return print(ip.toString()); }

    size_t println() { return write("\r\n"); }
    template <typename T> size_t println(const T &v) { size_t n = print(v); return n + println(); }

    size_t printf(const char *fmt, ...) __attribute__((format(printf, 2, 3)));

    int available();
    int read();
    void flush() {}
    operator bool() const { return true; }

    // sim: bytes arriving on RX from the hub
    void sim_push_rx(const uint8_t *buf, size_t n);
    int uart() const { return uart_; }
    unsigned long baud() const { return baud_; }

private:
    int uart_;
    unsigned long baud_ = 0;
    std::mutex rxm_;
    std::deque<uint8_t> rx_;
    std::string linebuf_;
};

extern HardwareSerial Serial;
