#ifndef ARM_PCA9685_H
#define ARM_PCA9685_H

#include <Arduino.h>
#include <Wire.h>

class Pca9685 {
 public:
  Pca9685(uint8_t address, uint8_t sdaPin, uint8_t sclPin);

  bool begin();
  bool probe();
  bool configure(float freqHz);

  /* angle: 0~180 度 -> 500~2500us（50Hz）。返回 false 表示 I2C 无应答。 */
  bool setServoAngle(uint8_t channel, uint8_t angleDeg);
  bool servoOff(uint8_t channel);

 private:
  void ensureWire();
  bool writeReg(uint8_t reg, uint8_t value);
  bool writeRegs(uint8_t reg, const uint8_t *data, size_t length);
  bool setPwm(uint8_t channel, uint8_t onL, uint8_t onH, uint8_t offL, uint8_t offH);

  uint8_t address_;
  uint8_t sdaPin_;
  uint8_t sclPin_;
  bool wireStarted_;
};

#endif /* ARM_PCA9685_H */
