#pragma once
#include "FS.h"
class SDMMCFS : public fs::FS {
public:
    SDMMCFS() : FS("sdmmc") {}
    bool setPins(int clk, int cmd, int d0, int d1 = -1, int d2 = -1, int d3 = -1);
    bool begin(const char *mountpoint = "/sdcard", bool mode1bit = false, bool format_if_mount_failed = false,
               int sdmmc_frequency = 20000, uint8_t maxOpenFiles = 5);
};
extern SDMMCFS SD_MMC;
