/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <LibTest/TestCase.h>
#include <QAbstractButton>
#include <QApplication>
#include <QDateTime>
#include <QEventLoop>
#include <QImage>
#include <QLabel>
#include <QMessageBox>
#include <QPushButton>
#include <QTimer>
#include <UI/Qt/MCPApprovalSurface.h>

using Ladybird::MCPApprovalFrame;
using Ladybird::MCPApprovalSurface;

static JsonObject binding()
{
    JsonObject value;
    value.set("binding_version"sv, 1);
    value.set("request_id"sv, "native-request-fixture"sv);
    value.set("browser_generation"sv, "native-browser-fixture"sv);
    value.set("answer_id"sv, 19);
    value.set("tab_id"sv, 7);
    value.set("container_id"sv, "qa"sv);
    value.set("origin"sv, "https://fixture.example"sv);
    value.set("page_url"sv, "https://fixture.example/page"sv);
    value.set("document_namespace_id"sv, 2);
    value.set("document_local_id"sv, 17);
    value.set("kind"sv, "upload_file"sv);
    value.set("operation_scope"sv, "page"sv);
    value.set("remote_eligible"sv, true);
    value.set("expires_at_ms"sv, QDateTime::currentMSecsSinceEpoch() + 60000);
    return value;
}

struct Prompt {
    QMessageBox dialog;
    QAbstractButton* approve;
    QAbstractButton* cancel;
    JsonObject native_binding { binding() };
    MCPApprovalSurface surface;
    size_t completions { 0 };
    bool approved { false };
    bool lease_current { true };
    Optional<MCPApprovalFrame> last_valid_frame;
    QPointer<QEventLoop> frame_wait;

    static QMessageBox& prepare_details(QMessageBox& dialog, QString const& details)
    {
        dialog.setTextFormat(Qt::PlainText);
        dialog.setText("Scoped native fixture");
        dialog.setDetailedText(details);
        return dialog;
    }

    static JsonObject scoped_binding(StringView container, StringView page_url)
    {
        auto value = binding();
        value.set("container_id"sv, container);
        value.set("page_url"sv, page_url);
        return value;
    }

    explicit Prompt(QString const& details = {}, StringView container = "qa"sv, StringView page_url = "https://fixture.example/page"sv)
        : approve(dialog.addButton("Approve", QMessageBox::AcceptRole))
        , cancel(dialog.addButton(QMessageBox::Cancel))
        , native_binding(scoped_binding(container, page_url))
        , surface(prepare_details(dialog, details), native_binding, { QPointer<QAbstractButton> { approve }, QPointer<QAbstractButton> { cancel } })
    {
        QObject::connect(&dialog, &QDialog::finished, &dialog, [this](int) {
            ++completions;
            approved = dialog.clickedButton() == approve;
        });
    }

    MCPApprovalFrame show_frame()
    {
        QEventLoop loop;
        frame_wait = &loop;
        VERIFY(surface.attach_human_lease([this](auto const&, u64) { return lease_current; }, [this](auto const& frame) {
            if (frame.valid) {
                last_valid_frame = frame;
                if (frame_wait)
                    frame_wait->quit();
            } }));
        dialog.open();
        QTimer::singleShot(2000, &loop, &QEventLoop::quit); // Deadline only.
        loop.exec();
        frame_wait = nullptr;
        VERIFY(last_valid_frame.has_value());
        return *last_valid_frame;
    }

    MCPApprovalFrame refresh_frame()
    {
        QEventLoop loop;
        last_valid_frame.clear();
        frame_wait = &loop;
        QEvent change(QEvent::StyleChange);
        QApplication::sendEvent(&dialog, &change);
        QTimer::singleShot(2000, &loop, &QEventLoop::quit);
        loop.exec();
        frame_wait = nullptr;
        VERIFY(last_valid_frame.has_value());
        return *last_valid_frame;
    }

    QPoint point_for(QAbstractButton& button, MCPApprovalFrame const& frame)
    {
        return button.mapTo(&dialog, button.rect().center()) + frame.dialog_rect.topLeft();
    }
};

TEST_CASE(native_dialog_surface_is_inert_without_human_lease)
{
    Prompt prompt;
    prompt.dialog.open();
    auto const& frame = prompt.surface.cached_frame();
    EXPECT(!frame.valid);
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, { 1, 1 }, { 800, 600 }));
    EXPECT_EQ(prompt.completions, 0u);
    EXPECT(!prompt.surface.attach_human_lease({}, [](auto const&) { }));
}

