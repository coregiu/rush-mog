#ifndef ARM_CONTROLLER_H
#define ARM_CONTROLLER_H

#include <Arduino.h>
#include <freertos/FreeRTOS.h>
#include <freertos/portmacro.h>
#include "bus_servo.h"

struct ArmStatus {
  bool ready;
  bool busy;
  bool relaxed;
  uint8_t angles[6];  // j1..j5 + gripper（逻辑角度，度）
  uint32_t rejected;
};

class ArmController {
 public:
  explicit ArmController(BusServoBus &bus);

  /* 上电初始化目标角，探测总线舵机并进入定位模式。 */
  void begin();
  /* 命令任务周期调用：未就绪/掉线时自动重试。 */
  void poll();
  /* 执行一帧机械臂命令：Q/R/S/T/U/W<j>,<angle>；成功返回 true。 */
  bool execute(const String &command);
  /* 线程安全地读取状态快照给遥测任务。 */
  void snapshot(ArmStatus *out) const;

 private:
  bool ensureReady();
  bool writeAll(uint16_t timeMs);
  bool writeTargets(const uint8_t *targets, uint16_t timeMs);
  bool moveJoint(uint8_t index, int angleDeg);
  bool stopAll();
  bool relaxAll();
  bool torqueOnAll();
  void refreshPositions();
  void markBusyMs(uint32_t ms);
  static bool busyNow();
  static uint16_t moveTimeForDelta(uint8_t delta);
  static uint8_t clampAngle(uint8_t index, int angle);
  static uint16_t angleToPulse(uint8_t index, uint8_t angle);
  static uint8_t pulseToAngle(uint8_t index, uint16_t pulse);

  BusServoBus &bus_;
  mutable portMUX_TYPE mux_ = portMUX_INITIALIZER_UNLOCKED;
  bool ready_;
  bool relaxed_;
  uint8_t angles_[6];
  uint32_t rejected_;
  uint32_t lastProbeMs_;
  uint32_t lastHealthMs_;
  uint8_t healthIndex_;
};

#endif /* ARM_CONTROLLER_H */
