/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/LexicalPath.h>
#include <LibCore/Directory.h>
#include <LibCore/File.h>
#include <LibFileSystem/FileSystem.h>
#include <LibTest/TemporaryDirectory.h>
#include <LibTest/TestCase.h>
#include <LibWebView/Utilities.h>

namespace {

class TestDirectory {
public:
    ByteString const& root() const { return m_directory.path().string(); }
    ByteString join(StringView name) const { return LexicalPath::join(root(), name).string(); }

    ByteString write_file(StringView name, StringView content) const
    {
        auto path = join(name);
        auto file = MUST(Core::File::open(path, Core::File::OpenMode::Write));
        MUST(file->write_until_depleted(content));
        return path;
    }

    ErrorOr<Vector<WebView::LocalFileRoot>> roots() const
    {
        Vector<WebView::LocalFileRoot> roots;
        roots.append(TRY(WebView::LocalFileRoot::create_bound(root(), WebView::LocalFileRoot::Scope::Directory)));
        return roots;
    }

private:
    Test::TemporaryDirectory m_directory { "TestOpenLocalFileForRendererWindows"sv };
};

static void expect_refused(ByteString const& path, ReadonlySpan<WebView::LocalFileRoot> roots)
{
    auto result = WebView::open_local_file_for_renderer(path, roots);
    if (!result.is_error()) {
        FAIL(ByteString::formatted("{} was opened", path));
        return;
    }
    if (!result.error().is_errno() || result.error().code() != EACCES)
        FAIL(ByteString::formatted("{} failed before authorization: {}", path, result.error()));
}

static ByteString extended_path(ByteString path)
{
    path = path.replace("/"sv, "\\"sv, ReplaceMode::All);
    if (path.starts_with("\\\\"sv))
        return ByteString::formatted("\\\\?\\UNC\\{}", path.substring_view(2));
    return ByteString::formatted("\\\\?\\{}", path);
}

}

TEST_CASE(windows_directory_root_covers_only_descendants)
{
    TestDirectory directory;
    TestDirectory other_directory;
    auto file_path = directory.write_file("file.txt"sv, "allowed"sv);
    auto other_file_path = other_directory.write_file("file.txt"sv, "denied"sv);
    auto roots = TRY_OR_FAIL(directory.roots());

    TRY_OR_FAIL(WebView::open_local_file_for_renderer(file_path, roots));
    TRY_OR_FAIL(WebView::open_local_file_for_renderer(directory.root(), roots));
    expect_refused(other_file_path, roots);

    auto namespaced_other_path = extended_path(other_file_path);
    auto namespaced_file = TRY_OR_FAIL(Core::File::open(namespaced_other_path, Core::File::OpenMode::Read));
    auto namespaced_contents = TRY_OR_FAIL(namespaced_file->read_until_eof());
    EXPECT_EQ(StringView { namespaced_contents }, "denied"sv);
    expect_refused(namespaced_other_path, roots);
}

TEST_CASE(windows_file_root_covers_only_its_file)
{
    TestDirectory directory;
    auto file_path = directory.write_file("file.txt"sv, "allowed"sv);
    auto sibling_path = directory.write_file("sibling.txt"sv, "denied"sv);
    Vector<WebView::LocalFileRoot> roots { TRY_OR_FAIL(WebView::LocalFileRoot::create_bound(file_path, WebView::LocalFileRoot::Scope::File)) };

    TRY_OR_FAIL(WebView::open_local_file_for_renderer(file_path, roots));
    expect_refused(sibling_path, roots);
    expect_refused(directory.root(), roots);
}

TEST_CASE(windows_alternate_data_streams_are_refused)
{
    TestDirectory directory;
    auto file_path = directory.write_file("file.txt"sv, "allowed"sv);
    auto stream_path = ByteString::formatted("{}:hidden", file_path);
    {
        auto stream = TRY_OR_FAIL(Core::File::open(stream_path, Core::File::OpenMode::Write));
        TRY_OR_FAIL(stream->write_until_depleted("denied"sv));
    }

    expect_refused(stream_path, TRY_OR_FAIL(directory.roots()));
}

