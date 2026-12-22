/*
 * Virtual STM32F103 peripherals for the PC build of body_control.
 *
 * The firmware is compiled unchanged against the original CMSIS / StdPeriph
 * headers.  Peripheral registers live in RAM that sim_main.c maps at the real
 * MCU addresses (0x40000000 APB/AHB, 0x42000000 bit-band alias, 0xE0000000
 * core), so direct register code (clock_init, PAout()/PBout() bit-band macros,
 * SysTick_Config) works as written.
 *
 * The StdPeriph *functions* used by the firmware are re-implemented here with
 * the same register side effects as the ST library plus the hardware
 * behaviour that plain RAM cannot provide (BSRR/BRR set/reset, USART RXNE/TC
 * flags, overrun).  Nothing in this file may call Win32 or CRT functions that
 * take locks: it runs inside FreeRTOS task threads and the simulated ISR
 * thread of the Win32 port.
 */
#include <stdint.h>
#include <string.h>
#include "stm32f10x.h"
#include "stm32f10x_conf.h"
#include "sim_hal.h"


/* ------------------------------------------------------------------ RCC */

void RCC_APB1PeriphClockCmd(uint32_t RCC_APB1Periph, FunctionalState NewState)
{
    if (NewState != DISABLE) RCC->APB1ENR |= RCC_APB1Periph;
    else RCC->APB1ENR &= ~RCC_APB1Periph;
}

void RCC_APB2PeriphClockCmd(uint32_t RCC_APB2Periph, FunctionalState NewState)
{
    if (NewState != DISABLE) RCC->APB2ENR |= RCC_APB2Periph;
    else RCC->APB2ENR &= ~RCC_APB2Periph;
}

/* SystemInit / SystemCoreClockUpdate come from the original
 * STM32F1/core/src/system_stm32f10x.c, running against the RCC model. */

/* ----------------------------------------------------------------- GPIO */

static volatile uint32_t *bitband_word(volatile uint32_t *reg, int bit)
{
    uintptr_t addr = (uintptr_t)reg;
    uintptr_t alias = (addr & 0xF0000000u) + 0x2000000u + ((addr & 0xFFFFFu) << 5) + ((uintptr_t)bit << 2);
    return (volatile uint32_t *)alias;
}

/* Keep ODR and the bit-band alias words coherent (on silicon they are the
 * same bits; in RAM they are separate words). */
static void gpio_write_pins(GPIO_TypeDef *GPIOx, uint16_t pins, int value)
{
    for (int i = 0; i < 16; i++) {
        if (pins & (1u << i)) {
            if (value) GPIOx->ODR |= (1u << i);
            else GPIOx->ODR &= ~(1u << i);
            *bitband_word(&GPIOx->ODR, i) = value ? 1u : 0u;
        }
    }
}

void GPIO_Init(GPIO_TypeDef *GPIOx, GPIO_InitTypeDef *GPIO_InitStruct)
{
    /* Same CRL/CRH encoding as stm32f10x_gpio.c */
    uint32_t currentmode = ((uint32_t)GPIO_InitStruct->GPIO_Mode) & 0x0F;
    if ((((uint32_t)GPIO_InitStruct->GPIO_Mode) & 0x10) != 0x00) {
        currentmode |= (uint32_t)GPIO_InitStruct->GPIO_Speed;
    }
    for (int pinpos = 0; pinpos < 16; pinpos++) {
        if (!(GPIO_InitStruct->GPIO_Pin & (1u << pinpos))) continue;
        volatile uint32_t *cr = pinpos < 8 ? &GPIOx->CRL : &GPIOx->CRH;
        int shift = (pinpos & 7) * 4;
        uint32_t v = *cr;
        v &= ~(0x0Fu << shift);
        v |= (currentmode << shift);
        *cr = v;
        if (GPIO_InitStruct->GPIO_Mode == GPIO_Mode_IPD) gpio_write_pins(GPIOx, (uint16_t)(1u << pinpos), 0);
        if (GPIO_InitStruct->GPIO_Mode == GPIO_Mode_IPU) gpio_write_pins(GPIOx, (uint16_t)(1u << pinpos), 1);
    }
}