TEST_CASE(native_dialog_real_qpointer_destruction_rejects_stale_frame)
{
    auto* dialog = new QMessageBox;
    auto* approve = dialog->addButton("Approve", QMessageBox::AcceptRole);
    auto native_binding = binding();
    dialog->setText("Destroy this exact QObject");
    MCPApprovalSurface surface(*dialog, native_binding, { QPointer<QAbstractButton> { approve } });
    QEventLoop loop;
    Optional<MCPApprovalFrame> displayed;
    VERIFY(surface.attach_human_lease([](auto const&, u64) { return true; }, [&](auto const& frame) {
        if (frame.valid && !displayed.has_value()) { displayed = frame; loop.quit(); } }));
    dialog->open();
    QTimer::singleShot(2000, &loop, &QEventLoop::quit);
    loop.exec();
    VERIFY(displayed.has_value());
    auto point = approve->mapTo(dialog, approve->rect().center()) + displayed->dialog_rect.topLeft();
    delete dialog; // Real QPointer invalidation, no XID/PID/title lookup.
    EXPECT(!surface.cached_frame().valid);
    EXPECT(!surface.click_if_current(native_binding, displayed->surface_generation, displayed->serial, point, { 800, 600 }));
}

TEST_CASE(native_dialog_real_cancel_cannot_be_replayed_as_approve)
{
    Prompt prompt;
    auto frame = prompt.show_frame();
    auto approve_point = prompt.point_for(*prompt.approve, frame);
    prompt.dialog.reject(); // Normal Qt cancellation/finished signal.
    EXPECT_EQ(prompt.completions, 1u);
    EXPECT(!prompt.approved);
    EXPECT(!prompt.surface.cached_frame().valid);
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, approve_point, { 800, 600 }));
    EXPECT_EQ(prompt.completions, 1u);
}

TEST_CASE(native_dialog_explicit_scoped_click_uses_original_qt_button_once)
{
    Prompt prompt;
    auto frame = prompt.show_frame();
    auto point = prompt.point_for(*prompt.approve, frame);
    // The first published image must survive its own button-enable repaint.
    // No extra processEvents()/frame refresh is needed before this first click.
    EXPECT(prompt.surface.cached_frame().valid);
    EXPECT_EQ(prompt.surface.cached_frame().serial, frame.serial);
    EXPECT(prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, point, { 800, 600 }));
    EXPECT_EQ(prompt.completions, 1u);
    EXPECT(prompt.approved);
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, point, { 800, 600 }));
    EXPECT_EQ(prompt.completions, 1u);
}

TEST_CASE(native_dialog_stale_binding_generation_frame_and_lease_have_zero_input)
{
    Prompt prompt;
    auto frame = prompt.show_frame();
    auto point = prompt.point_for(*prompt.approve, frame);
    for (auto key : { "request_id"sv, "browser_generation"sv, "container_id"sv, "origin"sv, "page_url"sv, "kind"sv }) {
        auto wrong = prompt.native_binding;
        wrong.set(key, "different"sv);
        EXPECT(!prompt.surface.click_if_current(wrong, frame.surface_generation, frame.serial, point, { 800, 600 }));
    }
    for (auto key : { "answer_id"sv, "tab_id"sv, "document_namespace_id"sv, "document_local_id"sv }) {
        auto wrong = prompt.native_binding;
        wrong.set(key, 999);
        EXPECT(!prompt.surface.click_if_current(wrong, frame.surface_generation, frame.serial, point, { 800, 600 }));
    }
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, "replaced-widget"sv, frame.serial, point, { 800, 600 }));
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial + 1, point, { 800, 600 }));
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, point, { 400, 300 }));
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, { -1, -1 }, { 800, 600 }));
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, point, { 800, 600 }, 2));
    prompt.lease_current = false;
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, point, { 800, 600 }));
    EXPECT(!prompt.surface.cached_frame().valid);
    EXPECT_EQ(prompt.completions, 0u);
}

