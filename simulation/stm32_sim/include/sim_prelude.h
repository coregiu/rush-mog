/* Force-included in every firmware translation unit of the PC build.
 * newlib (arm-none-eabi) exposes the BSD types `uint`/`ushort` through
 * <sys/types.h>; MinGW does not, so provide them here. */
#ifndef SIM_PRELUDE_H
#define SIM_PRELUDE_H
#include <sys/types.h>
typedef unsigned int uint;
typedef unsigned short ushort;
int ioctl(int fd, unsigned long request, ...); /* tof.c is written for Linux i2c-dev */
#endif
