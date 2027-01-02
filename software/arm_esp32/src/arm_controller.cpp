#include "arm_controller.h"
#include "config.h"

namespace {
const uint8_t kChannels[ARM_SERVO_COUNT] = {
    ARM_CHANNEL_J1, ARM_CHANNEL_J2, ARM_CHANNEL_J3,
    ARM_CHANNEL_J4, ARM_CHANNEL_J5, ARM_CHANNEL_GRIPPER};
const uint8_t kMinAngle[ARM_SERVO_COUNT] = {
    ARM_J1_MIN, ARM_J2_MIN, ARM_J3_MIN,
    ARM_J4_MIN, ARM_J5_MIN, ARM_GRIPPER_MIN};
const uint8_t kMaxAngle[ARM_SERVO_COUNT] = {
    ARM_J1_MAX, ARM_J2_MAX, ARM_J3_MAX,
    ARM_J4_MAX, ARM_J5_MAX, ARM_GRIPPER_MAX};
const uint8_t kInitAngle[ARM_SERVO_COUNT] = {
    ARM_J1_INIT, ARM_J2_INIT, ARM_J3_INIT,
    ARM_J4_INIT, ARM_J5_INIT, ARM_GRIPPER_INIT};

/* 需要跨任务共享的忙状态时间戳（仅由命令任务写、遥测任务读）。 */
volatile uint32_t gBusyUntilMs = 0;
}  // namespace

ArmController::ArmController(Pca9685 &pca)
    : pca_(pca),
      ready_(false),
      relaxed_(false),
      rejected_(0),
      lastProbeMs_(0) {
  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
    angles_[i] = kInitAngle[i];
  }
}

uint8_t ArmController::clampAngle(uint8_t index, int angle) {
  if (index >= ARM_SERVO_COUNT) return 0;
  if (angle < kMinAngle[index]) angle = kMinAngle[index];
  if (angle > kMaxAngle[index]) angle = kMaxAngle[index];
  return static_cast<uint8_t>(angle);
}

bool ArmController::ensureReady() {
  bool isReady;
  portENTER_CRITICAL(&mux_);
  isReady = ready_;
  portEXIT_CRITICAL(&mux_);
  if (isReady) return true;

  lastProbeMs_ = millis();
  if (!pca_.probe()) return false;
  if (!pca_.configure(ARM_SERVO_PWM_HZ)) return false;

  portENTER_CRITICAL(&mux_);
  ready_ = true;
  relaxed_ = false;
  portEXIT_CRITICAL(&mux_);
  return writeAll();
}

bool ArmController::writeAll() {
  bool allOk = true;
  uint8_t targets[ARM_SERVO_COUNT];
  portENTER_CRITICAL(&mux_);
  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) targets[i] = angles_[i];
  portEXIT_CRITICAL(&mux_);

  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
    if (!pca_.setServoAngle(kChannels[i], targets[i])) {
      allOk = false;
      break;
    }
  }
  if (!allOk) {
    portENTER_CRITICAL(&mux_);
    ready_ = false;
    portEXIT_CRITICAL(&mux_);
  }
  return allOk;
}

void ArmController::begin() {
  lastProbeMs_ = millis();
  ensureReady();
}

void ArmController::poll() {
  bool isReady;
  portENTER_CRITICAL(&mux_);
  isReady = ready_;
  portEXIT_CRITICAL(&mux_);
  if (isReady) return;
  if (millis() - lastProbeMs_ < ARM_PCA_RETRY_INTERVAL_MS) return;
  ensureReady();
}

bool ArmController::busyNow() {
  return static_cast<int32_t>(millis() - gBusyUntilMs) < 0;
}

void ArmController::markBusy(uint8_t maxDelta) {
  if (maxDelta == 0) return;
  uint32_t ms = static_cast<uint32_t>(maxDelta) * ARM_SETTLE_MS_PER_DEG;
  if (ms < ARM_SETTLE_MIN_MS) ms = ARM_SETTLE_MIN_MS;
  if (ms > ARM_SETTLE_MAX_MS) ms = ARM_SETTLE_MAX_MS;
  uint32_t until = millis() + ms;
  portENTER_CRITICAL(&mux_);
  if (static_cast<int32_t>(until - gBusyUntilMs) > 0) {
    gBusyUntilMs = until;
  }
  portEXIT_CRITICAL(&mux_);
}

