/* Fault Watch: names the sensor that went wrong, from the telemetry already on the software bus.
 *
 * It subscribes to the packets in its table, learns how their readings follow from each other, and sends an event when one
 * stops fitting, stands still or stops coming. There are no limits to set. watch.h does the finding.
 * Part of Pass margin, https://github.com/DarshanKumar2004/pass-margin . MIT License.
 */
#include <math.h>
#include <string.h>
#include "cfe.h"
#include "fault_watch_eventids.h"
#include "fault_watch_msg.h"
#include "fault_watch_msgids.h"
#include "fault_watch_tbl.h"

#define WATCH_FIELDS FAULT_WATCH_MAX_READINGS
#include "watch.h"

typedef struct
{
    uint32  TableCrc; /* of the readings it learned from */
    watch_t Watch;
} FAULT_WATCH_Saved_t;

typedef struct
{
    uint32              RunStatus;
    CFE_SB_PipeId_t     Pipe;
    CFE_TBL_Handle_t    Table;
    CFE_ES_CDSHandle_t  Cds;
    bool                HasCds;
    bool                HasTable;
    FAULT_WATCH_Table_t Readings; /* a copy, so the table can be changed at any time */
    FAULT_WATCH_Saved_t Saved;    /* what it learned, also kept in the Critical Data Store */
    float               Value[FAULT_WATCH_MAX_READINGS];
    uint16              Age[FAULT_WATCH_MAX_READINGS]; /* steps since it came */
    bool                Came[FAULT_WATCH_MAX_READINGS];
    uint8               Told[FAULT_WATCH_MAX_READINGS]; /* faults of this spell already sent as an event */
    uint32              Wakeups;
    uint32              Settle; /* steps to wait after a packet came back */
    uint32              Quiet;  /* steps in a row with nothing wrong */
    bool                Wrong;
    FAULT_WATCH_HkTlm_t Hk;
} FAULT_WATCH_Data_t;

static FAULT_WATCH_Data_t FAULT_WATCH_Data;

static const char *const FAULT_WATCH_What[] = {"fits", "does not fit the others", "jumps about", "stands still", "moved for the first time"};

static void FAULT_WATCH_Error(uint16 EventId, const char *What, CFE_Status_t Status)
{
    CFE_EVS_SendEvent(EventId, CFE_EVS_EventType_ERROR, "FAULT_WATCH: %s, RC = 0x%08lX", What, (unsigned long)Status);
}

static void FAULT_WATCH_Save(void)
{
    if (FAULT_WATCH_Data.HasCds)
    {
        CFE_ES_CopyToCDS(FAULT_WATCH_Data.Cds, &FAULT_WATCH_Data.Saved);
    }
}

static void FAULT_WATCH_Forget(void)
{
    watch_restart(&FAULT_WATCH_Data.Saved.Watch);
    memset(FAULT_WATCH_Data.Told, 0, sizeof(FAULT_WATCH_Data.Told));
    FAULT_WATCH_Data.Wrong               = false;
    FAULT_WATCH_Data.Hk.Payload.Phase    = FAULT_WATCH_WAITING;
    FAULT_WATCH_Data.Hk.Payload.Percent  = 0;
    FAULT_WATCH_Data.Hk.Payload.Fault    = FAULT_WATCH_FINE;
    FAULT_WATCH_Data.Hk.Payload.Reading  = 255;
    FAULT_WATCH_Data.Hk.Payload.Name[0]  = 0;
    FAULT_WATCH_Save();
}

