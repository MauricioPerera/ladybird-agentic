/*
 * Copyright (c) 2026-present, BareUI & Ladybird Contributors.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <LibMain/Main.h>
#include <UI/BareUI/Bridge.h>

ErrorOr<int> ladybird_main(Main::Arguments arguments)
{
    AK::set_rich_debug_enabled(true);
    return Ladybird::run_bareui_browser(arguments);
}
