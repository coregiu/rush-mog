#include "arm_controller.h"
#include "config.h"

namespace {
const uint8_t kServoIds[ARM_SERVO_COUNT] = {
    ARM_SERVO_ID_J1, ARM_SERVO_ID_J2, ARM_SERVO_ID_J3,
    ARM_SERVO_ID_J4, ARM_SERVO_ID_J5, ARM_SERVO_ID_GRIPPER};
const uint8_t kMinAngle[ARM_SERVO_COUNT] = {
    ARM_J1_MIN, ARM_J2_MIN, ARM_J3_MIN,
    ARM_J4_MIN, ARM_J5_MIN, ARM_GRIPPER_MIN};
const uint8_t kMaxAngle[ARM_SERVO_COUNT] = {
    ARM_J1_MAX, ARM_J2_MAX, ARM_J3_MAX,
    ARM_J4_MAX, ARM_J5_MAX, ARM_GRIPPER_MAX};
const uint8_t kInitAngle[ARM_SERVO_COUNT] = {
    ARM_J1_INIT, ARM_J2_INIT, ARM_J3_INIT,
    ARM_J4_INIT, ARM_J5_INIT, ARM_GRIPPER_INIT};
const bool kInvert[ARM_SERVO_COUNT] = {
    ARM_BUS_INVERT_J1 != 0, ARM_BUS_INVERT_J2 != 0, ARM_BUS_INVERT_J3 != 0,
    ARM_BUS_INVERT_J4 != 0, ARM_BUS_INVERT_J5 != 0, ARM_BUS_INVERT_GRIPPER != 0};

/* 需要跨任务共享的忙状态时间戳（仅由命令任务写、遥测任务读）。 */
volatile uint32_t gBusyUntilMs = 0;
}  // namespace

ArmController::ArmController(BusServoBus &bus)
    : bus_(bus),
      ready_(false),
      relaxed_(false),
      rejected_(0),
      lastProbeMs_(0),
      lastHealthMs_(0),
      healthIndex_(0) {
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

uint16_t ArmController::angleToPulse(uint8_t index, uint8_t angle) {
  if (index >= ARM_SERVO_COUNT) return ARM_BUS_PULSE_MIN;
  uint32_t span = ARM_BUS_PULSE_MAX - ARM_BUS_PULSE_MIN;
  uint32_t offset = (static_cast<uint32_t>(angle) * span + 90U) / 180U;
  uint16_t pulse = static_cast<uint16_t>(ARM_BUS_PULSE_MIN + offset);
  if (kInvert[index]) {
    pulse = static_cast<uint16_t>(ARM_BUS_PULSE_MIN + ARM_BUS_PULSE_MAX - pulse);
  }
  return pulse;
}

uint8_t ArmController::pulseToAngle(uint8_t index, uint16_t pulse) {
  if (index >= ARM_SERVO_COUNT) return 0;
  uint16_t mapped = pulse;
  if (kInvert[index]) {
    mapped = static_cast<uint16_t>(ARM_BUS_PULSE_MIN + ARM_BUS_PULSE_MAX - mapped);
  }
  if (mapped < ARM_BUS_PULSE_MIN) mapped = ARM_BUS_PULSE_MIN;
  if (mapped > ARM_BUS_PULSE_MAX) mapped = ARM_BUS_PULSE_MAX;
  uint32_t span = ARM_BUS_PULSE_MAX - ARM_BUS_PULSE_MIN;
  uint32_t angle = (static_cast<uint32_t>(mapped - ARM_BUS_PULSE_MIN) * 180U + span / 2U) / span;
  return clampAngle(index, static_cast<int>(angle));
}

uint16_t ArmController::moveTimeForDelta(uint8_t delta) {
  uint32_t ms = static_cast<uint32_t>(delta) * ARM_SETTLE_MS_PER_DEG;
  if (ms < ARM_SETTLE_MIN_MS) ms = ARM_SETTLE_MIN_MS;
  if (ms > ARM_SETTLE_MAX_MS) ms = ARM_SETTLE_MAX_MS;
  return static_cast<uint16_t>(ms);
}

bool ArmController::ensureReady() {
  bool isReady;
  portENTER_CRITICAL(&mux_);
  isReady = ready_;
  portEXIT_CRITICAL(&mux_);
  if (isReady) return true;

  lastProbeMs_ = millis();
  if (!bus_.begin()) return false;

  /* 逐台读取位置确认在线；任一台无回包都不进入 ready，避免盲目输出指令。 */
  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
    if (!bus_.probe(kServoIds[i], ARM_BUS_PROBE_TIMEOUT_MS)) return false;
  }
  bus_.flushInput();

  /* 统一到 180° 定位模式（M3 顺时针，可通过 invert 宏纠正安装方向）。 */
  if (ARM_BUS_INIT_MODE >= 1 && ARM_BUS_INIT_MODE <= 8) {
    for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
      if (!bus_.setMode(kServoIds[i], ARM_BUS_INIT_MODE)) return false;
    }
  }
  bus_.flushInput();

  portENTER_CRITICAL(&mux_);
  ready_ = true;
  relaxed_ = false;
  portEXIT_CRITICAL(&mux_);
  lastHealthMs_ = millis();
  healthIndex_ = 0;

  if (!writeAll(ARM_BUS_INIT_TIME_MS)) {
    portENTER_CRITICAL(&mux_);
    ready_ = false;
    portEXIT_CRITICAL(&mux_);
    return false;
  }
  /* 上电回零缓动期间保持 busy，避免刚连上就被允许行驶。 */
  markBusyMs(ARM_BUS_INIT_TIME_MS + ARM_BUS_MOVE_MARGIN_MS);
  return true;
}