/* Refuses a table that would read outside a packet. */
static int32 FAULT_WATCH_ValidateTable(void *Data)
{
    const FAULT_WATCH_Table_t *Table = Data;
    uint32                     i;

    for (i = 0; i < FAULT_WATCH_MAX_READINGS; i++)
    {
        const FAULT_WATCH_Reading_t *R     = &Table->Reading[i];
        bool                         Whole = R->Size == 1 || R->Size == 2 || R->Size == 4 || R->Size == 8;

        if (R->Type == FAULT_WATCH_EMPTY)
        {
            continue;
        }
        if (R->Type > FAULT_WATCH_FLOAT || !Whole || (R->Type == FAULT_WATCH_FLOAT && R->Size < 4) || !CFE_SB_IsValidMsgId(R->MsgId) ||
            memchr(R->Name, 0, sizeof(R->Name)) == NULL)
        {
            CFE_EVS_SendEvent(FAULT_WATCH_TABLE_ERR_EID, CFE_EVS_EventType_ERROR, "FAULT_WATCH: Row %u of the table is not valid", (unsigned int)i);
            return CFE_STATUS_VALIDATION_FAILURE;
        }
    }
    return CFE_SUCCESS;
}

/* Subscribes to each packet in the table once, or stops. */
static void FAULT_WATCH_Subscribe(bool Start)
{
    const FAULT_WATCH_Reading_t *R = FAULT_WATCH_Data.Readings.Reading;
    CFE_Status_t                 Status;
    uint32                       i, j;

    for (i = 0; i < FAULT_WATCH_MAX_READINGS; i++)
    {
        for (j = 0; j < i && !(R[j].Type != FAULT_WATCH_EMPTY && CFE_SB_MsgId_Equal(R[i].MsgId, R[j].MsgId)); j++)
        {
        }
        if (R[i].Type == FAULT_WATCH_EMPTY || j < i)
        {
            continue;
        }
        Status = Start ? CFE_SB_Subscribe(R[i].MsgId, FAULT_WATCH_Data.Pipe) : CFE_SB_Unsubscribe(R[i].MsgId, FAULT_WATCH_Data.Pipe);
        if (Status != CFE_SUCCESS)
        {
            FAULT_WATCH_Error(FAULT_WATCH_TABLE_ERR_EID, "Can't subscribe to a packet in the table", Status);
        }
    }
}

/* Takes a new table if one was loaded. */
static void FAULT_WATCH_ManageTable(void)
{
    void        *Address;
    CFE_Status_t Status;
    uint32       Crc, i, Count = 0;

    CFE_TBL_Manage(FAULT_WATCH_Data.Table);
    Status = CFE_TBL_GetAddress(&Address, FAULT_WATCH_Data.Table);
    if (Status < CFE_SUCCESS)
    {
        return; /* nothing loaded yet */
    }
    if (Status == CFE_TBL_INFO_UPDATED || !FAULT_WATCH_Data.HasTable)
    {
        if (FAULT_WATCH_Data.HasTable)
        {
            FAULT_WATCH_Subscribe(false);
        }
        memcpy(&FAULT_WATCH_Data.Readings, Address, sizeof(FAULT_WATCH_Data.Readings));
        FAULT_WATCH_Data.HasTable = true;
        memset(FAULT_WATCH_Data.Came, 0, sizeof(FAULT_WATCH_Data.Came));
        for (i = 0; i < FAULT_WATCH_MAX_READINGS; i++)
        {
            FAULT_WATCH_Data.Value[i] = 0;
            Count += FAULT_WATCH_Data.Readings.Reading[i].Type != FAULT_WATCH_EMPTY;
        }
        Crc = CFE_ES_CalculateCRC(&FAULT_WATCH_Data.Readings, sizeof(FAULT_WATCH_Data.Readings), WATCH_LEARN ^ FAULT_WATCH_WAKEUPS << 16, CFE_ES_CrcType_16_ARC) | 0x10000;
        if (Crc != FAULT_WATCH_Data.Saved.TableCrc) /* other readings, so what it learned is of no use */
        {
            FAULT_WATCH_Data.Saved.TableCrc = Crc;
            FAULT_WATCH_Forget();
        }
        FAULT_WATCH_Subscribe(true);
        CFE_EVS_SendEvent(FAULT_WATCH_TABLE_INF_EID, CFE_EVS_EventType_INFORMATION, "FAULT_WATCH: Watches %u readings, %s", (unsigned int)Count,
                          FAULT_WATCH_Data.Saved.Watch.copy[0].s.seen ? "with what it learned before" : "learns from now");
    }
    CFE_TBL_ReleaseAddress(FAULT_WATCH_Data.Table);
}

