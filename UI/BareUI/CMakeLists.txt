set(CMAKE_AUTOMOC OFF)
set(CMAKE_AUTORCC OFF)
set(CMAKE_AUTOUIC OFF)

set(BAREUI_RUST_MANIFEST "${CMAKE_CURRENT_SOURCE_DIR}/Rust/Cargo.toml")
if (WIN32)
    set(BAREUI_RUST_LIB "${CMAKE_CURRENT_SOURCE_DIR}/Rust/target/release/bareui_ladybird_ui.lib")
else()
    set(BAREUI_RUST_LIB "${CMAKE_CURRENT_SOURCE_DIR}/Rust/target/release/libbareui_ladybird_ui.a")
endif()

add_custom_command(
    OUTPUT "${BAREUI_RUST_LIB}"
    COMMAND "${RUST_CARGO}" build --release --manifest-path "${BAREUI_RUST_MANIFEST}"
    DEPENDS
        "${CMAKE_CURRENT_SOURCE_DIR}/Rust/Cargo.toml"
        "${CMAKE_CURRENT_SOURCE_DIR}/Rust/src/lib.rs"
        "${CMAKE_CURRENT_SOURCE_DIR}/Rust/src/app.rs"
        "${CMAKE_CURRENT_SOURCE_DIR}/Rust/src/ffi.rs"
    COMMENT "Building native BareUI Rust static library for LadybirdBareUI"
    VERBATIM
)

add_custom_target(bareui_ladybird_ui_build DEPENDS "${BAREUI_RUST_LIB}")

add_library(bareui_ladybird_ui STATIC IMPORTED GLOBAL)
set_target_properties(bareui_ladybird_ui PROPERTIES
    IMPORTED_LOCATION "${BAREUI_RUST_LIB}"
)
add_dependencies(bareui_ladybird_ui bareui_ladybird_ui_build)

add_executable(ladybird-bareui
    Bridge.cpp
    main.cpp
)
set_target_properties(ladybird-bareui PROPERTIES
    OUTPUT_NAME "LadybirdBareUI"
)

target_include_directories(ladybird-bareui PRIVATE
    "${LADYBIRD_SOURCE_DIR}"
    "${LADYBIRD_SOURCE_DIR}/Services"
    "${CMAKE_BINARY_DIR}"
    "${CMAKE_BINARY_DIR}/Services"
    "${CMAKE_CURRENT_SOURCE_DIR}/Rust/include"
)

set(BAREUI_LADYBIRD_LIBS
    bareui_ladybird_ui
    AK
    LibCore
    LibFileSystem
    LibGfx
    LibIPC
    LibMain
    LibThreading
    LibWebView
    LibURL
    LibWakeLock
    LibGamepad
    LibDevTools
    LibMCP
    hubipc
    OpenSSL::Crypto
    OpenSSL::SSL
)

if (LINUX OR APPLE)
    target_compile_definitions(ladybird-bareui PRIVATE LADYBIRD_HUB_IN_OWN_PROCESS)
else()
    list(APPEND BAREUI_LADYBIRD_LIBS hubservice)
endif()

target_link_libraries(ladybird-bareui PRIVATE ${BAREUI_LADYBIRD_LIBS})

if (WIN32)
    target_link_libraries(ladybird-bareui PRIVATE
        user32
        gdi32
        shell32
        ole32
        oleaut32
        dwmapi
        uxtheme
        imm32
        shcore
        advapi32
        ntdll
        bcrypt
        userenv
        ws2_32
        propsys
        comctl32
        comdlg32
        runtimeobject
        kernel32
    )
    ladybird_windows_bin(ladybird-bareui)
endif()
