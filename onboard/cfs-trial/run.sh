#!/bin/sh
# Builds Fault Watch and a made-up satellite into a copy of NASA's cFS and shows what it says when things go wrong.
#   git clone --recurse-submodules https://github.com/nasa/cFS && PASS_MARGIN="python3 -m pass_margin.cli" onboard/cfs-trial/run.sh cFS
set -e
HERE=$(cd "$(dirname "$0")" && pwd); CFS=$(cd "$1" && pwd); MORE=${2:-"-DWATCH_LEARN=3000u"}
cd "$CFS"
rm -rf apps/fault_watch apps/bird build-trial trial_defs
cp -r "$HERE/bird" apps/
${PASS_MARGIN:-pass-margin} onboard apps/bird/fsw/bird_msg.h apps/bird/fsw/bird_msgids.h --cfs BIRD_EPS_HK_TLM_MID --folder apps
${PASS_MARGIN:-pass-margin} onboard apps/bird/fsw/bird_msg.h apps/bird/fsw/bird_msgids.h --cfs BIRD_TEMP_HK_TLM_MID --folder apps
ROW=$(grep '^ *FAULT_WATCH_ROW' apps/fault_watch/fsw/tables/fault_watch_tbl.c | grep -n "Payload.Battery," | cut -d: -f1)
cp -rL simple_defs trial_defs
sed -i 's/_SYSTEM i686-linux-gnu/_SYSTEM native/; s/cpu1_APPLIST .*)/cpu1_APPLIST fault_watch bird)/' trial_defs/targets.cmake
echo "add_compile_options($MORE -DFAULT_WATCH_WAKEUPS=1 -DBIRD_START=${START:-9000} -DBIRD_IGNORE=$((ROW - 1)))" >> trial_defs/arch_build_custom.cmake
printf 'CFE_APP, fault_watch, FAULT_WATCH_Main, FAULT_WATCH, 50, 16384, 0x0, 0;\nCFE_APP, bird, BIRD_Main, BIRD, 60, 16384, 0x0, 0;\n!\n' > trial_defs/cpu1_cfe_es_startup.scr
mkdir build-trial; cd build-trial
(cmake -DSIMULATION=native -DMISSIONCONFIG=trial -DCMAKE_BUILD_TYPE=debug -DCMAKE_INSTALL_PREFIX=/exe ../cfe && make -j8 mission-all && make DESTDIR="$PWD" mission-install) > build.log 2>&1 || { grep -m5 error build.log; exit 1; }
cd exe/cpu1
[ "$(id -u)" = 0 ] && chown -R 65534 . && AS="setpriv --reuid 65534 --clear-groups"    # as root, cFS asks for longer queues than Linux allows
$AS timeout "${SECONDS_TO_RUN:-80}" ./core-cpu1 > ../run.log 2>&1 || true
grep -E " FAULT_WATCH|FAULT_WATCH: |BIRD:" ../run.log | cut -c1-220
echo "--- after a processor reset"
$AS timeout 5 ./core-cpu1 -R PR > ../again.log 2>&1 || true
grep -E "FAULT_WATCH: " ../again.log | cut -c1-220