void GPIO_SetBits(GPIO_TypeDef *GPIOx, uint16_t GPIO_Pin) { gpio_write_pins(GPIOx, GPIO_Pin, 1); }
void GPIO_ResetBits(GPIO_TypeDef *GPIOx, uint16_t GPIO_Pin) { gpio_write_pins(GPIOx, GPIO_Pin, 0); }

/* ------------------------------------------------------------------ NVIC */

static volatile uint32_t nvic_enabled[2];

void NVIC_PriorityGroupConfig(uint32_t NVIC_PriorityGroup)
{
    SCB->AIRCR = 0x05FA0000 | NVIC_PriorityGroup;
}

void NVIC_Init(NVIC_InitTypeDef *NVIC_InitStruct)
{
    uint8_t ch = NVIC_InitStruct->NVIC_IRQChannel;
    if (NVIC_InitStruct->NVIC_IRQChannelCmd != DISABLE) {
        nvic_enabled[ch >> 5] |= (1u << (ch & 31));
        NVIC->ISER[ch >> 5] = (1u << (ch & 31));
    } else {
        nvic_enabled[ch >> 5] &= ~(1u << (ch & 31));
        NVIC->ICER[ch >> 5] = (1u << (ch & 31));
    }
}

int sim_nvic_enabled(int irqn) { return (nvic_enabled[irqn >> 5] >> (irqn & 31)) & 1; }

/* ------------------------------------------------------------------- TIM */

void TIM_TimeBaseInit(TIM_TypeDef *TIMx, TIM_TimeBaseInitTypeDef *s)
{
    uint16_t cr1 = TIMx->CR1;
    cr1 &= (uint16_t)(~((uint16_t)(TIM_CR1_DIR | TIM_CR1_CMS)));
    cr1 |= (uint32_t)s->TIM_CounterMode;
    cr1 &= (uint16_t)(~((uint16_t)TIM_CR1_CKD));
    cr1 |= (uint32_t)s->TIM_ClockDivision;
    TIMx->CR1 = cr1;
    TIMx->ARR = s->TIM_Period;
    TIMx->PSC = s->TIM_Prescaler;
    TIMx->EGR = TIM_PSCReloadMode_Immediate;
}

static void oc_init(TIM_TypeDef *TIMx, TIM_OCInitTypeDef *s, int ch)
{
    volatile uint16_t *ccmr = ch <= 2 ? &TIMx->CCMR1 : &TIMx->CCMR2;
    int sh = ((ch - 1) & 1) ? 8 : 0;
    uint16_t m = *ccmr;
    m &= ~(0xFFu << sh);
    m |= (uint16_t)(s->TIM_OCMode << sh);
    *ccmr = m;
    int esh = (ch - 1) * 4;
    uint16_t e = TIMx->CCER;
    e &= ~(0x3u << esh);
    e |= (uint16_t)((s->TIM_OCPolarity | s->TIM_OutputState) << esh);
    TIMx->CCER = e;
    switch (ch) {
    case 1: TIMx->CCR1 = s->TIM_Pulse; break;
    case 2: TIMx->CCR2 = s->TIM_Pulse; break;
    case 3: TIMx->CCR3 = s->TIM_Pulse; break;
    default: TIMx->CCR4 = s->TIM_Pulse; break;
    }
}

void TIM_OC3Init(TIM_TypeDef *TIMx, TIM_OCInitTypeDef *s) { oc_init(TIMx, s, 3); }
void TIM_OC4Init(TIM_TypeDef *TIMx, TIM_OCInitTypeDef *s) { oc_init(TIMx, s, 4); }