/* A packet from the table: keep its newest readings. */
static void FAULT_WATCH_Take(const CFE_SB_Buffer_t *Buffer, CFE_SB_MsgId_t MsgId)
{
    const uint8 *Bytes = (const uint8 *)Buffer;
    CFE_MSG_Size_t Size  = 0;
    bool           Short = false;
    uint32         i;

    CFE_MSG_GetSize(&Buffer->Msg, &Size);
    for (i = 0; i < FAULT_WATCH_MAX_READINGS; i++)
    {
        const FAULT_WATCH_Reading_t *R = &FAULT_WATCH_Data.Readings.Reading[i];
        const uint8                 *From;
        float                        V = 0;

        if (R->Type == FAULT_WATCH_EMPTY || !CFE_SB_MsgId_Equal(R->MsgId, MsgId))
        {
            continue;
        }
        if ((size_t)R->Offset + R->Size > Size)
        {
            Short = true;
            continue;
        }
        From = Bytes + R->Offset;
#define FAULT_WATCH_READ(T) do { T Raw; memcpy(&Raw, From, sizeof(Raw)); V = (float)Raw; } while (0)
        switch (R->Type << 4 | R->Size)
        {
            case FAULT_WATCH_UINT << 4 | 1: FAULT_WATCH_READ(uint8); break;
            case FAULT_WATCH_UINT << 4 | 2: FAULT_WATCH_READ(uint16); break;
            case FAULT_WATCH_UINT << 4 | 4: FAULT_WATCH_READ(uint32); break;
            case FAULT_WATCH_UINT << 4 | 8: FAULT_WATCH_READ(uint64); break;
            case FAULT_WATCH_INT << 4 | 1: FAULT_WATCH_READ(int8); break;
            case FAULT_WATCH_INT << 4 | 2: FAULT_WATCH_READ(int16); break;
            case FAULT_WATCH_INT << 4 | 4: FAULT_WATCH_READ(int32); break;
            case FAULT_WATCH_INT << 4 | 8: FAULT_WATCH_READ(int64); break;
            case FAULT_WATCH_FLOAT << 4 | 4: FAULT_WATCH_READ(float); break;
            case FAULT_WATCH_FLOAT << 4 | 8: FAULT_WATCH_READ(double); break;
            default: break;
        }
#undef FAULT_WATCH_READ
        FAULT_WATCH_Data.Value[i] = V;
        FAULT_WATCH_Data.Age[i]   = 0;
        FAULT_WATCH_Data.Came[i]  = true;
    }
    if (Short && FAULT_WATCH_Data.Hk.Payload.ShortPackets++ == 0)
    {
        CFE_EVS_SendEvent(FAULT_WATCH_SHORT_ERR_EID, CFE_EVS_EventType_ERROR, "FAULT_WATCH: Packet 0x%X is shorter than the table says: rebuild the table",
                          (unsigned int)CFE_SB_MsgIdToValue(MsgId));
    }
}

