/* Which readings Fault Watch watches. pass-margin onboard --cfs fills it in from your message headers.
 * By hand: a row is FAULT_WATCH_ROW(message ID, packet, member, UINT or INT or FLOAT, name),
 * and FAULT_WATCH_MAX_READINGS in fault_watch_cfg.h must be the number of rows. */
#include "cfe_tbl_filedef.h"
#include "fault_watch_tbl.h"
/* headers */
/* end of headers */

FAULT_WATCH_Table_t Readings = {{
    /* rows */
    /* end of rows */
    {CFE_SB_MSGID_RESERVED, 0, 0, FAULT_WATCH_EMPTY, ""},
}};

CFE_TBL_FILEDEF(Readings, FAULT_WATCH.Readings, Readings to watch, fault_watch_tbl.tbl)
