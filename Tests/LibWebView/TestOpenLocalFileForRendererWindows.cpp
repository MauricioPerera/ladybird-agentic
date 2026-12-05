/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/LexicalPath.h>
#include <LibCore/File.h>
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

    Vector<WebView::LocalFileRoot> roots() const { return { { root(), WebView::LocalFileRoot::Scope::Directory } }; }

private:
    Test::TemporaryDirectory m_directory { "TestOpenLocalFileForRendererWindows"sv };
};

static void expect_refused(ByteString const& path, ReadonlySpan<WebView::LocalFileRoot> roots)
{
    if (!WebView::open_local_file_for_renderer(path, roots).is_error())
        FAIL(ByteString::formatted("{} was opened", path));
}

}

TEST_CASE(windows_directory_root_covers_only_descendants)
{
    TestDirectory directory;
    TestDirectory other_directory;
    auto file_path = directory.write_file("file.txt"sv, "allowed"sv);
    auto other_file_path = other_directory.write_file("file.txt"sv, "denied"sv);

    TRY_OR_FAIL(WebView::open_local_file_for_renderer(file_path, directory.roots()));
    TRY_OR_FAIL(WebView::open_local_file_for_renderer(directory.root(), directory.roots()));
    expect_refused(other_file_path, directory.roots());

    auto namespaced_other_path = ByteString::formatted("\\\\?\\{}", other_file_path);
    expect_refused(namespaced_other_path, directory.roots());
}

TEST_CASE(windows_file_root_covers_only_its_file)
{
    TestDirectory directory;
    auto file_path = directory.write_file("file.txt"sv, "allowed"sv);
    auto sibling_path = directory.write_file("sibling.txt"sv, "denied"sv);
    Vector<WebView::LocalFileRoot> roots { { file_path, WebView::LocalFileRoot::Scope::File } };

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

    expect_refused(stream_path, directory.roots());
}
