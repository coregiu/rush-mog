/* simclock.exe: 1 kHz wake-up source for the Node hub.
 * Node/libuv timers on Windows have ~15.6 ms resolution; a byte written to
 * this process' stdout every millisecond wakes the hub's event loop through
 * the pipe (IOCP) instead.  Exits when the hub goes away (broken pipe). */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mmsystem.h>
#include "sim_win.h"

int main(void)
{
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    sim_win_realtime_setup();
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
    HANDLE timer = CreateWaitableTimerExW(NULL, NULL, 0x00000002 /* CREATE_WAITABLE_TIMER_HIGH_RESOLUTION */,
                                          TIMER_ALL_ACCESS);
    for (;;) {
        if (timer) {
            LARGE_INTEGER due;
            due.QuadPart = -10000; /* 1 ms */
            SetWaitableTimer(timer, &due, 0, NULL, NULL, FALSE);
            WaitForSingleObject(timer, INFINITE);
        } else {
            Sleep(1);
        }
        DWORD n;
        if (!WriteFile(out, "t", 1, &n, NULL)) return 0;
    }
}
