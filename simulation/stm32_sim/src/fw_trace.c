/* Link-time tracing of the unchanged firmware (ld --wrap).  Each wrapper
 * records an event and then calls the original function, so behaviour and
 * timing of the firmware stay the same. */
#include "controller.h"
#include "sim_hal.h"

void __real_execute_command(struct command_context *command_context);
void __real_send_to_queue_isr(struct command_context *command);
void __real_send_to_queue_front_isr(struct command_context *command);

void __wrap_execute_command(struct command_context *c)
{
    uchar arg = c->cmd_length >= 2 ? c->commands[1] : 0;
    __real_execute_command(c);
    /* module / pwm_rate are filled in by execute_command itself */
    sim_event_push(SIM_EV_EXEC, c->commands[0], arg,
                   (uint32_t)c->cmd_length | ((uint32_t)(uint8_t)c->module << 8) |
                   ((uint32_t)c->pwm_rate << 16));
}

void __wrap_send_to_queue_isr(struct command_context *c)
{
    sim_event_push(SIM_EV_ENQUEUE, c->commands[0], c->cmd_length >= 2 ? c->commands[1] : 0,
                   (uint32_t)c->cmd_length);
    __real_send_to_queue_isr(c);
}

void __wrap_send_to_queue_front_isr(struct command_context *c)
{
    sim_event_push(SIM_EV_ENQUEUE, c->commands[0], c->cmd_length >= 2 ? c->commands[1] : 0,
                   (uint32_t)c->cmd_length | (1u << 8));
    __real_send_to_queue_front_isr(c);
}

/* Interrupt entry points of the firmware (normally in the vector table) */
void USART2_IRQHandler(void);
void USART3_IRQHandler(void);
void sim_isr_usart2(void) { USART2_IRQHandler(); }
void sim_isr_usart3(void) { USART3_IRQHandler(); }

/* The firmware (clock_init) rewrites the PLL fields while the PLL is running
 * - ignored by silicon - and reads the configuration back via
 * SystemCoreClockUpdate() microseconds later.  Let the RCC model catch up
 * synchronously first so the readback sees what the hardware would hold. */
void __real_SystemCoreClockUpdate(void);
void __wrap_SystemCoreClockUpdate(void)
{
    sim_rcc_model_step();
    __real_SystemCoreClockUpdate();
}
