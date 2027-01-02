#ifndef ARM_BUS_SERVO_H
#define ARM_BUS_SERVO_H

#include <Arduino.h>
#include <HardwareSerial.h>

/*
 *  ASCII 总线舵机串口驱动（115200 8N1，单线半双工由转接板完成）。
 *
 * 指令格式：
 *   定位：#<ID 3位>P<脉宽 4位>T<时间 ms 4位>!
 *   读取位置：#<ID>PRAD! -> 回包 #<ID>P<脉宽 4位>!
 *   停止：#<ID>PDST!
 *   卸力：#<ID>PULK!
 *   恢复扭力：#<ID>PULR!
 *   模式：#<ID>PMOD<模式>!
 *
 * ESP32 通过 UART TX/RX 连接总线舵机转接板（如 ZL-IS2）的 RX/TX；
 * 舵机总线本身的单线半双工与电平转换由转接板负责。
 */
class BusServoBus {
 public:
  BusServoBus(HardwareSerial &serial, uint8_t txPin, uint8_t rxPin, uint32_t baud);

  /* 初始化 UART（幂等）。 */
  bool begin();

  bool setPosition(uint8_t id, uint16_t pulseUs, uint16_t timeMs);
  bool stop(uint8_t id);
  bool relax(uint8_t id);
  bool torqueOn(uint8_t id);
  bool setMode(uint8_t id, uint8_t mode);

  /* 查询位置；成功解析到指定 ID 的 #IDPxxxx! 回包时返回 true。 */
  bool readPosition(uint8_t id, uint16_t timeoutMs, uint16_t *pulseUs);

  /* 探测舵机是否在线（PRAD 回包）。 */
  bool probe(uint8_t id, uint16_t timeoutMs);

  void flushInput();

 private:
  bool sendFrame(const char *frame);
  static bool parsePositionFrame(const char *frame, uint8_t expectedId, uint16_t *pulseUs);

  HardwareSerial &serial_;
  uint8_t txPin_;
  uint8_t rxPin_;
  uint32_t baud_;
  bool initialized_;
};

#endif /* ARM_BUS_SERVO_H */
