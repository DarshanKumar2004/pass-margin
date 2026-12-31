/* Commands and telemetry of Fault Watch. */
#ifndef FAULT_WATCH_MSG_H
#define FAULT_WATCH_MSG_H
#include "cfe.h"
#include "fault_watch_tbl.h"

#define FAULT_WATCH_NOOP_CC           0
#define FAULT_WATCH_RESET_COUNTERS_CC 1
#define FAULT_WATCH_RELEARN_CC        2 /* forget everything and learn again, after a change to the satellite */
#define FAULT_WATCH_IGNORE_CC         3 /* leave a broken reading out, so that the others are still watched */

typedef struct
{
    CFE_MSG_CommandHeader_t CommandHeader;
} FAULT_WATCH_NoArgsCmd_t;

typedef struct
{
    uint16 Reading; /* row of the table, from 0 */
    uint16 Ignore;  /* 1 leaves it out, 0 takes it back in */
} FAULT_WATCH_Ignore_Payload_t;

typedef struct
{
    CFE_MSG_CommandHeader_t      CommandHeader;
    FAULT_WATCH_Ignore_Payload_t Payload;
} FAULT_WATCH_IgnoreCmd_t;

enum
{
    FAULT_WATCH_WAITING,   /* for the first of each packet */
    FAULT_WATCH_LEARNING,  /* how the readings follow from each other */
    FAULT_WATCH_MEASURING, /* how far they stray */
    FAULT_WATCH_WATCHING
};

enum
{
    FAULT_WATCH_FINE,
    FAULT_WATCH_OFF,   /* does not fit the other readings */
    FAULT_WATCH_NOISY, /* jumps about */
    FAULT_WATCH_STUCK, /* stands still */
    FAULT_WATCH_MOVED, /* never moved before */
    FAULT_WATCH_GONE   /* its packet stopped coming */
};

typedef struct
{
    uint8  CommandCounter;
    uint8  CommandErrorCounter;
    uint8  Phase;
    uint8  Percent; /* of learning or measuring */
    uint8  Fault;   /* what is wrong now, FAULT_WATCH_FINE if nothing */
    uint8  Reading; /* the row it is about, 255 if nothing is wrong */
    uint16 Faults;  /* found since the counters were reset */
    float  Reads;   /* what it says */
    float  Should;  /* what the others make of it, or what it was before */
    float  Size;    /* 1 is worth a look, 3 is far out */
    uint32 Steps;
    uint32 Relearned; /* times it took a lasting change as how the satellite is now */
    uint32 Repaired;  /* times a flipped bit in its memory was put right */
    uint32 ShortPackets;
    char   Name[FAULT_WATCH_NAME_LEN];
} FAULT_WATCH_HkTlm_Payload_t;

typedef struct
{
    CFE_MSG_TelemetryHeader_t   TelemetryHeader;
    FAULT_WATCH_HkTlm_Payload_t Payload;
} FAULT_WATCH_HkTlm_t;

#endif
