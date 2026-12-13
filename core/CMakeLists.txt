# PocketASM emulator core: C++ -> standalone WebAssembly (no JS glue).
#
#   npm run build:core
# or by hand:
#   emcmake cmake -S core -B build/core -G Ninja -DCMAKE_BUILD_TYPE=Release
#   cmake --build build/core
#
# The result is copied to js/core/pocketasm-core.wasm, which is committed, so the app runs without emsdk.
cmake_minimum_required(VERSION 3.20)
project(pocketasm_core CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

if(NOT EMSCRIPTEN)
  message(FATAL_ERROR "Build the core with emscripten: emcmake cmake -S core -B build/core")
endif()

add_executable(pocketasm-core src/cpu.cpp src/machine.cpp src/pit.cpp src/speaker.cpp src/api.cpp)
set_target_properties(pocketasm-core PROPERTIES SUFFIX ".wasm")
target_compile_options(pocketasm-core PRIVATE -O3 -flto -fno-exceptions -fno-rtti -Wall -Wextra -Wno-unused-parameter)
target_link_options(pocketasm-core PRIVATE
  -O3
  -flto
  --no-entry
  -sSTANDALONE_WASM=1
  -sINITIAL_MEMORY=4194304
  -sALLOW_MEMORY_GROWTH=0
  -sSTACK_SIZE=65536
  -sFILESYSTEM=0
  -sERROR_ON_UNDEFINED_SYMBOLS=0
)

set(CORE_OUT ${CMAKE_CURRENT_SOURCE_DIR}/../js/core/pocketasm-core.wasm)
add_custom_command(TARGET pocketasm-core POST_BUILD
  COMMAND ${CMAKE_COMMAND} -E copy $<TARGET_FILE:pocketasm-core> ${CORE_OUT}
  COMMENT "Copying the core to js/core/pocketasm-core.wasm")
