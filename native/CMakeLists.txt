# FPV Receiver (web): fpvDROID's native/dsp + native/radio + wifi-sdr (+ devourer) as WebAssembly, the adapter reached
# over WebUSB through libusb's Emscripten backend, with this project's additions (fpv_web.cpp, audio_sc.cpp).
# Taken from fpvDROID's web/CMakeLists.txt. Configure with emcmake: scripts/build.sh.
cmake_minimum_required(VERSION 3.21)
project(fpv_receiver_web C CXX)
if(NOT EMSCRIPTEN)
  message(FATAL_ERROR "configure with emcmake (scripts/build.sh)")
endif()
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
# JSPI (blocking libusb calls wait on WebUSB promises) needs wasm exceptions; -pthread: libusb's event loop and
# the radio's threads use shared memory, so the page must be cross-origin isolated (COOP/COEP).
set(KP_EXC -fwasm-exceptions -pthread)
add_compile_options(${KP_EXC} -msimd128)

set(FPVDROID_DIR "" CACHE PATH "fpvDROID checkout (scripts/bootstrap.sh)")
set(ROOT ${FPVDROID_DIR})
set(FPVDROID_ROOT ${ROOT})

# wifi-sdr's on-chip programs, assembled beforehand (no MIPS binutils needed)
option(FPV_PREBUILT_FW "Use the prebuilt on-chip programs (fw-prebuilt/)" ON)
if(FPV_PREBUILT_FW)
  set(_shim ${CMAKE_CURRENT_SOURCE_DIR}/mips-shim)
  set(MIPS_AS ${_shim}/mipsel-as CACHE FILEPATH "" FORCE)
  set(MIPS_LD ${_shim}/mipsel-ld CACHE FILEPATH "" FORCE)
  set(MIPS_OBJCOPY ${_shim}/mipsel-objcopy CACHE FILEPATH "" FORCE)
endif()

include(${ROOT}/native/cmake/patches.cmake)  # fpvDROID's wifi-sdr + devourer patches
add_subdirectory(${ROOT}/third_party/wifi-sdr wifi-sdr EXCLUDE_FROM_ALL)
# the stream's bulk-IN reads queued from JavaScript (wifi-sdr bulkin_js.h; site/worker.js wsdrBulkStart/Stop)
target_compile_definitions(wsdrcore PRIVATE WSDR_JS_BULKIN)

add_library(fpvdroid_dsp STATIC ${ROOT}/native/dsp/video.cpp ${ROOT}/native/dsp/acquire.cpp
            ${ROOT}/native/dsp/burst_lock.cpp ${ROOT}/native/dsp/carrier_span.cpp ${ROOT}/native/dsp/channel_filter.cpp
            ${ROOT}/native/dsp/dc_restore.cpp
            ${ROOT}/native/dsp/deinterlace.cpp ${ROOT}/native/dsp/filter_colour.cpp
            ${ROOT}/native/dsp/demod.cpp ${ROOT}/native/dsp/field_rhythm.cpp ${ROOT}/native/dsp/fold.cpp
            ${ROOT}/native/dsp/line_draw.cpp ${ROOT}/native/dsp/line_hold.cpp ${ROOT}/native/dsp/line_separator.cpp
            ${ROOT}/native/dsp/picture_filters.cpp ${ROOT}/native/dsp/spectrum.cpp
            ${ROOT}/native/dsp/step_grid.cpp ${ROOT}/native/dsp/digital.cpp ${ROOT}/native/dsp/wifi.cpp
            ${ROOT}/native/dsp/sync_levels.cpp ${ROOT}/native/dsp/vert_sync.cpp ${ROOT}/native/dsp/log.cpp)
