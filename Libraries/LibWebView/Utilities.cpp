/*
 * Copyright (c) 2022, Andreas Kling <andreas@ladybird.org>
 * Copyright (c) 2023, Andrew Kaster <akaster@serenityos.org>
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/AnyOf.h>
#include <AK/CharacterTypes.h>
#include <AK/JsonObject.h>
#include <AK/JsonValue.h>
#include <AK/LexicalPath.h>
#include <AK/Utf16String.h>
#include <LibCore/Directory.h>
#include <LibCore/File.h>
#include <LibCore/System.h>
#include <LibFileSystem/FileSystem.h>
#include <LibWebCommon/HTML/SelectedFile.h>
#include <LibWebView/Utilities.h>

#if defined(AK_OS_WINDOWS)
#    include <AK/Windows.h>
#endif

#if defined(AK_OS_LINUX)
#    include <linux/magic.h>
#endif

namespace WebView {

#if defined(AK_OS_WINDOWS)
struct OpenedWindowsPath {
    ByteString path;
    LocalFileRoot::FileIdentity file_identity;
};

static ErrorOr<OpenedWindowsPath> opened_windows_path_for_file_handle(int fd)
{
    FILE_ID_INFO file_id_info {};
    if (!GetFileInformationByHandleEx(to_handle(fd), FileIdInfo, &file_id_info, sizeof(file_id_info)))
        return Error::from_windows_error();
    return OpenedWindowsPath {
        TRY(LocalFileRoot::canonical_path_for_open_file(fd)),
        {
            file_id_info.VolumeSerialNumber,
            Array<u8, 16>::from_span({ file_id_info.FileId.Identifier, sizeof(file_id_info.FileId.Identifier) }),
        },
    };
}

static bool path_uses_alternate_data_stream(StringView path)
{
    if (path.starts_with("\\\\?\\UNC\\"sv))
        path = path.substring_view(8);
    else if (path.starts_with("\\\\?\\"sv) || path.starts_with("\\\\.\\"sv))
        path = path.substring_view(4);

    auto first_colon = path.find(':');
    if (!first_colon.has_value())
        return false;
    if (*first_colon != 1 || !is_ascii_alpha(path[0]))
        return true;
    return path.find(':', *first_colon + 1).has_value();
}

static bool opened_path_is_covered_by_root(OpenedWindowsPath const& opened_path, OpenedWindowsPath const& opened_root, LocalFileRoot::Scope scope)
{
    if (opened_path.file_identity.volume_serial_number != opened_root.file_identity.volume_serial_number)
        return false;
    if (opened_path.path == opened_root.path)
        return scope == LocalFileRoot::Scope::Directory || opened_path.file_identity == opened_root.file_identity;
    if (scope == LocalFileRoot::Scope::File)
        return false;
    if (!opened_path.path.starts_with(opened_root.path))
        return false;
    return opened_root.path.ends_with('/') || opened_path.path[opened_root.path.length()] == '/';
}
#endif

ErrorOr<Web::HTML::SelectedFile> create_selected_file(ByteString const& file_path)
{
    // FIXME: Implement the File and Directory Entries API.
    //        https://wicg.github.io/entries-api/
    if (FileSystem::is_directory(file_path))
        return Error::from_string_literal("Only files may currently be selected");

    // https://html.spec.whatwg.org/multipage/input.html#file-upload-state-(type=file):concept-input-file-path
    // Filenames must not contain path components, even in the case that a user has selected an entire directory
    // hierarchy or multiple files with the same name from different directories.
    auto name = Utf16String::from_utf8(LexicalPath::basename(file_path));

    auto file = TRY(Core::File::open(file_path, Core::File::OpenMode::Read));
    return Web::HTML::SelectedFile { move(name), IPC::File::adopt_file(move(file)) };
}

static ErrorOr<OpenedLocalFile> open_local_file(ByteString const& path, Optional<ReadonlySpan<LocalFileRoot>> roots)
{
#if defined(AK_OS_WINDOWS)
    if (roots.has_value() && path_uses_alternate_data_stream(path))
        return Error::from_errno(EACCES);

    auto file = TRY(Core::File::open(path, Core::File::OpenMode::Read));

    // Files and directories are disk handles, while devices and pipes are not.
    if (GetFileType(to_handle(file->fd())) != FILE_TYPE_DISK)
        return Error::from_errno(EACCES);
    auto stat = TRY(file->stat());
    if (!S_ISREG(stat.st_mode) && !S_ISDIR(stat.st_mode))
        return Error::from_errno(EACCES);

    auto final_path = LocalFileRoot::canonical_path_for_open_file(file->fd());
    if (roots.has_value() && final_path.is_error())
        return final_path.release_error();
    bool canonical_path_is_handle_derived = !final_path.is_error();
    auto canonical_path = canonical_path_is_handle_derived
        ? final_path.release_value()
        : LexicalPath::canonicalized_path(path).replace("\\"sv, "/"sv, ReplaceMode::All);
    if (roots.has_value() && path_uses_alternate_data_stream(canonical_path))
        return Error::from_errno(EACCES);

    if (roots.has_value()) {
        FILE_ID_INFO file_id_info {};
        if (!GetFileInformationByHandleEx(to_handle(file->fd()), FileIdInfo, &file_id_info, sizeof(file_id_info)))
            return Error::from_windows_error();
        OpenedWindowsPath opened_path {
            canonical_path,
            {
                file_id_info.VolumeSerialNumber,
                Array<u8, 16>::from_span({ file_id_info.FileId.Identifier, sizeof(file_id_info.FileId.Identifier) }),
            },
        };

        bool is_covered = false;
        for (auto const& root : *roots) {
            if (!root.file_identity.has_value() || path_uses_alternate_data_stream(root.path))
                continue;

            // Roots are recorded from final paths. Refusing a reparse point here prevents a saved grant from being
            // retargeted, while the requested path may follow links because its final, retained handle is authorized.
            auto root_file_or_error = Core::File::open(root.path, Core::File::OpenMode::Read | Core::File::OpenMode::NoFollow);
            if (root_file_or_error.is_error())
                continue;
            auto root_file = root_file_or_error.release_value();
            auto matches_root = root.matches_open_file(root_file->fd());
            if (matches_root.is_error() || !matches_root.value())
                continue;

            auto opened_root_or_error = opened_windows_path_for_file_handle(root_file->fd());
            if (opened_root_or_error.is_error())
                continue;
            if (opened_path_is_covered_by_root(opened_path, opened_root_or_error.value(), root.scope)) {
                is_covered = true;
                break;
            }
        }
        if (!is_covered)
            return Error::from_errno(EACCES);
    }

    Optional<LocalFileRoot> exact_file_root;
    if (!roots.has_value() && S_ISREG(stat.st_mode)) {
        auto bound_root = LocalFileRoot::create_bound(canonical_path, LocalFileRoot::Scope::File, file->fd());
        if (!bound_root.is_error())
            exact_file_root = bound_root.release_value();
    }
    return OpenedLocalFile { IPC::File::adopt_file(move(file)), move(canonical_path), move(exact_file_root), canonical_path_is_handle_derived };
#else
    auto canonical_path = TRY(FileSystem::real_path(path));
    if (roots.has_value() && !any_of(*roots, [&](auto const& root) { return root.covers(canonical_path); }))
        return Error::from_errno(EACCES);

#    if defined(AK_OS_MACOS)
    // A /dev/fd entry opens a descriptor of the UI process, which reads as whatever file is behind it. Only the path
    // says it's on devfs, so this is checked before the open.
    auto path_file_system = TRY(Core::System::statfs(canonical_path));
    if (StringView { path_file_system.f_fstypename, strnlen(path_file_system.f_fstypename, sizeof(path_file_system.f_fstypename)) } == "devfs"sv)
        return Error::from_errno(EACCES);
#    endif

    auto file = TRY(Core::File::open_regular_file_or_directory(canonical_path));

#    if defined(AK_OS_LINUX)
    // procfs and sysfs can be mounted anywhere and expose information about the opening process.
    auto file_system = TRY(Core::System::fstatfs(file->fd()));
    if (file_system.f_type == PROC_SUPER_MAGIC || file_system.f_type == SYSFS_MAGIC)
        return Error::from_errno(EACCES);
#    endif

    return OpenedLocalFile { IPC::File::adopt_file(move(file)), move(canonical_path) };
#endif
}

ErrorOr<OpenedLocalFile> open_local_file_for_renderer(ByteString const& path, ReadonlySpan<LocalFileRoot> roots)
{
    if (roots.is_empty())
        return Error::from_errno(EACCES);
    return open_local_file(path, roots);
}

ErrorOr<OpenedLocalFile> open_local_file_the_user_chose(ByteString const& path)
{
    return open_local_file(path, {});
}

MCPUploadFile::MCPUploadFile(IPC::File file, ByteString canonical_path)
    : m_file(move(file))
    , m_canonical_path(move(canonical_path))
{
}

NonnullRefPtr<MCPUploadFile> MCPUploadFile::create(IPC::File file, ByteString canonical_path)
{
    return adopt_ref(*new MCPUploadFile(move(file), move(canonical_path)));
}

ErrorOr<IPC::File> MCPUploadFile::take_file()
{
    if (!is_available())
        return Error::from_errno(EACCES);
    return move(m_file);
}

ErrorOr<NonnullRefPtr<MCPUploadFile>> open_and_validate_mcp_upload_file(StringView raw_path, ByteString const& allowed_root)
{
    auto canonical_path = TRY(resolve_and_validate_upload_path(raw_path, allowed_root));

#if defined(AK_OS_WINDOWS)
    // Keep the approved handle instead of resolving this path again after approval. NoFollow closes the final
    // reparse-point race, and handle-derived final paths prove the opened file stayed beneath the opened root.
    auto root = TRY(Core::File::open(allowed_root, Core::File::OpenMode::Read | Core::File::OpenMode::NoFollow));
    if (GetFileType(to_handle(root->fd())) != FILE_TYPE_DISK)
        return Error::from_errno(EACCES);
    auto root_stat = TRY(root->stat());
    if (!S_ISDIR(root_stat.st_mode))
        return Error::from_errno(EACCES);

    auto file = TRY(Core::File::open(canonical_path, Core::File::OpenMode::Read | Core::File::OpenMode::NoFollow));
    if (GetFileType(to_handle(file->fd())) != FILE_TYPE_DISK)
        return Error::from_errno(EACCES);
    auto stat = TRY(file->stat());
    if (!S_ISREG(stat.st_mode))
        return Error::from_errno(EACCES);

    auto final_root = TRY(LocalFileRoot::canonical_path_for_open_file(root->fd()));
    auto final_file = TRY(LocalFileRoot::canonical_path_for_open_file(file->fd()));
    if (!LocalFileRoot { move(final_root), LocalFileRoot::Scope::Directory }.covers(final_file))
        return Error::from_errno(EACCES);
    auto opened_file = IPC::File::adopt_file(move(file));
#else
    // Re-resolve and open with no-follow traversal at the same boundary. An exact-file root rejects a link swap
    // between validation and this open, while retaining the descriptor closes all later path races.
    Vector<LocalFileRoot> roots { { canonical_path, LocalFileRoot::Scope::File } };
    auto opened = TRY(open_local_file_for_renderer(canonical_path, roots));
    auto stat = TRY(Core::File::fstat(opened.file.fd()));
    if (!S_ISREG(stat.st_mode))
        return Error::from_errno(EACCES);
    auto opened_file = move(opened.file);
#endif

    return MCPUploadFile::create(move(opened_file), move(canonical_path));
}

ErrorOr<JsonObject> read_json_file(ByteString const& path)
{
    auto file = Core::File::open(path, Core::File::OpenMode::Read);
    if (file.is_error()) {
        if (file.error().is_errno() && file.error().code() == ENOENT)
            return JsonObject {};
        return file.release_error();
    }

    auto contents = TRY(file.value()->read_until_eof());
    auto json = TRY(JsonValue::from_string(contents));

    if (!json.is_object())
        return Error::from_string_literal("Expected parsed JSON value to be an object");
    return move(json.as_object());
}

ErrorOr<void> write_json_file(ByteString const& path, JsonValue const& value)
{
    auto directory = LexicalPath { path }.parent();
    TRY(Core::Directory::create(directory, Core::Directory::CreateDirectories::Yes));

    auto file = TRY(Core::File::open(path, Core::File::OpenMode::Write));
    TRY(file->write_until_depleted(value.serialized()));

    return {};
}

}