/* One step: judge the newest readings. */
static void FAULT_WATCH_Step(void)
{
    FAULT_WATCH_HkTlm_Payload_t *Hk = &FAULT_WATCH_Data.Hk.Payload;
    watch_t                     *W  = &FAULT_WATCH_Data.Saved.Watch;
    float                        Now[FAULT_WATCH_MAX_READINGS];
    watch_event_t                Event;
    uint32                       i;
    int32                        Gone = -1;
    uint8                        Phase;
    bool                         Wrong;

    if (!FAULT_WATCH_Data.HasTable)
    {
        return;
    }
    for (i = 0; i < FAULT_WATCH_MAX_READINGS; i++)
    {
        Now[i] = FAULT_WATCH_Data.Value[i];
        if (FAULT_WATCH_Data.Readings.Reading[i].Type == FAULT_WATCH_EMPTY)
        {
            continue;
        }
        if (!FAULT_WATCH_Data.Came[i] && !W->copy[0].s.seen)
        {
            return; /* it can't learn before every packet has come once */
        }
        if (!FAULT_WATCH_Data.Came[i] || FAULT_WATCH_Data.Age[i] >= FAULT_WATCH_STALE)
        {
            Now[i] = NAN; /* it is held at its last value */
            if (Gone < 0 && !W->copy[0].s.left_out[i])
            {
                Gone = (int32)i;
            }
        }
        if (FAULT_WATCH_Data.Age[i] < 65535)
        {
            FAULT_WATCH_Data.Age[i]++;
        }
    }

    Wrong = watch_step(W, Now, &Event) != 0;
    FAULT_WATCH_Save();
    if (Gone >= 0) /* one packet stopped, and what the others are judged by is old. If it stays away, they are learned without it */
    {
        Wrong       = true;
        Event.field = (int16)Gone;
        Event.reads = Event.should = W->copy[0].s.last[Gone];
        Event.size                 = 1;
        FAULT_WATCH_Data.Settle    = 3 * WATCH_BLOCK;
    }
    else if (FAULT_WATCH_Data.Settle > 0) /* it is back, but the last blocks still hold old readings */
    {
        FAULT_WATCH_Data.Settle--;
        Wrong = false;
    }

    Hk->Steps++;
    Hk->Relearned = W->relearned;
    Hk->Repaired  = W->repaired;
    Phase         = (uint8)(FAULT_WATCH_LEARNING + W->copy[0].s.phase);
    Hk->Percent   = Phase == FAULT_WATCH_WATCHING ? 100 : (uint8)(100.0f * (float)W->copy[0].s.steps / (float)WATCH_LEARN);
    if (Phase != Hk->Phase)
    {
        CFE_EVS_SendEvent(FAULT_WATCH_PHASE_INF_EID, CFE_EVS_EventType_INFORMATION, "FAULT_WATCH: %s",
                          Phase == FAULT_WATCH_LEARNING    ? "Learning how the readings move together"
                          : Phase == FAULT_WATCH_MEASURING ? "Measuring how far they stray"
                                                           : "Watching");
        Hk->Phase = Phase;
    }

    if (Wrong && Phase != FAULT_WATCH_LEARNING && Event.field >= 0)
    {
        const char *Name  = FAULT_WATCH_Data.Readings.Reading[Event.field].Name;
        uint8       Fault = Gone >= 0 ? FAULT_WATCH_GONE : Event.kind;

        Hk->Fault   = Fault;
        Hk->Reading = (uint8)Event.field;
        Hk->Reads   = Event.reads;
        Hk->Should  = Event.should;
        Hk->Size    = Event.size;
        strncpy(Hk->Name, Name, sizeof(Hk->Name) - 1);
        FAULT_WATCH_Data.Quiet = 0;
        FAULT_WATCH_Data.Wrong = true;
        if (!(FAULT_WATCH_Data.Told[Event.field] & 1 << Fault)) /* say each thing once, until all is well again */
        {
            FAULT_WATCH_Data.Told[Event.field] |= (uint8)(1 << Fault);
            Hk->Faults++;
            if (Fault == FAULT_WATCH_GONE)
            {
                CFE_EVS_SendEvent(FAULT_WATCH_FAULT_EID, CFE_EVS_EventType_ERROR, "FAULT_WATCH: %s stopped coming, with the rest of packet 0x%X. It last read %g", Name,
                                  (unsigned int)CFE_SB_MsgIdToValue(FAULT_WATCH_Data.Readings.Reading[Event.field].MsgId), (double)Event.reads);
                return;
            }
            CFE_EVS_SendEvent(FAULT_WATCH_FAULT_EID, CFE_EVS_EventType_ERROR, "FAULT_WATCH: %s %s: reads %g, %s %g", Name, FAULT_WATCH_What[Fault], (double)Event.reads,
                              Fault == FAULT_WATCH_OFF ? "should be near" : Fault == FAULT_WATCH_NOISY ? "on average" : "was", (double)Event.should);
        }
    }
    else if (FAULT_WATCH_Data.Wrong && (++FAULT_WATCH_Data.Quiet >= 2 * WATCH_BLOCK || Phase == FAULT_WATCH_LEARNING))
    {
        CFE_EVS_SendEvent(FAULT_WATCH_CLEAR_EID, CFE_EVS_EventType_INFORMATION, "FAULT_WATCH: %s",
                          Phase == FAULT_WATCH_LEARNING ? "It stayed that way, so it learns how the satellite is now" : "Every reading fits again");
        memset(FAULT_WATCH_Data.Told, 0, sizeof(FAULT_WATCH_Data.Told));
        FAULT_WATCH_Data.Wrong = false;
        Hk->Fault              = FAULT_WATCH_FINE;
        Hk->Reading            = 255;
        Hk->Name[0]            = 0;
    }
}

