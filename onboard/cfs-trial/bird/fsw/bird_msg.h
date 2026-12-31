/* Two packets of a made-up satellite. */
#ifndef BIRD_MSG_H
#define BIRD_MSG_H
#include "cfe.h"

typedef enum { BIRD_SAFE, BIRD_NOMINAL } BIRD_Mode_t;

typedef struct
{
    uint8       CommandCounter;
    uint8       CommandErrorCounter;
    uint8       Spare[2];
    BIRD_Mode_t Mode;
    uint16      BatteryVoltage; /* mV */
    int16       BatteryCurrent; /* mA */
    uint16      SolarCurrent;   /* mA */
    float       Bus3V3;         /* V */
} BIRD_EpsHkTlm_Payload_t;

typedef struct
{
    CFE_MSG_TelemetryHeader_t TelemetryHeader;
    BIRD_EpsHkTlm_Payload_t   Payload;
} BIRD_EpsHkTlm_t;

typedef struct
{
    int16  Board; /* 0.1 degC */
    int16  Battery;
    int16  Panel[2];
    double Radio;
} BIRD_TempHkTlm_Payload_t;

typedef struct
{
    CFE_MSG_TelemetryHeader_t TelemetryHeader;
    BIRD_TempHkTlm_Payload_t  Payload;
} BIRD_TempHkTlm_t;
#endif