bool ArmController::writeTargets(const uint8_t *targets, uint16_t timeMs) {
  if (targets == nullptr) return false;
  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
    if (!bus_.setPosition(kServoIds[i], angleToPulse(i, targets[i]), timeMs)) {
      return false;
    }
  }
  return true;
}

bool ArmController::writeAll(uint16_t timeMs) {
  uint8_t targets[ARM_SERVO_COUNT];
  portENTER_CRITICAL(&mux_);
  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) targets[i] = angles_[i];
  portEXIT_CRITICAL(&mux_);
  return writeTargets(targets, timeMs);
}

bool ArmController::stopAll() {
  bool allOk = true;
  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
    if (!bus_.stop(kServoIds[i])) allOk = false;
  }
  return allOk;
}

bool ArmController::relaxAll() {
  bool allOk = true;
  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
    if (!bus_.relax(kServoIds[i])) allOk = false;
  }
  return allOk;
}

bool ArmController::torqueOnAll() {
  bool allOk = true;
  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
    if (!bus_.torqueOn(kServoIds[i])) allOk = false;
  }
  return allOk;
}

void ArmController::refreshPositions() {
  uint8_t processed[ARM_SERVO_COUNT];
  bool valid[ARM_SERVO_COUNT];
  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
    uint16_t pulse = 0;
    if (bus_.readPosition(kServoIds[i], ARM_BUS_PROBE_TIMEOUT_MS, &pulse)) {
      processed[i] = pulseToAngle(i, pulse);
      valid[i] = true;
    } else {
      processed[i] = 0;
      valid[i] = false;
    }
  }
  portENTER_CRITICAL(&mux_);
  for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
    if (valid[i]) angles_[i] = processed[i];
  }
  portEXIT_CRITICAL(&mux_);
}

void ArmController::begin() {
  bus_.begin();
  lastProbeMs_ = millis();
  ensureReady();
}

void ArmController::poll() {
  bool isReady;
  portENTER_CRITICAL(&mux_);
  isReady = ready_;
  portEXIT_CRITICAL(&mux_);

  if (!isReady) {
    if (millis() - lastProbeMs_ < ARM_BUS_PROBE_RETRY_MS) return;
    ensureReady();
    return;
  }

  /* 空闲时每 5s 轮流探测一台舵机，掉线后重新进入未就绪状态。 */
  if (busyNow()) return;
  if (millis() - lastHealthMs_ < ARM_BUS_HEALTH_INTERVAL_MS) return;
  lastHealthMs_ = millis();
  if (!bus_.probe(kServoIds[healthIndex_], ARM_BUS_PROBE_TIMEOUT_MS)) {
    portENTER_CRITICAL(&mux_);
    ready_ = false;
    portEXIT_CRITICAL(&mux_);
    lastProbeMs_ = millis();
    return;
  }
  healthIndex_ = static_cast<uint8_t>((healthIndex_ + 1) % ARM_SERVO_COUNT);
}

bool ArmController::busyNow() {
  return static_cast<int32_t>(millis() - gBusyUntilMs) < 0;
}