bool ArmController::moveJoint(uint8_t index, int angleDeg) {
  if (index >= ARM_SERVO_COUNT) return false;
  if (!ensureReady()) {
    portENTER_CRITICAL(&mux_);
    rejected_++;
    portEXIT_CRITICAL(&mux_);
    return false;
  }

  bool wasRelaxed;
  portENTER_CRITICAL(&mux_);
  wasRelaxed = relaxed_;
  portEXIT_CRITICAL(&mux_);
  if (wasRelaxed) {
    portENTER_CRITICAL(&mux_);
    relaxed_ = false;
    portEXIT_CRITICAL(&mux_);
    if (!writeAll()) return false;
  }

  uint8_t target = clampAngle(index, angleDeg);
  uint8_t previous;
  portENTER_CRITICAL(&mux_);
  previous = angles_[index];
  portEXIT_CRITICAL(&mux_);
  if (target == previous) return true;

  if (!pca_.setServoAngle(kChannels[index], target)) {
    portENTER_CRITICAL(&mux_);
    ready_ = false;
    portEXIT_CRITICAL(&mux_);
    return false;
  }
  portENTER_CRITICAL(&mux_);
  angles_[index] = target;
  portEXIT_CRITICAL(&mux_);
  uint8_t delta = (target > previous) ? (target - previous) : (previous - target);
  markBusy(delta);
  return true;
}

bool ArmController::execute(const String &command) {
  if (command.length() == 0) return false;
  char op = command[0];
  if (op == 'Q') {
    if (!ensureReady()) return false;
    uint8_t maxDelta = 0;
    portENTER_CRITICAL(&mux_);
    for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
      uint8_t current = angles_[i];
      uint8_t target = kInitAngle[i];
      uint8_t delta = (target > current) ? (target - current) : (current - target);
      if (delta > maxDelta) maxDelta = delta;
      angles_[i] = target;
    }
    relaxed_ = false;
    portEXIT_CRITICAL(&mux_);
    if (!writeAll()) return false;
    markBusy(maxDelta);
    return true;
  }
  if (op == 'R') {
    if (!ensureReady()) return false;
    for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
      if (!pca_.servoOff(kChannels[i])) {
        portENTER_CRITICAL(&mux_);
        ready_ = false;
        portEXIT_CRITICAL(&mux_);
        return false;
      }
    }
    portENTER_CRITICAL(&mux_);
    relaxed_ = true;
    gBusyUntilMs = millis();
    portEXIT_CRITICAL(&mux_);
    return true;
  }
  if (op == 'S') {
    if (!ensureReady()) return false;
    portENTER_CRITICAL(&mux_);
    relaxed_ = false;
    portEXIT_CRITICAL(&mux_);
    return writeAll();
  }
  if (op == 'T') {
    return moveJoint(ARM_SERVO_COUNT - 1, ARM_GRIPPER_OPEN);
  }
  if (op == 'U') {
    return moveJoint(ARM_SERVO_COUNT - 1, ARM_GRIPPER_CLOSE);
  }
  if (op == 'W') {
    /* W<j>,<angle>：j=1..6，angle=0..180 */
    if (command.length() < 4 || command[2] != ',' || command[1] < '1' || command[1] > '6') {
      portENTER_CRITICAL(&mux_);
      rejected_++;
      portEXIT_CRITICAL(&mux_);
      return false;
    }
    String angleText = command.substring(3);
    if (angleText.length() == 0 || angleText.length() > 3) {
      portENTER_CRITICAL(&mux_);
      rejected_++;
      portEXIT_CRITICAL(&mux_);
      return false;
    }
    int angleLength = static_cast<int>(angleText.length());
    for (int i = 0; i < angleLength; ++i) {
      if (angleText[i] < '0' || angleText[i] > '9') {
        portENTER_CRITICAL(&mux_);
        rejected_++;
        portEXIT_CRITICAL(&mux_);
        return false;
      }
    }
    int angle = angleText.toInt();
    if (angle < 0 || angle > 180) {
      portENTER_CRITICAL(&mux_);
      rejected_++;
      portEXIT_CRITICAL(&mux_);
      return false;
    }
    return moveJoint(static_cast<uint8_t>(command[1] - '1'), angle);
  }
  portENTER_CRITICAL(&mux_);
  rejected_++;
  portEXIT_CRITICAL(&mux_);
  return false;
}

void ArmController::snapshot(ArmStatus *out) const {
  if (out == nullptr) return;
  portENTER_CRITICAL(&mux_);
  out->ready = ready_;
  out->relaxed = relaxed_;
  out->busy = busyNow();
  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
    out->angles[i] = angles_[i];
  }
  out->rejected = rejected_;
  portEXIT_CRITICAL(&mux_);
}