void TIM_OC3PreloadConfig(TIM_TypeDef *TIMx, uint16_t p)
{
    TIMx->CCMR2 = (uint16_t)((TIMx->CCMR2 & ~TIM_CCMR2_OC3PE) | p);
}
void TIM_OC4PreloadConfig(TIM_TypeDef *TIMx, uint16_t p)
{
    TIMx->CCMR2 = (uint16_t)((TIMx->CCMR2 & ~TIM_CCMR2_OC4PE) | (uint16_t)(p << 8));
}
void TIM_Cmd(TIM_TypeDef *TIMx, FunctionalState NewState)
{
    if (NewState != DISABLE) TIMx->CR1 |= TIM_CR1_CEN;
    else TIMx->CR1 &= (uint16_t)~TIM_CR1_CEN;
}
void TIM_ARRPreloadConfig(TIM_TypeDef *TIMx, FunctionalState NewState)
{
    if (NewState != DISABLE) TIMx->CR1 |= TIM_CR1_ARPE;
    else TIMx->CR1 &= (uint16_t)~TIM_CR1_ARPE;
}
void TIM_SetCompare3(TIM_TypeDef *TIMx, uint16_t c) { TIMx->CCR3 = c; }
void TIM_SetCompare4(TIM_TypeDef *TIMx, uint16_t c) { TIMx->CCR4 = c; }

/* ------------------------------------------------------------------- I2C */
/* Only referenced by the (unused) hardware-I2C path of the drivers. */
void I2C_Init(I2C_TypeDef *I2Cx, I2C_InitTypeDef *s) { (void)I2Cx; (void)s; }
void I2C_Cmd(I2C_TypeDef *I2Cx, FunctionalState st)
{
    if (st != DISABLE) I2Cx->CR1 |= I2C_CR1_PE;
    else I2Cx->CR1 &= (uint16_t)~I2C_CR1_PE;
}
int ioctl(int fd, unsigned long request, ...) { (void)fd; (void)request; return -1; }

/* ----------------------------------------------------------------- USART */

#define USART_BYTE_US_9600 1042u /* 10 bits @ 9600 baud */

struct usart_model {
    USART_TypeDef *regs;
    int index;            /* 1..3 */
    int irqn;
    volatile uint64_t tx_done_us;
    volatile uint32_t baud;
    volatile uint32_t overruns;
};

static struct usart_model usarts[3] = {
    {USART1, 1, USART1_IRQn, 0, 0, 0},
    {USART2, 2, USART2_IRQn, 0, 0, 0},
    {USART3, 3, USART3_IRQn, 0, 0, 0},
};

static struct usart_model *usart_of(USART_TypeDef *u)
{
    for (int i = 0; i < 3; i++) if (usarts[i].regs == u) return &usarts[i];
    return &usarts[0];
}

void USART_Init(USART_TypeDef *USARTx, USART_InitTypeDef *s)
{
    struct usart_model *m = usart_of(USARTx);
    m->baud = s->USART_BaudRate;
    uint16_t cr1 = USARTx->CR1;
    cr1 &= (uint16_t)~(USART_CR1_M | USART_CR1_PCE | USART_CR1_PS | USART_CR1_TE | USART_CR1_RE);
    cr1 |= (uint16_t)(s->USART_WordLength | s->USART_Parity | s->USART_Mode);
    USARTx->CR1 = cr1;
    USARTx->CR2 = (uint16_t)((USARTx->CR2 & ~USART_CR2_STOP) | s->USART_StopBits);
    USARTx->CR3 = (uint16_t)((USARTx->CR3 & ~(USART_CR3_CTSE | USART_CR3_RTSE)) | s->USART_HardwareFlowControl);
    /* BRR as ST computes it with PCLK1=36 MHz / PCLK2=72 MHz */
    uint32_t pclk = (USARTx == USART1) ? 72000000u : 36000000u;
    USARTx->BRR = (uint16_t)((pclk + s->USART_BaudRate / 2) / s->USART_BaudRate);
    /* After reset TXE and TC are set */
    USARTx->SR |= USART_SR_TXE | USART_SR_TC;
}

