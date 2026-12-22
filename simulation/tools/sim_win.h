/* Windows process settings shared by the simulator binaries.
 *
 * The simulators are windowless child processes of the hub.  Windows 11
 * treats such processes as "background": it may ignore their
 * timeBeginPeriod(1) request (timers fall back to 15.6 ms) and run them with
 * EcoQoS (power-throttled execution).  Both showed up as 15-500 ms UART
 * latency spikes, so opt out explicitly and request 1 ms timers. */
#ifndef SIM_WIN_H
#define SIM_WIN_H
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <mmsystem.h>
#include <string.h>

static inline void sim_win_realtime_setup(void)
{
    PROCESS_POWER_THROTTLING_STATE s;
    memset(&s, 0, sizeof s);
    s.Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
    s.ControlMask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION;
    s.StateMask = 0; /* = never throttle, always honour the timer resolution */
    SetProcessInformation(GetCurrentProcess(), ProcessPowerThrottling, &s, sizeof s);
    timeBeginPeriod(1);
    /* interactive latency should not depend on what else the desktop is doing */
    SetPriorityClass(GetCurrentProcess(), ABOVE_NORMAL_PRIORITY_CLASS);
}
#endif
