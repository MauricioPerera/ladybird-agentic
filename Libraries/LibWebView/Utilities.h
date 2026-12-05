/*
 * Copyright (c) 2022, Andreas Kling <andreas@ladybird.org>
 * Copyright (c) 2023, Andrew Kaster <akaster@serenityos.org>
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/ByteString.h>
#include <AK/Error.h>
#include <AK/NonnullRefPtr.h>
#include <AK/RefCounted.h>
#include <AK/String.h>
#include <AK/Types.h>
#include <AK/Vector.h>
#include <LibIPC/File.h>
#include <LibWebCommon/Forward.h>
#include <LibWebCommon/WebView/Utilities.h>
#include <LibWebView/Forward.h>
#include <LibWebView/LocalFileRoot.h>

namespace WebView {

WEBVIEW_API ErrorOr<Web::HTML::SelectedFile> create_selected_file(ByteString const&);

struct OpenedLocalFile {
    IPC::File file;
    ByteString canonical_path;
    Optional<LocalFileRoot> exact_file_root {};
    bool canonical_path_is_handle_derived { true };
};

class WEBVIEW_API MCPUploadFile final : public RefCounted<MCPUploadFile> {
public:
    static NonnullRefPtr<MCPUploadFile> create(IPC::File, ByteString canonical_path);
    ~MCPUploadFile() = default;

    ByteString const& canonical_path() const { return m_canonical_path; }
    bool is_available() const { return m_file.fd() >= 0; }
    ErrorOr<IPC::File> take_file();

private:
    MCPUploadFile(IPC::File, ByteString canonical_path);

    IPC::File m_file;
    ByteString m_canonical_path;
};

// Opens a local file a renderer asked for, read-only, if one of the roots covers it once its symbolic links are
// resolved. Anything but a regular file or a directory is refused, as Core::File::open_regular_file_or_directory()
// refuses it, and so is a file on devfs on macOS, or a process information or sysfs file on Linux.
WEBVIEW_API ErrorOr<OpenedLocalFile> open_local_file_for_renderer(ByteString const& path, ReadonlySpan<LocalFileRoot>);

// Opens a local file the user chose, wherever it is, as open_local_file_for_renderer() opens one under its roots.
WEBVIEW_API ErrorOr<OpenedLocalFile> open_local_file_the_user_chose(ByteString const& path);

WEBVIEW_API ErrorOr<JsonObject> read_json_file(ByteString const& path);
WEBVIEW_API ErrorOr<void> write_json_file(ByteString const& path, JsonValue const& value);
WEBVIEW_API ErrorOr<ByteString> validate_mcp_upload_path(StringView raw_path, Optional<ByteString> const& allowed_root = {});
WEBVIEW_API ErrorOr<ByteString> resolve_and_validate_upload_path(StringView raw_path, Optional<ByteString> const& allowed_root);
WEBVIEW_API ErrorOr<NonnullRefPtr<MCPUploadFile>> open_and_validate_mcp_upload_file(StringView raw_path, ByteString const& allowed_root);
WEBVIEW_API ErrorOr<void> open_directory_in_system_file_manager(ByteString const& path);

}
