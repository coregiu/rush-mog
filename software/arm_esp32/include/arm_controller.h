#ifndef ARM_CONTROLLER_H
#define ARM_CONTROLLER_H

#include <Arduino.h>
#include <freertos/FreeRTOS.h>
#include <freertos/portmacro.h>
#include "pca9685.h"

struct ArmStatus {
  bool ready;
  bool busy;
  bool relaxed;
  uint8_t angles[6];  // j1..j5 + gripper（舵机度）
  uint32_t rejected;
};

class ArmController {
 public:
  explicit ArmController(Pca9685 &pca);

  /* 上电初始化目标角，并尝试探测/配置 PCA9685。 */
  void begin();
  /* 命令任务周期调用：PCA9685 掉线/未接时自动重试。 */
  void poll();
  /* 执行一帧机械臂命令：Q/R/S/T/U/W<j>,<angle>；成功返回 true。 */
  bool execute(const String &command);
  /* 线程安全地读取状态快照给遥测任务。 */
  void snapshot(ArmStatus *out) const;

 private:
  bool ensureReady();
  bool writeAll();
  bool moveJoint(uint8_t index, int angleDeg);
  void markBusy(uint8_t maxDelta);
  static bool busyNow();
  static uint8_t clampAngle(uint8_t index, int angle);

  Pca9685 &pca_;
  mutable portMUX_TYPE mux_ = portMUX_INITIALIZER_UNLOCKED;
  bool ready_;
  bool relaxed_;
  uint8_t angles_[6];
  uint32_t rejected_;
  uint32_t lastProbeMs_;
};

#endif /* ARM_CONTROLLER_H */
