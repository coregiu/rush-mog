#pragma once
#include "FS.h"
class LittleFSFS : public fs::FS {
public:
    LittleFSFS() : FS("littlefs") {}
    bool begin(bool formatOnFail = false, const char *basePath = "/littlefs", uint8_t maxOpenFiles = 10,
               const char *partitionLabel = "spiffs");
};
extern LittleFSFS LittleFS;