static bool FAULT_WATCH_LengthOk(const CFE_SB_Buffer_t *Buffer, size_t Expected)
{
    CFE_MSG_Size_t Size = 0;

    CFE_MSG_GetSize(&Buffer->Msg, &Size);
    if (Size == Expected)
    {
        return true;
    }
    FAULT_WATCH_Data.Hk.Payload.CommandErrorCounter++;
    CFE_EVS_SendEvent(FAULT_WATCH_LEN_ERR_EID, CFE_EVS_EventType_ERROR, "FAULT_WATCH: Command of %u bytes, not %u", (unsigned int)Size, (unsigned int)Expected);
    return false;
}

static void FAULT_WATCH_Command(const CFE_SB_Buffer_t *Buffer)
{
    FAULT_WATCH_HkTlm_Payload_t *Hk   = &FAULT_WATCH_Data.Hk.Payload;
    CFE_MSG_FcnCode_t            Code = 0;
    FAULT_WATCH_IgnoreCmd_t      Ignore;

    CFE_MSG_GetFcnCode(&Buffer->Msg, &Code);
    if (Code > FAULT_WATCH_IGNORE_CC)
    {
        Hk->CommandErrorCounter++;
        CFE_EVS_SendEvent(FAULT_WATCH_CC_ERR_EID, CFE_EVS_EventType_ERROR, "FAULT_WATCH: There is no command %u", (unsigned int)Code);
        return;
    }
    if (!FAULT_WATCH_LengthOk(Buffer, Code == FAULT_WATCH_IGNORE_CC ? sizeof(FAULT_WATCH_IgnoreCmd_t) : sizeof(FAULT_WATCH_NoArgsCmd_t)))
    {
        return;
    }
    switch (Code)
    {
        case FAULT_WATCH_NOOP_CC:
            Hk->CommandCounter++;
            CFE_EVS_SendEvent(FAULT_WATCH_NOOP_INF_EID, CFE_EVS_EventType_INFORMATION, "FAULT_WATCH: No-op command");
            break;

        case FAULT_WATCH_RESET_COUNTERS_CC:
            Hk->CommandCounter = Hk->CommandErrorCounter = 0;
            Hk->Faults                                  = 0;
            Hk->ShortPackets                            = 0;
            CFE_EVS_SendEvent(FAULT_WATCH_RESET_INF_EID, CFE_EVS_EventType_INFORMATION, "FAULT_WATCH: Counters reset");
            break;

        case FAULT_WATCH_RELEARN_CC:
            Hk->CommandCounter++;
            FAULT_WATCH_Forget();
            CFE_EVS_SendEvent(FAULT_WATCH_RELEARN_INF_EID, CFE_EVS_EventType_INFORMATION, "FAULT_WATCH: Forgot everything and learns again");
            break;

        default:
            memcpy(&Ignore, Buffer, sizeof(Ignore));
            if (Ignore.Payload.Reading >= FAULT_WATCH_MAX_READINGS)
            {
                Hk->CommandErrorCounter++;
                CFE_EVS_SendEvent(FAULT_WATCH_IGNORE_ERR_EID, CFE_EVS_EventType_ERROR, "FAULT_WATCH: There is no reading %u", (unsigned int)Ignore.Payload.Reading);
                break;
            }
            Hk->CommandCounter++;
            watch_ignore(&FAULT_WATCH_Data.Saved.Watch, Ignore.Payload.Reading, Ignore.Payload.Ignore);
            FAULT_WATCH_Save();
            CFE_EVS_SendEvent(FAULT_WATCH_IGNORE_INF_EID, CFE_EVS_EventType_INFORMATION, "FAULT_WATCH: %s %s", Ignore.Payload.Ignore ? "Leaves out" : "Takes back in",
                              FAULT_WATCH_Data.Readings.Reading[Ignore.Payload.Reading].Name);
            break;
    }
}