void USART_Cmd(USART_TypeDef *USARTx, FunctionalState NewState)
{
    if (NewState != DISABLE) USARTx->CR1 |= USART_CR1_UE;
    else USARTx->CR1 &= (uint16_t)~USART_CR1_UE;
}

void USART_ITConfig(USART_TypeDef *USARTx, uint16_t USART_IT, FunctionalState NewState)
{
    /* USART_IT encodes register index in bits 5..7 and bit position in 0..4 */
    uint32_t reg = (USART_IT & 0xFF) >> 5;
    uint32_t mask = 1u << (USART_IT & 0x1F);
    volatile uint16_t *r = reg == 1 ? &USARTx->CR1 : reg == 2 ? &USARTx->CR2 : &USARTx->CR3;
    if (NewState != DISABLE) *r |= (uint16_t)mask;
    else *r &= (uint16_t)~mask;
}

void USART_SendData(USART_TypeDef *USARTx, uint16_t Data)
{
    struct usart_model *m = usart_of(USARTx);
    USARTx->DR = (uint16_t)(Data & 0x1FF);
    if (!(USARTx->CR1 & USART_CR1_UE) || !(USARTx->CR1 & USART_CR1_TE)) return;
    uint32_t byte_us = m->baud ? (10000000u / m->baud) : USART_BYTE_US_9600;
    uint64_t now = sim_now_us();
    uint64_t start = m->tx_done_us > now ? m->tx_done_us : now;
    m->tx_done_us = start + byte_us;
    USARTx->SR &= (uint16_t)~USART_SR_TC;
    sim_event_push(SIM_EV_UART_TX, m->index, (uint8_t)Data, 0);
}

uint16_t USART_ReceiveData(USART_TypeDef *USARTx)
{
    uint16_t d = (uint16_t)(USARTx->DR & 0x1FF);
    /* reading DR clears RXNE (and ORE after an SR read) */
    USARTx->SR &= (uint16_t)~(USART_SR_RXNE | USART_SR_ORE);
    return d;
}

static void usart_update_tc(USART_TypeDef *USARTx)
{
    struct usart_model *m = usart_of(USARTx);
    if (!(USARTx->SR & USART_SR_TC) && sim_now_us() >= m->tx_done_us) {
        USARTx->SR |= USART_SR_TC | USART_SR_TXE;
    }
}

FlagStatus USART_GetFlagStatus(USART_TypeDef *USARTx, uint16_t USART_FLAG)
{
    if (USART_FLAG == USART_FLAG_TC || USART_FLAG == USART_FLAG_TXE) usart_update_tc(USARTx);
    return (USARTx->SR & USART_FLAG) ? SET : RESET;
}

void USART_ClearFlag(USART_TypeDef *USARTx, uint16_t USART_FLAG)
{
    USARTx->SR = (uint16_t)~USART_FLAG & USARTx->SR;
}

ITStatus USART_GetITStatus(USART_TypeDef *USARTx, uint16_t USART_IT)
{
    uint32_t reg = (USART_IT & 0xFF) >> 5;
    uint32_t itmask = 1u << (USART_IT & 0x1F);
    uint32_t cr = reg == 1 ? USARTx->CR1 : reg == 2 ? USARTx->CR2 : USARTx->CR3;
    uint32_t enabled = cr & itmask;
    uint32_t flagpos = (uint32_t)USART_IT >> 8;
    uint32_t flag = USARTx->SR & (1u << flagpos);
    return (enabled && flag) ? SET : RESET;
}

/* Called by the RX line model (sim_main.c, a plain Windows thread) when a
 * byte has finished arriving on the wire.  Returns 1 when the RX interrupt
 * should be raised, 0 when the byte is only latched (or lost). */
