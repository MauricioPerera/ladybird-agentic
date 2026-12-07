/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/JsonObject.h>
#include <AK/Optional.h>
#include <AK/String.h>
#include <LibURL/URL.h>
#include <LibWebView/Export.h>

namespace WebView {

struct WEBVIEW_API MCPAgentPermission {
    String mode { "read_only"_string };
    bool documents { false };
    bool events { false };
};

WEBVIEW_API ErrorOr<JsonObject> read_mcp_agent_permissions(ByteString const& path);
WEBVIEW_API MCPAgentPermission mcp_agent_permission(JsonObject const&, StringView container, URL::URL const&);
WEBVIEW_API bool mcp_agent_read_tool(StringView);
WEBVIEW_API bool mcp_agent_navigation_tool(StringView);

}