void ArmController::markBusyMs(uint32_t ms) {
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

  uint8_t target = clampAngle(index, angleDeg);
  bool wasRelaxed;
  uint8_t previous;
  portENTER_CRITICAL(&mux_);
  wasRelaxed = relaxed_;
  previous = angles_[index];
  portEXIT_CRITICAL(&mux_);

  if (target == previous && !wasRelaxed) return true;

  uint8_t delta = (target > previous) ? (target - previous) : (previous - target);
  uint16_t timeMs = moveTimeForDelta(delta);

  if (wasRelaxed) {
    /* 卸力后先恢复全部舵机扭力，并让其余关节回到各自目标位置。 */
    uint8_t targets[ARM_SERVO_COUNT];
    portENTER_CRITICAL(&mux_);
    for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) targets[i] = angles_[i];
    portEXIT_CRITICAL(&mux_);
    targets[index] = target;
    if (!torqueOnAll()) {
      portENTER_CRITICAL(&mux_);
      ready_ = false;
      portEXIT_CRITICAL(&mux_);
      return false;
    }
    if (!writeTargets(targets, timeMs)) {
      portENTER_CRITICAL(&mux_);
      ready_ = false;
      portEXIT_CRITICAL(&mux_);
      return false;
    }
    portENTER_CRITICAL(&mux_);
    for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) angles_[i] = targets[i];
    relaxed_ = false;
    portEXIT_CRITICAL(&mux_);
    markBusyMs(timeMs + ARM_BUS_MOVE_MARGIN_MS);
    return true;
  }

  if (!bus_.setPosition(kServoIds[index], angleToPulse(index, target), timeMs)) {
    portENTER_CRITICAL(&mux_);
    ready_ = false;
    portEXIT_CRITICAL(&mux_);
    return false;
  }
  portENTER_CRITICAL(&mux_);
  angles_[index] = target;
  portEXIT_CRITICAL(&mux_);
  markBusyMs(timeMs + ARM_BUS_MOVE_MARGIN_MS);
  return true;
}

bool ArmController::execute(const String &command) {
  if (command.length() == 0) return false;
  char op = command[0];
  if (op == 'Q') {
    if (!ensureReady()) return false;
    uint8_t targets[ARM_SERVO_COUNT];
    uint8_t maxDelta = 0;
    portENTER_CRITICAL(&mux_);
    for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) {
      uint8_t current = angles_[i];
      uint8_t target = kInitAngle[i];
      uint8_t delta = (target > current) ? (target - current) : (current - target);
      if (delta > maxDelta) maxDelta = delta;
      targets[i] = target;
    }
    portEXIT_CRITICAL(&mux_);
    if (!torqueOnAll()) {
      portENTER_CRITICAL(&mux_);
      ready_ = false;
      portEXIT_CRITICAL(&mux_);
      return false;
    }
    uint16_t timeMs = moveTimeForDelta(maxDelta);
    if (!writeTargets(targets, timeMs)) {
      portENTER_CRITICAL(&mux_);
      ready_ = false;
      portEXIT_CRITICAL(&mux_);
      return false;
    }
    portENTER_CRITICAL(&mux_);
    for (uint8_t i = 0; i < ARM_SERVO_COUNT; ++i) angles_[i] = targets[i];
    relaxed_ = false;
    portEXIT_CRITICAL(&mux_);
    markBusyMs(timeMs + ARM_BUS_MOVE_MARGIN_MS);
    return true;
  }
  if (op == 'R') {
    if (!ensureReady()) return false;
    if (!stopAll() || !relaxAll()) {
      portENTER_CRITICAL(&mux_);
      ready_ = false;
      portEXIT_CRITICAL(&mux_);
      return false;
    }
    portENTER_CRITICAL(&mux_);
    relaxed_ = true;
    gBusyUntilMs = millis();
    portEXIT_CRITICAL(&mux_);
    return true;
  }
  if (op == 'S') {
    if (!ensureReady()) return false;
    if (!stopAll() || !torqueOnAll()) {
      portENTER_CRITICAL(&mux_);
      ready_ = false;
      portEXIT_CRITICAL(&mux_);
      return false;
    }
    /* 仅保持当前实际位置，不重新写目标角，避免卸力后回弹跳变。 */
    refreshPositions();
    portENTER_CRITICAL(&mux_);
    relaxed_ = false;
    gBusyUntilMs = millis();
    portEXIT_CRITICAL(&mux_);
    return true;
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
