/*
 * RUSH-MOG 独立机械臂控制器（ESP32 +  6 路 ASCII 总线舵机 + 3D 打印 6 自由度机械臂）
 *
 * 与树莓派 Edge Server 的通信（HTTP 长连接）：
 *   1) 命令流：ESP32 主动 GET /api/arm/stream
 *      服务端返回 application/x-ndjson 长连接，逐行推送：
 *        {"type":"hello",...} / {"type":"ping",...}
 *        {"type":"cmd","seq":1,"cmd":"W1,90","ts_ms":...}
 *      命令帧：Q 回零 / R 卸力 / S 保持 / T 夹爪张开 / U 夹爪闭合 / W<j>,<angle>
 *   2) 遥测：ESP32 通过 keep-alive POST /api/arm/telemetry 上报状态 JSON
 *      {"seq":...,"uptime_ms":...,"ready":true,"busy":false,"relaxed":false,
 *       "rejected":0,"angles":[90,90,90,90,90,179],"firmware":"arm_esp32-1.1.0-bus"}
 *
 * 不在 STM32 body_control 内；底盘/机械臂互锁与行驶中禁止臂控由树莓派 Edge
 * 根据 STM32 轮速遥测和本机遥测状态统一判定。
 */

#include <Arduino.h>
#include <WiFi.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <stdio.h>
#include <string.h>

#include "arm_controller.h"
#include "bus_servo.h"
#include "config.h"