static void FAULT_WATCH_Receive(const CFE_SB_Buffer_t *Buffer)
{
    CFE_SB_MsgId_t MsgId = CFE_SB_INVALID_MSG_ID;

    CFE_MSG_GetMsgId(&Buffer->Msg, &MsgId);
    if (CFE_SB_MsgId_Equal(MsgId, CFE_SB_ValueToMsgId(FAULT_WATCH_WAKEUP_MID)))
    {
        if (++FAULT_WATCH_Data.Wakeups >= FAULT_WATCH_WAKEUPS)
        {
            FAULT_WATCH_Data.Wakeups = 0;
            FAULT_WATCH_Step();
        }
    }
    else if (CFE_SB_MsgId_Equal(MsgId, CFE_SB_ValueToMsgId(FAULT_WATCH_SEND_HK_MID)))
    {
        CFE_SB_TimeStampMsg(CFE_MSG_PTR(FAULT_WATCH_Data.Hk.TelemetryHeader));
        CFE_SB_TransmitMsg(CFE_MSG_PTR(FAULT_WATCH_Data.Hk.TelemetryHeader), true);
        FAULT_WATCH_ManageTable();
    }
    else if (CFE_SB_MsgId_Equal(MsgId, CFE_SB_ValueToMsgId(FAULT_WATCH_CMD_MID)))
    {
        FAULT_WATCH_Command(Buffer);
    }
    else
    {
        FAULT_WATCH_Take(Buffer, MsgId);
    }
}

