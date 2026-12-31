/* A made-up satellite that puts faults in its own telemetry, to try Fault Watch in the real cFS. Not for flight.
 * Each step sends both packets and one wakeup, 200 steps a second, so weeks go by in a minute. */
#include <math.h>
#include <stdlib.h>
#include "bird_msg.h"
#include "bird_msgids.h"
#include "fault_watch_msg.h"
#include "fault_watch_msgids.h"

static uint32 Seed = 7;

static double Noise(double Size) /* about normal */
{
    double Sum = 0;
    int    i;
    for (i = 0; i < 12; i++)
    {
        Seed = Seed * 1664525u + 1013904223u;
        Sum += Seed / 4294967296.0;
    }
    return (Sum - 6) * Size;
}

static void Send(void *Packet)
{
    CFE_SB_TimeStampMsg(Packet);
    CFE_SB_TransmitMsg(Packet, true);
}

void BIRD_Main(void)
{
    static BIRD_EpsHkTlm_t         Eps;
    static BIRD_TempHkTlm_t        Temp;
    static FAULT_WATCH_NoArgsCmd_t Wakeup, SendHk;
    static FAULT_WATCH_IgnoreCmd_t Ignore;
    uint32                         RunStatus = CFE_ES_RunStatus_APP_RUN, i = 0;

    CFE_EVS_Register(NULL, 0, CFE_EVS_EventFilter_BINARY);
    CFE_MSG_Init(CFE_MSG_PTR(Eps.TelemetryHeader), CFE_SB_ValueToMsgId(BIRD_EPS_HK_TLM_MID), sizeof(Eps));
    CFE_MSG_Init(CFE_MSG_PTR(Temp.TelemetryHeader), CFE_SB_ValueToMsgId(BIRD_TEMP_HK_TLM_MID), sizeof(Temp));
    CFE_MSG_Init(CFE_MSG_PTR(Wakeup.CommandHeader), CFE_SB_ValueToMsgId(FAULT_WATCH_WAKEUP_MID), sizeof(Wakeup));
    CFE_MSG_Init(CFE_MSG_PTR(SendHk.CommandHeader), CFE_SB_ValueToMsgId(FAULT_WATCH_SEND_HK_MID), sizeof(SendHk));
    CFE_MSG_Init(CFE_MSG_PTR(Ignore.CommandHeader), CFE_SB_ValueToMsgId(FAULT_WATCH_CMD_MID), sizeof(Ignore));
    CFE_MSG_SetFcnCode(CFE_MSG_PTR(Ignore.CommandHeader), FAULT_WATCH_IGNORE_CC);
    CFE_ES_WaitForStartupSync(10000);

    while (CFE_ES_RunLoop(&RunStatus))
    {
        double Warm = sin(i / 15.0), Sun = sin(i / 15.0 + .8) > 0, Load = 180 + 60 * (i % 97 < 12);

        Eps.Payload.Mode           = BIRD_NOMINAL;
        Eps.Payload.SolarCurrent   = (uint16)lrint(620 * Sun + 5 + fabs(Noise(6)));
        Eps.Payload.BatteryCurrent = (int16)lrint(620 * Sun - Load + Noise(8));
        Eps.Payload.BatteryVoltage = (uint16)lrint(7600 + .3 * Eps.Payload.BatteryCurrent + 20 * Warm + Noise(6));
        Eps.Payload.Bus3V3         = (float)(3.31 - .0002 * Load + Noise(.002));
        Temp.Payload.Board         = (int16)lrint(120 + 90 * Warm + .1 * Load + Noise(4));
        Temp.Payload.Battery       = (int16)lrint(110 + 60 * Warm + Noise(4));
        Temp.Payload.Panel[0]      = (int16)lrint(100 + 300 * Warm + 80 * Sun + Noise(8));
        Temp.Payload.Panel[1]      = (int16)lrint(90 + 310 * Warm + 75 * Sun + Noise(8));
        Temp.Payload.Radio         = 14 + 8 * Warm + .02 * Load + Noise(.4);

        if (i == BIRD_START) OS_printf("BIRD: step %u, the battery sensor reads 5 degrees high\n", (unsigned int)i);
        if (i >= BIRD_START && i < BIRD_START + 150) Temp.Payload.Battery += 50;
        if (i == BIRD_START + 1000) OS_printf("BIRD: step %u, the solar current stands still\n", (unsigned int)i);
        if (i >= BIRD_START + 1000 && i < BIRD_START + 1150) Eps.Payload.SolarCurrent = 300;
        if (i == BIRD_START + 2000) OS_printf("BIRD: step %u, the temperature packet stops\n", (unsigned int)i);
        if (i == BIRD_START + 3000)
        {
            OS_printf("BIRD: step %u, the battery sensor breaks again, and the ground tells Fault Watch to leave it out\n", (unsigned int)i);
            Ignore.Payload.Reading = BIRD_IGNORE;
            Ignore.Payload.Ignore  = 1;
            CFE_SB_TransmitMsg(CFE_MSG_PTR(Ignore.CommandHeader), true);
        }
        if (i >= BIRD_START + 3000) Temp.Payload.Battery += 50;
        if (i == BIRD_START + 4000) OS_printf("BIRD: step %u, done\n", (unsigned int)i);

        Send(&Eps);
        if (i < BIRD_START + 2000 || i >= BIRD_START + 2150) Send(&Temp);
        Send(&Wakeup);
        if (i % 100 == 99) Send(&SendHk);
        i++;
        OS_TaskDelay(5);
    }
    CFE_ES_ExitApp(RunStatus);
}