namespace {

HardwareSerial gBusSerial(ARM_BUS_UART_PORT);
BusServoBus gBus(gBusSerial, ARM_BUS_UART_TX, ARM_BUS_UART_RX, ARM_BUS_BAUD);
ArmController gArm(gBus);

WiFiClient gCommandClient;
WiFiClient gTelemetryClient;

uint32_t gLastWifiAttemptMs = 0;
bool gWifiLogged = false;
uint32_t gTelemetrySeq = 0;
volatile uint32_t gCommandRxBytes = 0;

/* ----------------------------- HTTP 辅助 ----------------------------- */

struct HttpResponseHead {
  int status;
  int contentLength;
  bool connectionClose;
};

/* 读取 HTTP 响应头直到空行；超时/断开/非法返回 false。 */
bool readHttpResponseHead(WiFiClient &client, uint32_t timeoutMs, HttpResponseHead *out) {
  if (out == nullptr) return false;
  out->status = 0;
  out->contentLength = -1;
  out->connectionClose = false;

  uint32_t start = millis();
  String line;
  line.reserve(128);
  while (millis() - start < timeoutMs) {
    bool gotAny = false;
    while (client.available()) {
      gotAny = true;
      char c = static_cast<char>(client.read());
      if (c == '\n') {
        line.trim();
        if (line.length() == 0) {
          return out->status > 0;
        }
        if (out->status == 0 && line.startsWith("HTTP/")) {
          int sp = line.indexOf(' ');
          if (sp > 0) {
            out->status = line.substring(sp + 1, sp + 4).toInt();
          }
        } else {
          String lower = line;
          lower.toLowerCase();
          if (lower.startsWith("content-length:")) {
            out->contentLength = lower.substring(15).trim().toInt();
          } else if (lower.startsWith("connection:") && lower.indexOf("close") >= 0) {
            out->connectionClose = true;
          }
        }
        line = "";
      } else if (c != '\r') {
        if (line.length() < 200) line += c;
      }
    }
    if (!client.connected() && !client.available()) {
      return false;
    }
    if (!gotAny) {
      vTaskDelay(pdMS_TO_TICKS(2));
    }
  }
  return false;
}

bool readResponseBody(WiFiClient &client, uint32_t timeoutMs, int length) {
  if (length <= 0) return true;
  int remaining = length;
  uint32_t start = millis();
  while (remaining > 0 && millis() - start < timeoutMs) {
    while (client.available() && remaining > 0) {
      client.read();
      --remaining;
    }
    if (remaining > 0) {
      if (!client.connected()) return false;
      vTaskDelay(pdMS_TO_TICKS(2));
    }
  }
  return remaining == 0;
}

bool extractJsonStringField(const String &line, const char *key, String *out) {
  if (out == nullptr) return false;
  String needle = String("\"") + key + "\"";
  int idx = line.indexOf(needle);
  if (idx < 0) return false;
  int colon = line.indexOf(':', idx + needle.length());
  if (colon < 0) return false;
  int pos = colon + 1;
  while (pos < static_cast<int>(line.length()) &&
         (line[pos] == ' ' || line[pos] == '\t')) {
    ++pos;
  }
  if (pos >= static_cast<int>(line.length()) || line[pos] != '"') return false;
  int start = pos + 1;
  int end = line.indexOf('"', start);
  if (end < 0) return false;
  *out = line.substring(start, end);
  return true;
}

/* --------------------------- WiFi / 任务同步 --------------------------- */

bool wifiConnected() {
  return WiFi.status() == WL_CONNECTED;
}

void ensureWifi() {
  if (wifiConnected()) {
    if (!gWifiLogged) {
      gWifiLogged = true;
      Serial.print("WiFi connected, ESP32 IP: ");
      Serial.println(WiFi.localIP());
    }
    return;
  }
  gWifiLogged = false;
  uint32_t now = millis();
  if (now - gLastWifiAttemptMs < 5000) return;
  gLastWifiAttemptMs = now;
  Serial.print("WiFi connecting to ");
  Serial.println(ARM_WIFI_SSID);
  WiFi.disconnect();
  WiFi.begin(ARM_WIFI_SSID, ARM_WIFI_PASSWORD);
}

/* ------------------------- 命令长连接（NDJSON） ------------------------- */

bool connectCommandStream() {
  gCommandClient.stop();
  if (!gCommandClient.connect(ARM_PI_HOST, ARM_PI_PORT, ARM_HTTP_CONNECT_TIMEOUT_MS)) {
    return false;
  }
  gCommandClient.setNoDelay(true);
  String request = String("GET ") + ARM_COMMAND_STREAM_PATH + " HTTP/1.1\r\n";
  request += String("Host: ") + ARM_PI_HOST + ":" + String(ARM_PI_PORT) + "\r\n";
  request += "Accept: application/x-ndjson\r\n";
  request += "Connection: keep-alive\r\n\r\n";
  gCommandClient.print(request);

  HttpResponseHead head;
  if (!readHttpResponseHead(gCommandClient, ARM_HTTP_RESPONSE_TIMEOUT_MS, &head)) {
    Serial.println("arm stream: no HTTP response");
    gCommandClient.stop();
    return false;
  }
  if (head.status != 200) {
    Serial.printf("arm stream: HTTP %d\n", head.status);
    gCommandClient.stop();
    return false;
  }
  Serial.printf("arm stream connected: %s:%d%s\n", ARM_PI_HOST, ARM_PI_PORT,
                ARM_COMMAND_STREAM_PATH);
  return true;
}

void handleCommandLine(const String &rawLine) {
  String line = rawLine;
  line.trim();
  if (line.length() == 0) return;
  String cmd;
  if (!extractJsonStringField(line, "cmd", &cmd)) {
    /* hello / ping / 未知消息，忽略 */
    return;
  }
  bool ok = gArm.execute(cmd);
  Serial.printf("arm cmd=%s -> %s\n", cmd.c_str(), ok ? "ok" : "rejected");
}

void commandStreamTask(void *arg) {
  (void)arg;
  String rxBuffer;
  rxBuffer.reserve(256);
  uint32_t lastDataMs = 0;
  bool connected = false;

  for (;;) {
    gArm.poll();
    if (!wifiConnected()) {
      if (connected) {
        gCommandClient.stop();
        connected = false;
      }
      vTaskDelay(pdMS_TO_TICKS(200));
      continue;
    }
    if (!connected) {
      if (!connectCommandStream()) {
        vTaskDelay(pdMS_TO_TICKS(ARM_RECONNECT_DELAY_MS));
        continue;
      }
      connected = true;
      lastDataMs = millis();
      rxBuffer = "";
    }

    bool gotData = false;
    while (gCommandClient.available()) {
      int value = gCommandClient.read();
      if (value < 0) break;
      gotData = true;
      gCommandRxBytes++;
      char c = static_cast<char>(value);
      if (c == '\n') {
        handleCommandLine(rxBuffer);
        rxBuffer = "";
      } else if (c != '\r') {
        if (rxBuffer.length() < 512) {
          rxBuffer += c;
        } else {
          rxBuffer = "";  // 超长噪声行丢弃
        }
      }
    }
    if (gotData) {
      lastDataMs = millis();
    }

    if (!gCommandClient.connected() && !gCommandClient.available()) {
      Serial.println("arm stream disconnected");
      gCommandClient.stop();
      connected = false;
      rxBuffer = "";
      vTaskDelay(pdMS_TO_TICKS(ARM_RECONNECT_DELAY_MS));
      continue;
    }
    if (millis() - lastDataMs > ARM_CMD_STREAM_TIMEOUT_MS) {
      Serial.println("arm stream timeout, reconnecting");
      gCommandClient.stop();
      connected = false;
      rxBuffer = "";
      vTaskDelay(pdMS_TO_TICKS(ARM_RECONNECT_DELAY_MS));
      continue;
    }
    if (!gotData) {
      vTaskDelay(pdMS_TO_TICKS(5));
    }
  }
}

/* ---------------------- 遥测 POST（HTTP keep-alive） ---------------------- */

bool buildTelemetryJson(char *buffer, size_t size) {
  ArmStatus status;
  gArm.snapshot(&status);
  return snprintf(
             buffer, size,
             "{\"seq\":%lu,\"uptime_ms\":%lu,\"ready\":%s,\"busy\":%s,"
             "\"relaxed\":%s,\"rejected\":%lu,\"angles\":[%u,%u,%u,%u,%u,%u],"
             "\"cmd_rx\":%lu,\"firmware\":\"%s\"}",
             static_cast<unsigned long>(++gTelemetrySeq),
             static_cast<unsigned long>(millis()),
             status.ready ? "true" : "false",
             status.busy ? "true" : "false",
             status.relaxed ? "true" : "false",
             static_cast<unsigned long>(status.rejected),
             status.angles[0], status.angles[1], status.angles[2],
             status.angles[3], status.angles[4], status.angles[5],
             static_cast<unsigned long>(gCommandRxBytes),
             ARM_FIRMWARE_VERSION) > 0;
}

bool postTelemetry() {
  char body[320];
  if (!buildTelemetryJson(body, sizeof(body))) return false;
  size_t bodyLen = strlen(body);

  if (!gTelemetryClient.connected()) {
    gTelemetryClient.stop();
    if (!gTelemetryClient.connect(ARM_PI_HOST, ARM_PI_PORT, ARM_HTTP_CONNECT_TIMEOUT_MS)) {
      return false;
    }
    gTelemetryClient.setNoDelay(true);
  }

  char header[320];
  int headerLen = snprintf(
      header, sizeof(header),
      "POST %s HTTP/1.1\r\n"
      "Host: %s:%d\r\n"
      "Content-Type: application/json\r\n"
      "Content-Length: %u\r\n"
      "Connection: keep-alive\r\n\r\n",
      ARM_TELEMETRY_PATH, ARM_PI_HOST, ARM_PI_PORT,
      static_cast<unsigned int>(bodyLen));
  if (headerLen <= 0) return false;
  gTelemetryClient.print(header);
  gTelemetryClient.print(body);

  HttpResponseHead head;
  if (!readHttpResponseHead(gTelemetryClient, ARM_HTTP_RESPONSE_TIMEOUT_MS, &head)) {
    gTelemetryClient.stop();
    return false;
  }
  bool ok = head.status == 200 && head.contentLength >= 0 &&
            readResponseBody(gTelemetryClient, ARM_HTTP_RESPONSE_TIMEOUT_MS,
                             head.contentLength);
  if (!ok || head.connectionClose) {
    gTelemetryClient.stop();
  }
  return ok;
}

void telemetryTask(void *arg) {
  (void)arg;
  for (;;) {
    if (!wifiConnected()) {
      gTelemetryClient.stop();
      vTaskDelay(pdMS_TO_TICKS(300));
      continue;
    }
    bool ok = postTelemetry();
    vTaskDelay(pdMS_TO_TICKS(ok ? ARM_TELEMETRY_INTERVAL_MS : 500));
  }
}

}  // namespace

