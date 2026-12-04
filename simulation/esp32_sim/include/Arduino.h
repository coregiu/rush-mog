// Arduino core subset for the PC build of edge_server.
#pragma once
#include <cstdint>
#include <cstddef>
#include <cstdio>
#include <cstring>
#include <cstdarg>
#include <cmath>
#include "WString.h"
#include "IPAddress.h"
#include "HardwareSerial.h"

typedef uint8_t byte;

unsigned long millis();
unsigned long micros();
void delay(uint32_t ms);
void yield();

void setup();
void loop();
