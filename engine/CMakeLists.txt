cmake_minimum_required(VERSION 3.20)
project(crdt_engine LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

option(ZORV_ENABLE_SANITIZERS "Enable AddressSanitizer and UndefinedBehaviorSanitizer" OFF)
if(ZORV_ENABLE_SANITIZERS)
    if(NOT CMAKE_CXX_COMPILER_ID MATCHES "^(GNU|Clang|AppleClang)$")
        message(FATAL_ERROR "ZORV_ENABLE_SANITIZERS requires GCC or Clang")
    endif()
    add_compile_options(-fsanitize=address,undefined -fno-omit-frame-pointer)
    add_link_options(-fsanitize=address,undefined)
endif()

add_library(crdt_engine STATIC
    src/yata_doc.cpp
    src/binary_codec.cpp
    src/undo_manager.cpp
)

target_include_directories(crdt_engine PUBLIC
    ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_compile_options(crdt_engine PRIVATE
    -O2
    -Wall
    -Wextra
    -Werror
)

enable_testing()

add_executable(fuzz_convergence
    tests/fuzz_convergence.cpp
)

target_link_libraries(fuzz_convergence PRIVATE crdt_engine)

target_compile_options(fuzz_convergence PRIVATE
    -O2
    -Wall
    -Wextra
    -Werror
)

add_test(NAME fuzz_convergence COMMAND fuzz_convergence)

add_executable(map_list_convergence tests/map_list_convergence.cpp)
target_link_libraries(map_list_convergence PRIVATE crdt_engine)
target_compile_options(map_list_convergence PRIVATE -Wall -Wextra -Werror)
add_test(NAME map_list_convergence COMMAND map_list_convergence)
