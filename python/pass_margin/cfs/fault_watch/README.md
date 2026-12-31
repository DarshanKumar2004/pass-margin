# Fault Watch

An app for NASA's [core Flight System](https://github.com/nasa/cFS) that names the sensor that went wrong. It listens to telemetry packets already on the software bus, learns how their readings follow from each other, and sends an event when one stops fitting, stands still or stops coming. Unlike the Limit Checker (LC), it has no limits to set. The two go well together: LC for the limits you know, this for the faults nobody thought of.

## Add it to a mission

1. Build your mission once, then name the packets to watch. This makes `apps/fault_watch` and fills in its table from your own headers. Run it again for each packet.

   ```sh
   pass-margin onboard --cfs EPS_HK_TLM_MID --build build --folder apps
   pass-margin onboard --cfs THERMAL_HK_TLM_MID --build build --folder apps --only Panel Battery
   ```

2. Add `fault_watch` to the app list in `targets.cmake`, and this to `cfe_es_startup.scr`, before the `!`:

   ```
   CFE_APP, fault_watch, FAULT_WATCH_Main, FAULT_WATCH, 50, 16384, 0x0, 0;
   ```

3. In your schedule table, send `FAULT_WATCH_WAKEUP_MID` each second, and `FAULT_WATCH_SEND_HK_MID` as often as you want its telemetry. A table loaded later is taken in with the housekeeping request.

It takes a step each 60 wakeups, learns for a week, sets its own limits for another, then watches. `fsw/inc/fault_watch_cfg.h` has these numbers, and the topic IDs in case your mission uses them already.

## What it says

```
FAULT_WATCH: BIRD_TEMP.Battery does not fit the others: reads 134.188, should be near 84.4973
```

That is event 20, which is the one to act on. Event 21 says when all fits again. Its housekeeping packet holds the same: the phase, what is wrong, which row of the table, what it reads and what it should.

| Command | |
|---|---|
| 0 | No-op |
| 1 | Reset the counters |
| 2 | Forget everything and learn again, after a change to the satellite |
| 3 | Leave reading N out (1) or take it back in (0), so that one broken sensor does not hide the next |

What it learned is kept in the Critical Data Store, so a processor reset does not lose it. A power cycle does.

## What was tested

- `onboard/cfs-trial/run.sh` builds it into cFS 7 on Linux with a made-up satellite, and runs it with the address sanitizer. It named the sensor for a shifted reading and a stuck one, noticed a packet that stopped, and went on watching after a processor reset.
- Its table was filled in and built from the packets of NASA's own LC, CS, HK, SC, FM and CI_LAB apps.
- How often it is right is in the [main README](https://github.com/DarshanKumar2004/pass-margin#find-faults-on-the-satellite-itself).
- It has not run on a flight computer. It has no unit tests in the cFS style yet, and does not use Electronic Data Sheets. It needs the topic IDs of cFE 7.