TEST_CASE(native_dialog_render_is_own_widget_with_neutral_padding)
{
    Prompt prompt;
    prompt.dialog.setStyleSheet("QMessageBox { background: rgb(16,32,48); }");
    auto frame = prompt.show_frame();
    QWidget unrelated;
    unrelated.setStyleSheet("background: rgb(255,0,0)");
    unrelated.resize(900, 700);
    unrelated.show(); // Another widget may occlude the original on a real display.
    frame = prompt.refresh_frame();
    auto image = QImage::fromData(frame.png, "PNG");
    EXPECT_EQ(image.size(), QSize(800, 600));
    EXPECT(image.pixelColor(0, 0) == QColor(28, 31, 40));
    EXPECT(image.pixelColor(frame.dialog_rect.topLeft() + QPoint(2, 2)) != QColor(255, 0, 0));
    // This proves the QWidget render source/padding, not compositor isolation or
    // transport/desktop E2E; real obscuration tests are still required.
}

TEST_CASE(native_remote_details_are_visible_plaintext_and_distinguish_actual_arguments)
{
    Prompt first("Arguments: {\"message\":\"first\"}");
    auto first_frame = first.show_frame();
    auto visible_details = [](QMessageBox& dialog, QString const& expected) {
        for (auto* label : dialog.findChildren<QLabel*>()) {
            if (label->text() == "Profile: qa\nPage: https://fixture.example/page\n\n" + expected && label->isVisible() && label->textFormat() == Qt::PlainText)
                return true;
        }
        return false;
    };
    EXPECT(visible_details(first.dialog, "Arguments: {\"message\":\"first\"}"));
    EXPECT(first.approve->isEnabled());
    EXPECT(first.dialog.detailedText().isEmpty()); // No collapsed information needed for approval.
    first.dialog.reject();
    Prompt second("Arguments: {\"message\":\"second\"}");
    auto second_frame = second.show_frame();
    EXPECT(visible_details(second.dialog, "Arguments: {\"message\":\"second\"}"));
    EXPECT(first_frame.png != second_frame.png);
}

TEST_CASE(native_remote_details_that_do_not_fit_cannot_offer_approve)
{
    Prompt prompt(QString("native argument line\n").repeated(200));
    QEventLoop loop;
    VERIFY(prompt.surface.attach_human_lease([](auto const&, u64) { return true; }, [&](auto const& frame) {
        if (frame.valid || frame.terminal) loop.quit(); }));
    prompt.dialog.open();
    QTimer::singleShot(2000, &loop, &QEventLoop::quit);
    loop.exec();
    EXPECT(!prompt.approve->isEnabled());
    auto frame = prompt.surface.cached_frame();
    EXPECT(!frame.valid);
    EXPECT(frame.terminal);
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, { 400, 300 }, { 800, 600 }));
    EXPECT_EQ(prompt.completions, 0u);
}

TEST_CASE(native_remote_details_changed_or_hidden_cannot_redeem_painted_frame)
{
    for (bool hide : { false, true }) {
        Prompt prompt("Exact native file: qa-upload.txt");
        auto frame = prompt.show_frame();
        QLabel* details = nullptr;
        for (auto* label : prompt.dialog.findChildren<QLabel*>())
            if (label->text() == "Profile: qa\nPage: https://fixture.example/page\n\nExact native file: qa-upload.txt")
                details = label;
        VERIFY(details);
        auto point = prompt.point_for(*prompt.approve, frame);
        if (hide)
            details->hide();
        else
            details->setText("different file");
        EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, point, { 800, 600 }));
        EXPECT(!prompt.approve->isEnabled());
        EXPECT_EQ(prompt.completions, 0u);
    }
}

TEST_CASE(native_local_dialog_keeps_original_collapsed_details)
{
    QMessageBox dialog;
    dialog.setText("Local original UI");
    dialog.setDetailedText("Original native details");
    auto* approve = dialog.addButton("Approve", QMessageBox::AcceptRole);
    auto local = binding();
    local.set("remote_eligible"sv, false);
    MCPApprovalSurface surface(dialog, local, { QPointer<QAbstractButton> { approve } });
    EXPECT(dialog.detailedText() == "Original native details");
    EXPECT(approve->isEnabled());
}

TEST_CASE(native_remote_details_keep_native_browser_scope_warning)
{
    QMessageBox dialog;
    dialog.setText("Enable extension 'Fixture' globally");
    dialog.setInformativeText("Browser-wide operation. The presenting tab does not limit its administration scope.");
    dialog.setDetailedText("Native matching origins: https://fixture.example/*");
    auto* approve = dialog.addButton("Approve", QMessageBox::AcceptRole);
    auto* cancel = dialog.addButton(QMessageBox::Cancel);
    auto remote = binding();
    remote.set("operation_scope"sv, "browser"sv);
    MCPApprovalSurface surface(dialog, remote, { QPointer<QAbstractButton> { approve }, QPointer<QAbstractButton> { cancel } });
    EXPECT(!approve->isEnabled()); // No local/remote Approve before complete native layout.
    EXPECT(cancel->isEnabled());
    bool found = false;
    for (auto* label : dialog.findChildren<QLabel*>())
        if (label->text() == "Profile: qa\nPage: https://fixture.example/page\n\nBrowser-wide operation. The presenting tab does not limit its administration scope.\n\nNative matching origins: https://fixture.example/*")
            found = true;
    EXPECT(found);
}

