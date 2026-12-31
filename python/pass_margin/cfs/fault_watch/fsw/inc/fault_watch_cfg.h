/* What a mission may change in Fault Watch. pass-margin onboard --cfs sets how many readings there are. */
#ifndef FAULT_WATCH_CFG_H
#define FAULT_WATCH_CFG_H

#define FAULT_WATCH_MAX_READINGS 2 /* rows in the table. Memory grows with their square */

#ifndef FAULT_WATCH_WAKEUPS
#define FAULT_WATCH_WAKEUPS 60 /* wakeups in a step. With a wakeup each second, a step is a minute */
#endif
#ifndef FAULT_WATCH_STALE
#define FAULT_WATCH_STALE 5 /* steps without its packet before a reading counts as gone */
#endif
#ifndef WATCH_LEARN
#define WATCH_LEARN 10080u /* steps to learn for, and then as many to set its limits: a week each, at one a minute */
#endif

/* Topic IDs, free in the open cFS 7 bundle. Change them if your mission uses these numbers. */
#define FAULT_WATCH_CMD_TOPICID     0xD0
#define FAULT_WATCH_SEND_HK_TOPICID 0xD1
#define FAULT_WATCH_WAKEUP_TOPICID  0xD2
#define FAULT_WATCH_HK_TLM_TOPICID  0xD0

#define FAULT_WATCH_PERF_ID    97
#define FAULT_WATCH_PIPE_DEPTH 32
#define FAULT_WATCH_TABLE_FILE "/cf/fault_watch_tbl.tbl"

#endif
