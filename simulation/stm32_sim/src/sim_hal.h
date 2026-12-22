/* Interface between the virtual peripherals (hal_periph.c / fw_trace.c, which
 * include the STM32 headers) and the Win32 host side (sim_main.c, which
 * includes <windows.h>).  Only plain C types cross this boundary. */
#ifndef SIM_HAL_H
#define SIM_HAL_H
#include <stdint.h>

enum sim_event_type {
    SIM_EV_UART_TX = 1,  /* a=usart, b=byte */
    SIM_EV_UART_RX,      /* a=usart, b=byte, c=overrun */
    SIM_EV_EXEC,         /* firmware executed a command: a=cmd, b=arg, c=len | module<<8 | pwm<<16 */
    SIM_EV_ENQUEUE,      /* ISR queued a command: a=cmd, b=arg, c=len | front<<8 */
    SIM_EV_NOTE,         /* a=code, b, c */
    SIM_EV_ASSERT,       /* c=line */
    SIM_EV_MALLOC_FAIL,
};

struct sim_io {
    uint32_t in_bits;      /* bit0..7 = L298N IN1..IN8 */
    int led;               /* PC13 level (0 = LED on) */
    double duty_left;      /* PB0 / TIM3_CH3 effective duty 0..1 */
    double duty_right;     /* PB1 / TIM3_CH4 */
    uint32_t pwm_ccr_left, pwm_ccr_right, pwm_arr;
    double pwm_hz;
    uint32_t usart_overruns;
};

uint64_t sim_now_us(void);
void sim_event_push(int type, int a, int b, uint32_t c);

void sim_snapshot(struct sim_io *io);
void sim_rcc_model_step(void);
void sim_regs_reset_state(void);
int sim_usart_deliver(int index, uint8_t byte, int *overrun);
int sim_usart_rx_busy(int index);
int sim_nvic_enabled(int irqn);

#endif