TEST_CASE(native_remote_details_clipping_rejects_approve_without_widening_input)
{
    Prompt prompt("Native argument exact destination: fixture@example.invalid");
    auto frame = prompt.show_frame();
    QLabel* details = nullptr;
    for (auto* label : prompt.dialog.findChildren<QLabel*>())
        if (label->text() == "Profile: qa\nPage: https://fixture.example/page\n\nNative argument exact destination: fixture@example.invalid")
            details = label;
    VERIFY(details);
    auto point = prompt.point_for(*prompt.approve, frame);
    details->setFixedSize(20, 5);
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, point, { 800, 600 }));
    EXPECT(!prompt.approve->isEnabled());
    EXPECT_EQ(prompt.completions, 0u);
}

TEST_CASE(native_remote_profile_identity_differs_with_same_origin_and_arguments)
{
    Prompt personal("Arguments: {}", "personal"sv);
    auto personal_frame = personal.show_frame();
    bool found_personal = false;
    for (auto* label : personal.dialog.findChildren<QLabel*>())
        if (label->text() == "Profile: personal\nPage: https://fixture.example/page\n\nArguments: {}" && label->isVisible())
            found_personal = true;
    EXPECT(found_personal);
    personal.dialog.reject();
    Prompt work("Arguments: {}", "work"sv);
    auto work_frame = work.show_frame();
    bool found_work = false;
    for (auto* label : work.dialog.findChildren<QLabel*>())
        if (label->text() == "Profile: work\nPage: https://fixture.example/page\n\nArguments: {}" && label->isVisible())
            found_work = true;
    EXPECT(found_work);
    EXPECT(personal_frame.png != work_frame.png);
}

TEST_CASE(native_remote_identity_is_visible_even_without_action_details)
{
    Prompt prompt({}, "work"sv, "https://fixture.example/other-page"sv);
    auto frame = prompt.show_frame();
    bool found = false;
    for (auto* label : prompt.dialog.findChildren<QLabel*>())
        if (label->text() == "Profile: work\nPage: https://fixture.example/other-page" && label->isVisible() && label->textFormat() == Qt::PlainText)
            found = true;
    EXPECT(found);
    EXPECT(frame.valid);
    EXPECT(prompt.approve->isEnabled());
}

TEST_CASE(native_remote_missing_or_empty_identity_cannot_offer_approve)
{
    for (auto field : { "container_id"sv, "page_url"sv }) {
        for (bool missing : { false, true }) {
            QMessageBox dialog;
            dialog.setText("Native summary alone cannot identify the profile");
            auto* approve = dialog.addButton("Approve", QMessageBox::AcceptRole);
            dialog.addButton(QMessageBox::Cancel);
            auto incomplete = binding();
            if (missing)
                incomplete.remove(field);
            else
                incomplete.set(field, ""sv);
            MCPApprovalSurface surface(dialog, incomplete, { QPointer<QAbstractButton> { approve } });
            EXPECT(!approve->isEnabled());
            EXPECT(!surface.attach_human_lease([](auto const&, u64) { return true; }, [](auto const&) { }));
            EXPECT(!surface.cached_frame().valid);
            EXPECT(surface.cached_frame().terminal);
        }
    }
}

TEST_CASE(native_dialog_first_short_details_frame_is_immediately_actionable)
{
    Prompt prompt("Native arguments: {\"echo\":\"fixture\"}");
    auto frame = prompt.show_frame();
    EXPECT(prompt.surface.cached_frame().valid);
    EXPECT_EQ(prompt.surface.cached_frame().serial, frame.serial);
    auto point = prompt.point_for(*prompt.approve, frame);
    EXPECT(prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, point, { 800, 600 }));
    EXPECT_EQ(prompt.completions, 1u);
    EXPECT(prompt.approved);
    EXPECT(!prompt.surface.click_if_current(prompt.native_binding, frame.surface_generation, frame.serial, point, { 800, 600 }));
    EXPECT_EQ(prompt.completions, 1u);
}
