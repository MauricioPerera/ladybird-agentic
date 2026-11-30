/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/LexicalPath.h>
#include <LibCore/File.h>
#include <LibCore/StandardPaths.h>
#include <LibCore/System.h>
#include <LibFileSystem/FileSystem.h>
#include <LibTest/TestCase.h>
#include <LibWebView/Settings.h>

static ByteString settings_path()
{
    return LexicalPath::join(Core::StandardPaths::tempfile_directory(), ByteString::formatted("test-startup-settings-{}.json", Core::System::getpid())).string();
}

static void remove_settings_file()
{
    if (FileSystem::exists(settings_path()))
        MUST(FileSystem::remove(settings_path(), FileSystem::RecursionMode::Disallowed));
}

static void write_settings_file(StringView contents)
{
    auto file = MUST(Core::File::open(settings_path(), Core::File::OpenMode::Write));
    MUST(file->write_until_depleted(contents.bytes()));
}

TEST_CASE(restoring_the_previous_session_is_off_by_default)
{
    remove_settings_file();

    auto settings = WebView::Settings::create(settings_path());
    EXPECT(!settings.restore_previous_session());
}

TEST_CASE(restoring_the_previous_session_is_persistent)
{
    remove_settings_file();

    {
        auto settings = WebView::Settings::create(settings_path());
        settings.set_restore_previous_session(true);
    }

    {
        auto settings = WebView::Settings::create(settings_path());
        EXPECT(settings.restore_previous_session());
        settings.set_restore_previous_session(false);
    }

    auto settings = WebView::Settings::create(settings_path());
    EXPECT(!settings.restore_previous_session());
    remove_settings_file();
}

TEST_CASE(a_non_boolean_saved_value_leaves_restoring_off)
{
    remove_settings_file();
    write_settings_file(R"({"restorePreviousSession":"yes"})"sv);

    auto settings = WebView::Settings::create(settings_path());
    EXPECT(!settings.restore_previous_session());
    remove_settings_file();
}

TEST_CASE(a_saved_custom_search_engine_takes_precedence_over_a_new_builtin_with_the_same_name)
{
    remove_settings_file();
    write_settings_file(R"({"searchEngine":{"engine":"Qwant","suggestions":true,"custom":[{"name":"Qwant","url":"https://search.example/?q=%s","suggestionsUrl":"https://suggest.example/?q=%s"}]}})"sv);

    auto settings = WebView::Settings::create(settings_path());
    auto const& search_engine_settings = settings.search_engine_settings();
    EXPECT(search_engine_settings.engine.has_value());
    EXPECT(search_engine_settings.suggestions);
    EXPECT_EQ(search_engine_settings.engine->format_search_query_for_navigation("private query"sv), "https://search.example/?q=private%20query"sv);
    EXPECT_EQ(search_engine_settings.engine->suggestions_url_for_query("private query"sv)->serialize(), "https://suggest.example/?q=private%20query"sv);

    auto selected_by_name = settings.find_search_engine_by_name("Qwant"sv);
    EXPECT(selected_by_name.has_value());
    EXPECT_EQ(selected_by_name->query_url, "https://search.example/?q=%s"sv);
    remove_settings_file();
}

TEST_CASE(a_builtin_search_engine_is_used_without_a_saved_name_collision)
{
    remove_settings_file();
    write_settings_file(R"({"searchEngine":{"engine":"Qwant","suggestions":true}})"sv);

    auto settings = WebView::Settings::create(settings_path());
    auto const& search_engine_settings = settings.search_engine_settings();
    EXPECT(search_engine_settings.engine.has_value());
    EXPECT(search_engine_settings.suggestions);
    EXPECT_EQ(search_engine_settings.engine->format_search_query_for_navigation("ladybird"sv), "https://www.qwant.com/?q=ladybird&t=web"sv);

    settings.add_custom_search_engine({
        .name = "Qwant"_string,
        .query_url = "https://other.example/?q=%s"_string,
    });
    EXPECT_EQ(settings.find_search_engine_by_name("Qwant"sv)->query_url, "https://www.qwant.com/?q=%s&t=web"sv);
    remove_settings_file();
}
