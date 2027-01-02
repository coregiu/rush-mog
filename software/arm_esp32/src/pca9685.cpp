#include "pca9685.h"
#include "config.h"

namespace {
constexpr uint8_t REG_MODE1 = 0x00;
constexpr uint8_t REG_PRESCALE = 0xFE;
constexpr uint8_t REG_LED0_ON_L = 0x06;
constexpr uint8_t MODE1_SLEEP = 0x10;
constexpr uint8_t MODE1_AI = 0x20;
constexpr uint8_t MODE1_RESTART = 0x80;
constexpr uint8_t MODE1_ALLCALL = 0x01;
constexpr uint8_t OFF_FULL = 0x10;
}  // namespace

Pca9685::Pca9685(uint8_t address, uint8_t sdaPin, uint8_t sclPin)
    : address_(address),
      sdaPin_(sdaPin),
      sclPin_(sclPin),
      wireStarted_(false) {}

void Pca9685::ensureWire() {
  if (!wireStarted_) {
    Wire.begin(sdaPin_, sclPin_);
    Wire.setClock(ARM_I2C_FREQ);
    wireStarted_ = true;
    delay(5);
  }
}

bool Pca9685::begin() {
  ensureWire();
  return configure(ARM_SERVO_PWM_HZ);
}

bool Pca9685::probe() {
  ensureWire();
  Wire.beginTransmission(address_);
  return Wire.endTransmission() == 0;
}

bool Pca9685::writeReg(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(address_);
  Wire.write(reg);
  Wire.write(value);
  return Wire.endTransmission() == 0;
}

bool Pca9685::writeRegs(uint8_t reg, const uint8_t *data, size_t length) {
  Wire.beginTransmission(address_);
  Wire.write(reg);
  for (size_t i = 0; i < length; ++i) {
    Wire.write(data[i]);
  }
  return Wire.endTransmission() == 0;
}

bool Pca9685::configure(float freqHz) {
  ensureWire();
  if (freqHz <= 1.0f) {
    freqHz = ARM_SERVO_PWM_HZ;
  }
  float prescaleValue = 25000000.0f / (4096.0f * freqHz) - 1.0f;
  if (prescaleValue < 3.0f) prescaleValue = 3.0f;
  if (prescaleValue > 255.0f) prescaleValue = 255.0f;
  uint8_t prescale = static_cast<uint8_t>(prescaleValue + 0.5f);

  /* 数据手册流程：sleep -> 写 prescale -> 唤醒 + RESTART + AI。 */
  if (!writeReg(REG_MODE1, MODE1_SLEEP)) return false;
  if (!writeReg(REG_PRESCALE, prescale)) return false;
  if (!writeReg(REG_MODE1, MODE1_RESTART | MODE1_AI | MODE1_ALLCALL)) return false;
  delay(2);

  /* 上电先把 16 路输出全部关闭，避免乱抖。 */
  for (uint8_t channel = 0; channel < 16; ++channel) {
    if (!servoOff(channel)) return false;
  }
  return true;
}

bool Pca9685::setPwm(uint8_t channel, uint8_t onL, uint8_t onH, uint8_t offL, uint8_t offH) {
  const uint8_t payload[4] = {onL, onH, offL, offH};
  return writeRegs(static_cast<uint8_t>(REG_LED0_ON_L + 4 * channel), payload, 4);
}

bool Pca9685::setServoAngle(uint8_t channel, uint8_t angleDeg) {
  if (channel > 15) return false;
  if (angleDeg > 180) angleDeg = 180;
  uint32_t pulseUs = ARM_SERVO_MIN_US +
                     ((ARM_SERVO_MAX_US - ARM_SERVO_MIN_US) * static_cast<uint32_t>(angleDeg)) / 180UL;
  uint32_t off = (pulseUs * 4096UL + (ARM_SERVO_PERIOD_US / 2UL)) / ARM_SERVO_PERIOD_US;
  if (off > 4095UL) off = 4095UL;
  return setPwm(channel, 0, 0, static_cast<uint8_t>(off & 0xFF),
                static_cast<uint8_t>((off >> 8) & 0x0F));
}

bool Pca9685::servoOff(uint8_t channel) {
  if (channel > 15) return false;
  return setPwm(channel, 0, 0, 0, OFF_FULL);
}