TEST_CASE(windows_roots_remain_bound_to_the_granted_object)
{
    TestDirectory directory;
    auto granted_directory = directory.join("granted"sv);
    auto moved_directory = directory.join("moved"sv);
    TRY_OR_FAIL(Core::Directory::create(granted_directory, Core::Directory::CreateDirectories::Yes));
    auto original_file = directory.write_file("granted/original.txt"sv, "allowed"sv);
    Vector<WebView::LocalFileRoot> roots { TRY_OR_FAIL(WebView::LocalFileRoot::create_bound(granted_directory, WebView::LocalFileRoot::Scope::Directory)) };
    TRY_OR_FAIL(WebView::open_local_file_for_renderer(original_file, roots));

    TRY_OR_FAIL(FileSystem::move_file(moved_directory, granted_directory));
    TRY_OR_FAIL(Core::Directory::create(granted_directory, Core::Directory::CreateDirectories::Yes));
    auto replacement_file = directory.write_file("granted/replacement.txt"sv, "denied"sv);
    expect_refused(replacement_file, roots);
}

TEST_CASE(windows_unbound_roots_are_refused)
{
    TestDirectory directory;
    auto file_path = directory.write_file("file.txt"sv, "denied"sv);
    Vector<WebView::LocalFileRoot> roots { { directory.root(), WebView::LocalFileRoot::Scope::Directory } };
    expect_refused(file_path, roots);
}

TEST_CASE(windows_bound_roots_require_the_declared_type)
{
    TestDirectory directory;
    auto file_path = directory.write_file("file.txt"sv, "content"sv);

    EXPECT(WebView::LocalFileRoot::create_bound(file_path, WebView::LocalFileRoot::Scope::Directory).is_error());
    EXPECT(WebView::LocalFileRoot::create_bound(directory.root(), WebView::LocalFileRoot::Scope::File).is_error());
}

TEST_CASE(windows_unverified_selected_paths_grant_only_the_opened_file)
{
    TestDirectory directory;
    auto file_path = directory.write_file("file.txt"sv, "allowed"sv);
    auto exact_file_root = TRY_OR_FAIL(WebView::LocalFileRoot::create_bound(file_path, WebView::LocalFileRoot::Scope::File));
    WebView::LocalFileGrantPolicy policy { directory.root(), {}, directory.root() };

    auto root = policy.root_for_opened_file(file_path, exact_file_root, false);
    EXPECT(root == exact_file_root);
    EXPECT(root.scope == WebView::LocalFileRoot::Scope::File);
}

TEST_CASE(windows_verified_selected_paths_grant_their_directory)
{
    TestDirectory directory;
    auto file_path = directory.write_file("file.txt"sv, "selected"sv);
    auto descendant_path = directory.write_file("descendant.txt"sv, "allowed"sv);
    auto exact_file_root = TRY_OR_FAIL(WebView::LocalFileRoot::create_bound(file_path, WebView::LocalFileRoot::Scope::File));
    WebView::LocalFileGrantPolicy policy { directory.root(), {}, directory.root() };

    auto root = policy.root_for_opened_file(file_path, exact_file_root, true);
    EXPECT(root.scope == WebView::LocalFileRoot::Scope::Directory);
    EXPECT(root.file_identity.has_value());
    Vector<WebView::LocalFileRoot> roots { move(root) };
    TRY_OR_FAIL(WebView::open_local_file_for_renderer(descendant_path, roots));
}

TEST_CASE(windows_replaced_selected_paths_do_not_grant_their_directory)
{
    TestDirectory directory;
    auto file_path = directory.write_file("file.txt"sv, "selected"sv);
    auto moved_path = directory.join("moved.txt"sv);
    auto exact_file_root = TRY_OR_FAIL(WebView::LocalFileRoot::create_bound(file_path, WebView::LocalFileRoot::Scope::File));
    TRY_OR_FAIL(FileSystem::move_file(moved_path, file_path));
    directory.write_file("file.txt"sv, "replacement"sv);
    WebView::LocalFileGrantPolicy policy { directory.root(), {}, directory.root() };

    auto root = policy.root_for_opened_file(file_path, exact_file_root, true);
    EXPECT(root == exact_file_root);
    EXPECT(root.scope == WebView::LocalFileRoot::Scope::File);
}