int sim_usart_deliver(int index, uint8_t byte, int *overrun)
{
    struct usart_model *m = &usarts[index - 1];
    USART_TypeDef *u = m->regs;
    *overrun = 0;
    if (!(u->CR1 & USART_CR1_UE) || !(u->CR1 & USART_CR1_RE)) return 0; /* receiver off: byte lost */
    if (u->SR & USART_SR_RXNE) {
        /* previous byte not read yet: hardware overrun, new byte is lost */
        u->SR |= USART_SR_ORE;
        m->overruns++;
        *overrun = 1;
        return 0;
    }
    u->DR = byte;
    u->SR |= USART_SR_RXNE;
    return (u->CR1 & USART_CR1_RXNEIE) && sim_nvic_enabled(m->irqn);
}

int sim_usart_rx_busy(int index) { return (usarts[index - 1].regs->SR & USART_SR_RXNE) != 0; }

/* -------------------------------------------------------- state snapshot */

static int pin_is_output(GPIO_TypeDef *g, int pin, int *af)
{
    uint32_t cr = pin < 8 ? g->CRL : g->CRH;
    uint32_t cfg = (cr >> ((pin & 7) * 4)) & 0xF;
    uint32_t mode = cfg & 3, cnf = (cfg >> 2) & 3;
    *af = (cnf & 2) != 0;
    return mode != 0;
}

static int pin_level(GPIO_TypeDef *g, int pin)
{
    int af;
    if (!pin_is_output(g, pin, &af) || af) return 0; /* floating input -> L298N sees low */
    return (*bitband_word(&g->ODR, pin)) & 1;
}

void sim_snapshot(struct sim_io *io)
{
    int gpio_on_a = (RCC->APB2ENR & RCC_APB2ENR_IOPAEN) != 0;
    int gpio_on_b = (RCC->APB2ENR & RCC_APB2ENR_IOPBEN) != 0;
    int gpio_on_c = (RCC->APB2ENR & RCC_APB2ENR_IOPCEN) != 0;
    static const int pa[4] = {11, 10, 9, 8};
    static const int pb[4] = {15, 14, 13, 12};
    io->in_bits = 0;
    for (int i = 0; i < 4; i++) {
        if (gpio_on_a && pin_level(GPIOA, pa[i])) io->in_bits |= 1u << i;
        if (gpio_on_b && pin_level(GPIOB, pb[i])) io->in_bits |= 1u << (4 + i);
    }
    io->led = gpio_on_c ? pin_level(GPIOC, 13) : 1;

    /* TIM3 CH3 -> PB0 (left EN), CH4 -> PB1 (right EN) */
    int tim_on = (RCC->APB1ENR & RCC_APB1ENR_TIM3EN) && (TIM3->CR1 & TIM_CR1_CEN);
    int af0 = 0, af1 = 0;
    int out0 = gpio_on_b && pin_is_output(GPIOB, 0, &af0);
    int out1 = gpio_on_b && pin_is_output(GPIOB, 1, &af1);
    uint32_t arr = TIM3->ARR + 1u;
    io->pwm_arr = arr;
    io->pwm_ccr_left = TIM3->CCR3;
    io->pwm_ccr_right = TIM3->CCR4;
    int oc3 = tim_on && out0 && af0 && (TIM3->CCER & TIM_CCER_CC3E) && ((TIM3->CCMR2 >> 4) & 7) == 6;
    int oc4 = tim_on && out1 && af1 && (TIM3->CCER & TIM_CCER_CC4E) && ((TIM3->CCMR2 >> 12) & 7) == 6;
    io->duty_left = oc3 ? (TIM3->CCR3 >= arr ? 1.0 : (double)TIM3->CCR3 / arr) : 0.0;
    io->duty_right = oc4 ? (TIM3->CCR4 >= arr ? 1.0 : (double)TIM3->CCR4 / arr) : 0.0;
    uint32_t psc = TIM3->PSC + 1u;
    io->pwm_hz = tim_on ? (72000000.0 / psc / arr) : 0.0;
    io->usart_overruns = usarts[0].overruns + usarts[1].overruns + usarts[2].overruns;
}