static CFE_Status_t FAULT_WATCH_Init(void)
{
    const CFE_SB_MsgId_t Commands[] = {CFE_SB_MSGID_WRAP_VALUE(FAULT_WATCH_CMD_MID), CFE_SB_MSGID_WRAP_VALUE(FAULT_WATCH_SEND_HK_MID),
                                       CFE_SB_MSGID_WRAP_VALUE(FAULT_WATCH_WAKEUP_MID)};
    CFE_Status_t Status;
    uint32       i;

    memset(&FAULT_WATCH_Data, 0, sizeof(FAULT_WATCH_Data));
    FAULT_WATCH_Data.RunStatus          = CFE_ES_RunStatus_APP_RUN;
    FAULT_WATCH_Data.Hk.Payload.Reading = 255;

    Status = CFE_EVS_Register(NULL, 0, CFE_EVS_EventFilter_BINARY);
    if (Status != CFE_SUCCESS)
    {
        CFE_ES_WriteToSysLog("FAULT_WATCH: Can't register for events, RC = 0x%08lX\n", (unsigned long)Status);
        return Status;
    }
    CFE_MSG_Init(CFE_MSG_PTR(FAULT_WATCH_Data.Hk.TelemetryHeader), CFE_SB_ValueToMsgId(FAULT_WATCH_HK_TLM_MID), sizeof(FAULT_WATCH_Data.Hk));

    Status = CFE_SB_CreatePipe(&FAULT_WATCH_Data.Pipe, FAULT_WATCH_PIPE_DEPTH, "FAULT_WATCH_PIPE");
    for (i = 0; Status == CFE_SUCCESS && i < sizeof(Commands) / sizeof(Commands[0]); i++)
    {
        Status = CFE_SB_Subscribe(Commands[i], FAULT_WATCH_Data.Pipe);
    }
    if (Status == CFE_SUCCESS)
    {
        Status = CFE_TBL_Register(&FAULT_WATCH_Data.Table, "Readings", sizeof(FAULT_WATCH_Table_t), CFE_TBL_OPT_DEFAULT, FAULT_WATCH_ValidateTable);
        Status = Status == CFE_TBL_INFO_RECOVERED_TBL ? CFE_SUCCESS : Status;
    }
    if (Status != CFE_SUCCESS)
    {
        FAULT_WATCH_Error(FAULT_WATCH_INIT_ERR_EID, "Can't start", Status);
        return Status;
    }

    /* What it learned before a processor reset. Without a data store it still works, and learns again after each reset. */
    Status                  = CFE_ES_RegisterCDS(&FAULT_WATCH_Data.Cds, sizeof(FAULT_WATCH_Data.Saved), "Learned");
    FAULT_WATCH_Data.HasCds = Status == CFE_SUCCESS || Status == CFE_ES_CDS_ALREADY_EXISTS;
    if (Status == CFE_ES_CDS_ALREADY_EXISTS && CFE_ES_RestoreFromCDS(&FAULT_WATCH_Data.Saved, FAULT_WATCH_Data.Cds) != CFE_SUCCESS)
    {
        memset(&FAULT_WATCH_Data.Saved, 0, sizeof(FAULT_WATCH_Data.Saved));
    }
    if (!FAULT_WATCH_Data.HasCds)
    {
        FAULT_WATCH_Error(FAULT_WATCH_INIT_ERR_EID, "No Critical Data Store, so it learns again after a reset", Status);
    }

    Status = CFE_TBL_Load(FAULT_WATCH_Data.Table, CFE_TBL_SRC_FILE, FAULT_WATCH_TABLE_FILE);
    if (Status < CFE_SUCCESS)
    {
        FAULT_WATCH_Error(FAULT_WATCH_TABLE_ERR_EID, "Can't load " FAULT_WATCH_TABLE_FILE ", so it waits for a table", Status);
    }
    CFE_EVS_SendEvent(FAULT_WATCH_INIT_INF_EID, CFE_EVS_EventType_INFORMATION, "FAULT_WATCH: Started");
    FAULT_WATCH_ManageTable();
    return CFE_SUCCESS;
}

void FAULT_WATCH_Main(void)
{
    CFE_SB_Buffer_t *Buffer;
    CFE_Status_t     Status;

    CFE_ES_PerfLogEntry(FAULT_WATCH_PERF_ID);
    if (FAULT_WATCH_Init() != CFE_SUCCESS)
    {
        FAULT_WATCH_Data.RunStatus = CFE_ES_RunStatus_APP_ERROR;
    }
    while (CFE_ES_RunLoop(&FAULT_WATCH_Data.RunStatus))
    {
        CFE_ES_PerfLogExit(FAULT_WATCH_PERF_ID);
        Status = CFE_SB_ReceiveBuffer(&Buffer, FAULT_WATCH_Data.Pipe, CFE_SB_PEND_FOREVER);
        CFE_ES_PerfLogEntry(FAULT_WATCH_PERF_ID);
        if (Status == CFE_SUCCESS)
        {
            FAULT_WATCH_Receive(Buffer);
        }
        else
        {
            FAULT_WATCH_Error(FAULT_WATCH_PIPE_ERR_EID, "Can't read its pipe, so it stops", Status);
            FAULT_WATCH_Data.RunStatus = CFE_ES_RunStatus_APP_ERROR;
        }
    }
    CFE_ES_PerfLogExit(FAULT_WATCH_PERF_ID);
    CFE_ES_ExitApp(FAULT_WATCH_Data.RunStatus);
}
