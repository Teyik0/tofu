cmake_minimum_required(VERSION 3.20)
project(TofuLibtorrent LANGUAGES C CXX)

if(NOT EXISTS "${LIBTORRENT_SOURCE_DIR}/include/libtorrent/version.hpp")
  message(FATAL_ERROR "Run bun scripts/build-libtorrent.ts to prepare the pinned upstream sources")
endif()
if(NOT EXISTS "${NODE_INCLUDE_DIR}/node_api.h")
  message(FATAL_ERROR "Node-API headers are missing")
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(Boost_USE_STATIC_LIBS ON)
set(OPENSSL_USE_STATIC_LIBS ON)
set(webtorrent ON CACHE BOOL "" FORCE)
set(build_tests OFF CACHE BOOL "" FORCE)
set(build_examples OFF CACHE BOOL "" FORCE)
set(build_tools OFF CACHE BOOL "" FORCE)
set(python-bindings OFF CACHE BOOL "" FORCE)
set(NO_MEDIA ON CACHE BOOL "" FORCE)
set(NO_WEBSOCKET ON CACHE BOOL "" FORCE)
set(NO_EXAMPLES ON CACHE BOOL "" FORCE)
set(NO_TESTS ON CACHE BOOL "" FORCE)
if(MSVC)
  set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
  set(static_runtime ON CACHE BOOL "" FORCE)
  set(OPENSSL_MSVC_STATIC_RT ON)
endif()

add_subdirectory("${LIBTORRENT_SOURCE_DIR}" libtorrent EXCLUDE_FROM_ALL)
find_package(Boost REQUIRED COMPONENTS json)
find_package(OpenSSL REQUIRED)
file(WRITE "${CMAKE_BINARY_DIR}/dependencies.json"
  "{\"boost\":\"${Boost_VERSION}\",\"openssl\":\"${OPENSSL_VERSION}\"}\n")
add_library(tofu-libtorrent MODULE binding.cc)
target_include_directories(tofu-libtorrent PRIVATE "${NODE_INCLUDE_DIR}")
target_compile_definitions(tofu-libtorrent PRIVATE NAPI_VERSION=8)
target_link_libraries(tofu-libtorrent PRIVATE torrent-rasterbar Boost::json)
set_target_properties(tofu-libtorrent PROPERTIES PREFIX "" SUFFIX ".node")
if(APPLE)
  target_link_options(tofu-libtorrent PRIVATE
    "-undefined" "dynamic_lookup"
    "LINKER:-exported_symbol,_napi_register_module_v1"
    "LINKER:-exported_symbol,_node_api_module_get_api_version_v1")
elseif(WIN32)
  target_sources(tofu-libtorrent PRIVATE windows-delay-load.cc)
  target_link_options(tofu-libtorrent PRIVATE "/DELAYLOAD:node.exe")
  # node.lib also exports OpenSSL, but the host is Bun: static OpenSSL must resolve first.
  target_link_libraries(tofu-libtorrent PRIVATE
    OpenSSL::SSL OpenSSL::Crypto "${NODE_LIBRARY}" delayimp)
else()
  target_link_options(tofu-libtorrent PRIVATE
    "LINKER:--version-script=${CMAKE_CURRENT_SOURCE_DIR}/exports.map"
    "LINKER:--exclude-libs,ALL")
endif()
