/* The table: which readings to watch, and where they are in which packets. */
#ifndef FAULT_WATCH_TBL_H
#define FAULT_WATCH_TBL_H
#include <stddef.h>
#include "cfe.h"
#include "fault_watch_cfg.h"

#define FAULT_WATCH_NAME_LEN 40

enum
{
    FAULT_WATCH_EMPTY,
    FAULT_WATCH_UINT,
    FAULT_WATCH_INT,
    FAULT_WATCH_FLOAT
};

typedef struct
{
    CFE_SB_MsgId_t MsgId;
    uint16         Offset; /* from the start of the packet, header included */
    uint8          Size;   /* 1, 2, 4 or 8 bytes */
    uint8          Type;
    char           Name[FAULT_WATCH_NAME_LEN];
} FAULT_WATCH_Reading_t;

typedef struct
{
    FAULT_WATCH_Reading_t Reading[FAULT_WATCH_MAX_READINGS];
} FAULT_WATCH_Table_t;

/* One row, from the names in your own message header, so it stays right when the packet changes. */
#define FAULT_WATCH_ROW(MID, PACKET, MEMBER, TYPE, NAME)                                                            \
    {                                                                                                               \
        CFE_SB_MSGID_WRAP_VALUE(MID), offsetof(PACKET, MEMBER), sizeof(((PACKET *)0)->MEMBER), FAULT_WATCH_##TYPE, NAME \
    }

#endif