/* RCC model step: oscillators and PLL become ready as soon as they are
 * switched on, the system clock switch status follows SW.  PLL config bits
 * are write-protected while the PLL runs (RM0008 7.3.2). */
/* The RCC "hardware" runs in its own thread while the firmware does
 * read-modify-write on the same registers, so every update here is a
 * compare-and-swap that only changes hardware-owned bits (xxRDY, SWS, the
 * locked PLL fields); a plain write-back could undo a concurrent firmware
 * write (e.g. CFGR.SW = PLL) and hang SystemInit(). */
static void cas_update(volatile uint32_t *reg, uint32_t (*fn)(uint32_t))
{
    for (;;) {
        uint32_t old = *reg;
        uint32_t nv = fn(old);
        if (nv == old || __sync_bool_compare_and_swap(reg, old, nv)) return;
    }
}
static uint32_t cr_fn(uint32_t cr)
{
    uint32_t ready = 0;
    if (cr & RCC_CR_HSION) ready |= RCC_CR_HSIRDY;
    if (cr & RCC_CR_HSEON) ready |= RCC_CR_HSERDY;
    if (cr & RCC_CR_PLLON) ready |= RCC_CR_PLLRDY;
    return (cr & ~(RCC_CR_HSIRDY | RCC_CR_HSERDY | RCC_CR_PLLRDY)) | ready;
}
static uint32_t locked_pll_cfg = 0;
static int pll_on_now = 0, pll_cfg_reverted = 0;
static uint32_t cfgr_fn(uint32_t cfgr)
{
    const uint32_t pllmask = RCC_CFGR_PLLSRC | RCC_CFGR_PLLXTPRE | RCC_CFGR_PLLMULL;
    pll_cfg_reverted = 0;
    if (pll_on_now && (cfgr & pllmask) != locked_pll_cfg) {
        cfgr = (cfgr & ~pllmask) | locked_pll_cfg;
        pll_cfg_reverted = 1;
    }
    return (cfgr & ~RCC_CFGR_SWS) | ((cfgr & RCC_CFGR_SW) << 2);
}

static volatile long rcc_lock = 0;
void sim_rcc_model_step(void)
{
    static int pll_was_on = 0;
    while (__sync_lock_test_and_set(&rcc_lock, 1)) { }
    const uint32_t pllmask = RCC_CFGR_PLLSRC | RCC_CFGR_PLLXTPRE | RCC_CFGR_PLLMULL;
    /* Latch the PLL configuration when PLLON is first seen, BEFORE PLLRDY is
     * raised: the firmware is still spinning on PLLRDY, so CFGR is guaranteed
     * to hold the configuration the PLL was started with. */
    int on = (RCC->CR & RCC_CR_PLLON) != 0;
    if (on && !pll_was_on) locked_pll_cfg = RCC->CFGR & pllmask;
    pll_was_on = on;
    pll_on_now = on;
    cas_update(&RCC->CR, cr_fn);
    cas_update(&RCC->CFGR, cfgr_fn);
    int reverted = pll_cfg_reverted;
    __sync_lock_release(&rcc_lock);
    if (reverted) sim_event_push(SIM_EV_NOTE, 1, 0, 0); /* PLL config write ignored */
}

void sim_regs_reset_state(void)
{
    /* reset values from RM0008 */
    RCC->CR = 0x00000083 | RCC_CR_HSIRDY;
    RCC->CFGR = 0;
    RCC->APB2ENR = 0;
    RCC->APB1ENR = 0;
    GPIOA->CRL = GPIOA->CRH = 0x44444444;
    GPIOB->CRL = GPIOB->CRH = 0x44444444;
    GPIOC->CRL = GPIOC->CRH = 0x44444444;
    USART1->SR = USART2->SR = USART3->SR = USART_SR_TXE | USART_SR_TC;
}

uint32_t sim_usart_baud(int index) { return usarts[index - 1].baud; }
