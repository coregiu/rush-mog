#include "bus_servo.h"
#include "config.h"

#include <stdio.h>
#include <string.h>

BusServoBus::BusServoBus(HardwareSerial &serial, uint8_t txPin, uint8_t rxPin, uint32_t baud)
    : serial_(serial),
      txPin_(txPin),
      rxPin_(rxPin),
      baud_(baud),
      initialized_(false) {}

bool BusServoBus::begin() {
  if (initialized_) return true;
  /* Arduino ESP32: begin(baud, config, rxPin, txPin)。ESP32 -> 转接板 RX，转接板 TX -> ESP32 RX。 */
  serial_.begin(baud_, SERIAL_8N1, rxPin_, txPin_);
  delay(ARM_BUS_BOOT_DELAY_MS);
  flushInput();
  initialized_ = true;
  return true;
}

void BusServoBus::flushInput() {
  while (serial_.available() > 0) {
    serial_.read();
  }
}

bool BusServoBus::sendFrame(const char *frame) {
  if (!initialized_ || frame == nullptr) return false;
  /* 丢弃上一条指令的 #OK! 等非查询回包，避免 UART RX 缓存堆积。 */
  flushInput();
  serial_.print(frame);
  serial_.flush();
  delay(ARM_BUS_CMD_GAP_MS);
  return true;
}

bool BusServoBus::setPosition(uint8_t id, uint16_t pulseUs, uint16_t timeMs) {
  if (pulseUs < ARM_BUS_PULSE_MIN) pulseUs = ARM_BUS_PULSE_MIN;
  if (pulseUs > ARM_BUS_PULSE_MAX) pulseUs = ARM_BUS_PULSE_MAX;
  if (timeMs > ARM_BUS_MAX_MOVE_TIME_MS) timeMs = ARM_BUS_MAX_MOVE_TIME_MS;
  char frame[24];
  int n = snprintf(frame, sizeof(frame), "#%03uP%04uT%04u!", id, pulseUs, timeMs);
  if (n <= 0 || n >= static_cast<int>(sizeof(frame))) return false;
  return sendFrame(frame);
}

bool BusServoBus::stop(uint8_t id) {
  char frame[20];
  int n = snprintf(frame, sizeof(frame), "#%03uPDST!", id);
  if (n <= 0 || n >= static_cast<int>(sizeof(frame))) return false;
  return sendFrame(frame);
}

bool BusServoBus::relax(uint8_t id) {
  char frame[20];
  int n = snprintf(frame, sizeof(frame), "#%03uPULK!", id);
  if (n <= 0 || n >= static_cast<int>(sizeof(frame))) return false;
  return sendFrame(frame);
}

bool BusServoBus::torqueOn(uint8_t id) {
  char frame[20];
  int n = snprintf(frame, sizeof(frame), "#%03uPULR!", id);
  if (n <= 0 || n >= static_cast<int>(sizeof(frame))) return false;
  return sendFrame(frame);
}

bool BusServoBus::setMode(uint8_t id, uint8_t mode) {
  if (mode < 1 || mode > 8) return false;
  char frame[20];
  int n = snprintf(frame, sizeof(frame), "#%03uPMOD%u!", id, mode);
  if (n <= 0 || n >= static_cast<int>(sizeof(frame))) return false;
  bool ok = sendFrame(frame);
  delay(ARM_BUS_MODE_SETTLE_MS);
  flushInput();
  return ok;
}

bool BusServoBus::parsePositionFrame(const char *frame, uint8_t expectedId, uint16_t *pulseUs) {
  if (frame == nullptr || pulseUs == nullptr) return false;
  size_t len = strlen(frame);
  /* 回包 #002P0567! 去掉首尾后为 "002P0567"（3 位 ID + P + 4 位脉宽）。 */
  if (len != 8 || frame[3] != 'P') return false;
  for (size_t i = 0; i < 3; ++i) {
    if (frame[i] < '0' || frame[i] > '9') return false;
  }
  for (size_t i = 4; i < 8; ++i) {
    if (frame[i] < '0' || frame[i] > '9') return false;
  }
  uint8_t id = static_cast<uint8_t>((frame[0] - '0') * 100 +
                                    (frame[1] - '0') * 10 +
                                    (frame[2] - '0'));
  uint16_t pulse = static_cast<uint16_t>((frame[4] - '0') * 1000 +
                                         (frame[5] - '0') * 100 +
                                         (frame[6] - '0') * 10 +
                                         (frame[7] - '0'));
  if (id != expectedId) return false;
  *pulseUs = pulse;
  return true;
}

bool BusServoBus::readPosition(uint8_t id, uint16_t timeoutMs, uint16_t *pulseUs) {
  if (!initialized_ || pulseUs == nullptr) return false;
  if (!begin()) return false;
  flushInput();

  char query[20];
  int n = snprintf(query, sizeof(query), "#%03uPRAD!", id);
  if (n <= 0 || n >= static_cast<int>(sizeof(query))) return false;
  if (!sendFrame(query)) return false;

  char frame[16];
  size_t len = 0;
  bool collecting = false;
  uint32_t start = millis();
  while (millis() - start < timeoutMs) {
    while (serial_.available() > 0) {
      char c = static_cast<char>(serial_.read());
      if (c == '#') {
        collecting = true;
        len = 0;
      } else if (collecting) {
        if (c == '!') {
          frame[len] = '\0';
          collecting = false;
          if (parsePositionFrame(frame, id, pulseUs)) {
            flushInput();
            return true;
          }
          len = 0;
        } else if (len < sizeof(frame) - 1) {
          frame[len++] = c;
        } else {
          collecting = false;
          len = 0;
        }
      }
    }
    delay(1);
  }
  flushInput();
  return false;
}

bool BusServoBus::probe(uint8_t id, uint16_t timeoutMs) {
  uint16_t pulse = 0;
  return readPosition(id, timeoutMs, &pulse);
}