target_include_directories(fpvdroid_dsp PUBLIC ${ROOT}/native/dsp)
target_compile_options(fpvdroid_dsp PRIVATE -O3 -ffast-math)
# HDZero's decoder: built in, as the radio has it, though the page never asks for an HDZero watch (40 MS/s)
add_library(hdz_dsp STATIC ${ROOT}/native/dsp/hdz/tables.cpp ${ROOT}/native/dsp/hdz/blocks.cpp
            ${ROOT}/native/dsp/hdz/resample.cpp ${ROOT}/native/dsp/hdz/fft.cpp ${ROOT}/native/dsp/hdz/frontend.cpp
            ${ROOT}/native/dsp/hdz/channel.cpp ${ROOT}/native/dsp/hdz/datalink.cpp ${ROOT}/native/dsp/hdz/hdz.cpp
            ${ROOT}/native/dsp/hdz/select.cpp ${ROOT}/native/dsp/hdz/prefix.cpp ${ROOT}/native/dsp/hdz/doubt.cpp
            ${ROOT}/native/dsp/hdz/frames.cpp ${ROOT}/native/dsp/hdz/skip_count.cpp)
target_include_directories(hdz_dsp PUBLIC ${ROOT}/native/dsp/hdz)
target_compile_options(hdz_dsp PRIVATE -O3 -ffast-math)

set(LIBUSB_PREFIX "" CACHE PATH "where fpvDROID's web/libusb installed libusb-1.0.a")
add_executable(fpvreceiver fpv_web.cpp audio_sc.cpp ${ROOT}/web/usb_abort.cpp
  ${ROOT}/native/radio/radio.cpp ${ROOT}/native/radio/radio_hdz.cpp ${ROOT}/native/radio/radio_status.cpp
  ${ROOT}/native/radio/radio_watch.cpp ${ROOT}/native/radio/analog_gain.cpp
  ${ROOT}/native/radio/blind_spot_repair.cpp ${ROOT}/native/radio/combine.cpp
  ${ROOT}/native/radio/fallback_policy.cpp
  ${ROOT}/native/radio/frame_gate.cpp ${ROOT}/native/radio/gain_control.cpp ${ROOT}/native/radio/pilots.cpp
  ${ROOT}/native/radio/recording.cpp ${ROOT}/native/radio/scan.cpp
  ${ROOT}/native/radio/steps.cpp ${ROOT}/native/radio/sweep.cpp ${ROOT}/native/radio/thread_placement.cpp
  ${ROOT}/native/radio/hdz_scan.cpp ${ROOT}/native/radio/hdz_watch.cpp ${ROOT}/native/radio/osd_draw.cpp)
target_include_directories(fpvreceiver PRIVATE ${ROOT}/native/radio ${CMAKE_CURRENT_SOURCE_DIR})
target_compile_options(fpvreceiver PRIVATE -O2 -Wall)
target_link_libraries(fpvreceiver fpvdroid_dsp hdz_dsp wsdrcore)
target_link_directories(fpvreceiver PRIVATE ${LIBUSB_PREFIX}/lib)
# A fixed heap, a thread pool (the radio starts ~6, the audio thread 1, the status and command threads 2, and up to
# 6 more for HDZero), 1 MB stacks.
target_link_options(fpvreceiver PRIVATE ${KP_EXC} -sJSPI -lembind -sENVIRONMENT=web,worker -sMODULARIZE -sEXPORT_ES6
  -sINITIAL_MEMORY=512MB -sSTACK_SIZE=1MB -sDEFAULT_PTHREAD_STACK_SIZE=1MB -sPTHREAD_POOL_SIZE=20
  -sEXPORT_NAME=createFpvReceiver
  -Wl,--wrap=libusb_cancel_transfer -Wl,--wrap=libusb_submit_transfer
  -sEXPORTED_FUNCTIONS=_kp_init,_kp_cmd,_kp_frame_ack,_malloc,_free
  -sEXPORTED_RUNTIME_METHODS=stringToNewUTF8,HEAPU8,HEAP32,HEAPF32)
set_target_properties(fpvreceiver PROPERTIES SUFFIX ".js")