void setup() {
  Serial.begin(115200);
  delay(100);
  Serial.println();
  Serial.println("RUSH-MOG arm ESP32 controller");
  Serial.printf("firmware=%s protocol=%d\n", ARM_FIRMWARE_VERSION, ARM_PROTOCOL_VERSION);
  Serial.printf("bus servo: UART%d TX=GPIO%d RX=GPIO%d baud=%d ids=%d..%d\n",
                ARM_BUS_UART_PORT, ARM_BUS_UART_TX, ARM_BUS_UART_RX, ARM_BUS_BAUD,
                ARM_SERVO_ID_J1, ARM_SERVO_ID_GRIPPER);

  gArm.begin();

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  WiFi.begin(ARM_WIFI_SSID, ARM_WIFI_PASSWORD);
  gLastWifiAttemptMs = millis();

  BaseType_t ok = xTaskCreatePinnedToCore(
      commandStreamTask, "arm_cmd", 8192, nullptr, 4, nullptr, 0);
  if (ok != pdPASS) {
    Serial.println("arm_cmd task create failed");
  }
  ok = xTaskCreatePinnedToCore(
      telemetryTask, "arm_tlm", 8192, nullptr, 3, nullptr, 0);
  if (ok != pdPASS) {
    Serial.println("arm_tlm task create failed");
  }
}

void loop() {
  ensureWifi();
  delay(100);
}
