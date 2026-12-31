project(CFE_FAULT_WATCH C)

add_cfe_app(fault_watch fsw/src/fault_watch.c)
target_include_directories(fault_watch PUBLIC fsw/inc)
if (UNIX)
  target_link_libraries(fault_watch m)
endif()
# The apps whose packets are in the table, so that it finds their headers
set(PACKET_APPS)
foreach(APP ${PACKET_APPS})
  target_include_directories(fault_watch PUBLIC $<$<TARGET_EXISTS:${APP}>:$<TARGET_PROPERTY:${APP},INTERFACE_INCLUDE_DIRECTORIES>>)
endforeach()
add_cfe_tables(fault_watch fsw/tables/fault_watch_tbl.c)
