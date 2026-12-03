cmake_minimum_required(VERSION 3.22.1)
project(opapi_node_bridge CXX)

# nodejs-mobile ships no Maven artifact (see android/CATALOG.md), so app/build.gradle.kts
# downloads the prebuilt release and stages it, then passes its location here as
#   -DLIBNODE_DIR=<app>/build/libnode
# Layout produced by the fetchLibnode task:
#   <LIBNODE_DIR>/jniLibs/<abi>/libnode.so
#   <LIBNODE_DIR>/include/node/*.h
if(NOT DEFINED LIBNODE_DIR)
    message(FATAL_ERROR "LIBNODE_DIR is not defined — it must be passed by app/build.gradle.kts")
endif()

set(LIBNODE_INCLUDE_DIR "${LIBNODE_DIR}/include")
set(LIBNODE_LIBRARY "${LIBNODE_DIR}/jniLibs/${ANDROID_ABI}/libnode.so")

if(NOT EXISTS "${LIBNODE_LIBRARY}")
    message(FATAL_ERROR
        "libnode.so for ABI '${ANDROID_ABI}' not found at ${LIBNODE_LIBRARY}. "
        "Run the fetchLibnode Gradle task, or exclude this ABI with -Popapi.abis=.")
endif()

include_directories("${LIBNODE_INCLUDE_DIR}/node")

# Prebuilt Node runtime, imported exactly like the official nodejs-mobile Android sample.
add_library(libnode SHARED IMPORTED)
set_target_properties(libnode PROPERTIES
    IMPORTED_LOCATION "${LIBNODE_LIBRARY}")

add_library(opapi_node_bridge SHARED node_jni.cpp)

find_library(log-lib log)

# android + log are the NDK libraries libnode expects; libnode is the embedded runtime.
target_link_libraries(opapi_node_bridge libnode ${log-lib} android)
