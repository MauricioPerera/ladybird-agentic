/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/AnyOf.h>
#include <AK/LexicalPath.h>
#include <AK/Utf16String.h>
#include <LibCore/File.h>
#include <LibFileSystem/FileSystem.h>
#include <LibWebView/LocalFileRoot.h>

#if defined(AK_OS_WINDOWS)
#    include <AK/Windows.h>
#endif

namespace WebView {

#if defined(AK_OS_WINDOWS)
static bool path_names_alternate_data_stream(StringView path)
{
    auto first_colon = path.find(':');
    return first_colon.has_value() && (*first_colon != 1 || path.find(':', *first_colon + 1).has_value());
}
#endif

// NB: Every path here is canonical, and so absolute: is_child_of() takes any relative path to be under a directory.
bool LocalFileRoot::covers(StringView canonical_path) const
{
    if (scope == Scope::File)
        return canonical_path == path;
    return LexicalPath { canonical_path }.is_child_of(LexicalPath { path });
}

ErrorOr<ByteString> LocalFileRoot::canonical_path_for_open_file(int opened_file_fd)
{
#if defined(AK_OS_WINDOWS)
    auto handle = to_handle(opened_file_fd);
    auto required_size = GetFinalPathNameByHandleW(handle, nullptr, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (required_size == 0)
        return Error::from_windows_error();

    Vector<wchar_t> path_buffer;
    TRY(path_buffer.try_resize(required_size));
    auto path_length = GetFinalPathNameByHandleW(handle, path_buffer.data(), required_size, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (path_length == 0 || path_length >= required_size)
        return Error::from_windows_error();

    auto path = TRY(Utf16View { reinterpret_cast<char16_t const*>(path_buffer.data()), path_length }.to_byte_string());
    if (path.starts_with("\\\\?\\UNC\\"sv))
        path = ByteString::formatted("\\\\{}", path.substring_view(8));
    else if (path.starts_with("\\\\?\\"sv))
        path = path.substring(4);
    return LexicalPath::canonicalized_path(path).replace("\\"sv, "/"sv, ReplaceMode::All);
#else
    (void)opened_file_fd;
    return Error::from_errno(ENOTSUP);
#endif
}

ErrorOr<LocalFileRoot> LocalFileRoot::create_bound(ByteString path, Scope scope)
{
#if defined(AK_OS_WINDOWS)
    auto file = TRY(Core::File::open(path, Core::File::OpenMode::Read | Core::File::OpenMode::NoFollow));
    return create_bound(move(path), scope, file->fd());
#else
    return LocalFileRoot { move(path), scope };
#endif
}

ErrorOr<LocalFileRoot> LocalFileRoot::create_bound(ByteString path, Scope scope, int opened_file_fd)
{
#if defined(AK_OS_WINDOWS)
    if (GetFileType(to_handle(opened_file_fd)) != FILE_TYPE_DISK)
        return Error::from_errno(EACCES);

    auto stat = TRY(Core::File::fstat(opened_file_fd));
    if ((scope == Scope::Directory && !S_ISDIR(stat.st_mode)) || (scope == Scope::File && !S_ISREG(stat.st_mode)))
        return Error::from_errno(EACCES);

    FILE_ID_INFO file_id_info {};
    if (!GetFileInformationByHandleEx(to_handle(opened_file_fd), FileIdInfo, &file_id_info, sizeof(file_id_info)))
        return Error::from_windows_error();

    return LocalFileRoot {
        move(path),
        scope,
        FileIdentity {
            file_id_info.VolumeSerialNumber,
            Array<u8, 16>::from_span({ file_id_info.FileId.Identifier, sizeof(file_id_info.FileId.Identifier) }),
        },
    };
#else
    (void)opened_file_fd;
    return LocalFileRoot { move(path), scope };
#endif
}

ErrorOr<bool> LocalFileRoot::matches_open_file(int opened_file_fd) const
{
#if defined(AK_OS_WINDOWS)
    if (!file_identity.has_value())
        return false;
    auto current = TRY(create_bound({}, scope, opened_file_fd));
    return current.file_identity == file_identity;
#else
    (void)opened_file_fd;
    return true;
#endif
}

static ByteString resolved_directory(ByteString directory)
{
    if (auto resolved = FileSystem::real_path(directory); !resolved.is_error())
        return resolved.release_value();
    return LexicalPath::canonicalized_path(move(directory));
}

LocalFileGrantPolicy::LocalFileGrantPolicy(ByteString home_directory, Vector<ByteString> profile_directories, Optional<ByteString> root_for_tests)
    : m_home_directory(resolved_directory(move(home_directory)))
{
    for (auto& directory : profile_directories)
        m_profile_directories.append(resolved_directory(move(directory)));
    if (root_for_tests.has_value())
        m_root_for_tests = resolved_directory(root_for_tests.release_value());
}

bool LocalFileGrantPolicy::may_grant_directory(StringView canonical_directory) const
{
    LexicalPath directory { canonical_directory };
    if (directory.parts_view().is_empty() || LexicalPath { m_home_directory }.is_child_of(directory))
        return false;
    return !any_of(m_profile_directories, [&](auto const& profile_directory) {
        LexicalPath protected_directory { profile_directory };
        return protected_directory.is_child_of(directory) || directory.is_child_of(protected_directory);
    });
}

LocalFileRoot LocalFileGrantPolicy::root_for_opened_file(ByteString const& canonical_file_path, Optional<LocalFileRoot> exact_file_root, bool canonical_path_is_handle_derived) const
{
    LocalFileRoot root;
    if (m_root_for_tests.has_value() && LexicalPath { canonical_file_path }.is_child_of(LexicalPath { *m_root_for_tests })) {
        root = { *m_root_for_tests, LocalFileRoot::Scope::Directory };
    } else {
        auto directory = LexicalPath::dirname(canonical_file_path);
        root = may_grant_directory(directory)
            ? LocalFileRoot { move(directory), LocalFileRoot::Scope::Directory }
            : LocalFileRoot { canonical_file_path, LocalFileRoot::Scope::File };
    }

#if defined(AK_OS_WINDOWS)
    // A path not obtained from the selected handle must never turn an exact file selection into a directory grant.
    if (canonical_path_is_handle_derived && root.scope == LocalFileRoot::Scope::Directory && exact_file_root.has_value() && !path_names_alternate_data_stream(exact_file_root->path)) {
        // Reopen the selected path while binding its directory. If the selected object moved or was replaced after
        // its handle path was obtained, keep only the exact-file grant captured from the original handle.
        auto selected_file = Core::File::open(exact_file_root->path, Core::File::OpenMode::Read | Core::File::OpenMode::NoFollow);
        auto root_directory = Core::File::open(root.path, Core::File::OpenMode::Read | Core::File::OpenMode::NoFollow);
        if (!selected_file.is_error() && !root_directory.is_error()) {
            auto matches_selected_file = exact_file_root->matches_open_file(selected_file.value()->fd());
            auto bound_root = LocalFileRoot::create_bound(root.path, root.scope, root_directory.value()->fd());
            auto final_selected_file = LocalFileRoot::canonical_path_for_open_file(selected_file.value()->fd());
            auto final_root = LocalFileRoot::canonical_path_for_open_file(root_directory.value()->fd());
            if (!matches_selected_file.is_error() && matches_selected_file.value() && !bound_root.is_error()
                && !final_selected_file.is_error() && !final_root.is_error()
                && bound_root.value().file_identity->volume_serial_number == exact_file_root->file_identity->volume_serial_number
                && LocalFileRoot { final_root.release_value(), LocalFileRoot::Scope::Directory }.covers(final_selected_file.value())) {
                return bound_root.release_value();
            }
        }
    }
    if (exact_file_root.has_value())
        return exact_file_root.release_value();
    return { canonical_file_path, LocalFileRoot::Scope::File };
#else
    (void)exact_file_root;
    (void)canonical_path_is_handle_derived;
    return root;
#endif
}

Optional<LocalFileRoot> LocalFileGrantPolicy::restore(LocalFileRoot root) const
{
    if (root.scope != LocalFileRoot::Scope::File && root.path != m_root_for_tests && !may_grant_directory(root.path))
        return {};

#if defined(AK_OS_WINDOWS)
    // Older snapshots have no stable identity. Dropping them is safer than granting whatever now occupies the path.
    if (!root.file_identity.has_value())
        return {};
    auto current_root = LocalFileRoot::create_bound(root.path, root.scope);
    if (current_root.is_error() || current_root.value().file_identity != root.file_identity)
        return {};
    return current_root.release_value();
#else
    return root;
#endif
}

}
