/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/JsonArray.h>
#include <LibCore/File.h>
#include <LibWebView/MCPAgentPermissions.h>

namespace WebView {

ErrorOr<JsonObject> read_mcp_agent_permissions(ByteString const& path)
{
    auto file = TRY(Core::File::open(path, Core::File::OpenMode::Read));
    if (TRY(file->size()) > 1024 * 1024)
        return Error::from_string_literal("Agent permissions file exceeds 1 MiB");
    auto bytes = TRY(file->read_until_eof());
    auto json = TRY(JsonValue::from_string(StringView { bytes.bytes() }));
    if (!json.is_object())
        return Error::from_string_literal("Invalid agent permissions document");
    auto root = json.as_object();
    auto rules = root.get_array("rules"sv);
    if (root.get_u32("version"sv).value_or(0) != 1 || !root.get_u64("revision"sv).has_value() || !rules.has_value() || rules->size() > 512)
        return Error::from_string_literal("Invalid agent permissions version or rules");
    for (auto const& value : rules->values()) {
        if (!value.is_object())
            return Error::from_string_literal("Invalid agent permission rule");
        auto const& rule = value.as_object();
        auto mode = rule.get_string("mode"sv);
        auto path_prefix = rule.get_string("path"sv);
        if (!rule.get_string("container_id"sv).has_value() || !rule.get_string("origin"sv).has_value()
            || !path_prefix.has_value() || !path_prefix->starts_with('/'))
            return Error::from_string_literal("Invalid agent permission scope");
        if (!mode.has_value() || !mode->is_one_of("read_only"sv, "approval"sv, "full"sv, "blocked"sv))
            return Error::from_string_literal("Invalid agent permission mode");
        if (*mode == "full"sv) {
            if (*path_prefix != "/"sv)
                return Error::from_string_literal("Full JavaScript authority requires an origin-wide scope");
            for (auto const& other : rules->values()) {
                if (!other.is_object())
                    return Error::from_string_literal("Invalid agent permission rule");
                auto const& sibling = other.as_object();
                if (sibling.get_string("container_id"sv) == rule.get_string("container_id"sv)
                    && sibling.get_string("origin"sv) == rule.get_string("origin"sv)
                    && sibling.get_string("path"sv) != path_prefix)
                    return Error::from_string_literal("Full origin authority cannot coexist with path restrictions");
            }
        }
    }
    return root;
}

MCPAgentPermission mcp_agent_permission(JsonObject const& root, StringView container, URL::URL const& url)
{
    if (container.starts_with("agent-ephemeral-"sv))
        container = "agent"sv;
    MCPAgentPermission result;
    size_t specificity = 0;
    auto rules = root.get_array("rules"sv);
    if (!rules.has_value())
        return { .mode = "blocked"_string };
    auto origin = url.origin().serialize();
    auto path = url.serialize_path();
    if (root.get_string("control_origin"sv) == origin && (path == "/authorize"sv || path.starts_with("/demo/"sv) || path.starts_with("/ladybird/permissions/"sv) || path.starts_with("/ladybird/document-approval/"sv) || path.starts_with("/ladybird/linkedin/permissions/"sv)))
        return { .mode = "blocked"_string };
    for (auto const& value : rules->values()) {
        auto const& rule = value.as_object();
        if (rule.get_string("container_id"sv) != container || rule.get_string("origin"sv) != origin)
            continue;
        auto prefix = rule.get_string("path"sv).value_or("/"_string);
        if (path != prefix && !(prefix.ends_with('/') ? path.starts_with(prefix) : path.starts_with(MUST(String::formatted("{}/", prefix)))))
            continue;
        if (prefix.bytes().size() < specificity)
            continue;
        specificity = prefix.bytes().size();
        result.mode = rule.get_string("mode"sv).value_or("read_only"_string);
        result.documents = result.mode == "full"sv || rule.get_bool("documents"sv).value_or(false);
        result.events = rule.get_bool("events"sv).value_or(false);
    }
    return result;
}

bool mcp_agent_navigation_tool(StringView tool)
{
    return tool.is_one_of("open_tab"sv, "navigate"sv, "reload"sv, "go_back"sv, "go_forward"sv,
        "close_tab"sv, "switch_tab"sv, "scroll"sv, "wheel"sv, "hover"sv);
}

bool mcp_agent_read_tool(StringView tool)
{
    return tool.is_one_of("list_tabs"sv, "get_active_tab"sv, "list_containers"sv,
        "get_accessibility_tree"sv, "get_dom_tree"sv, "get_page_source"sv, "find_elements"sv,
        "get_page_snapshot"sv, "get_page_markdown"sv, "wait_for"sv, "take_screenshot"sv,
        "list_notifications"sv, "wait_for_notification"sv, "get_console_logs"sv,
        "get_network_requests"sv, "list_network_rules"sv, "list_flows"sv, "get_flow"sv,
        "list_flow_runs"sv, "get_flow_run"sv, "cancel_flow_run"sv, "list_extensions"sv,
        "list_page_tools"sv, "list_tab_artifacts"sv, "list_downloads"sv, "wait_for_download"sv,
        "inspect_site_manifests"sv, "list_skills"sv, "read_skill"sv, "list_credentials"sv,
        "list_upload_files"sv, "get_guest_screen"sv);
}

}
