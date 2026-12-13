/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/Function.h>
#include <AK/JsonObject.h>
#include <AK/Optional.h>
#include <AK/String.h>
#include <QByteArray>
#include <QImage>
#include <QObject>
#include <QPointer>
#include <QRect>
#include <QString>
#include <QVector>

class QAbstractButton;
class QMessageBox;
class QLabel;
class QPlainTextEdit;
class QWidget;

namespace Ladybird {

struct MCPApprovalFrame {
    JsonObject native_binding;
    String surface_generation;
    u64 serial { 0 };
    QByteArray png;
    QRect dialog_rect;
    bool valid { false };
    bool terminal { false }; // Transient paint invalidation is not lease closure.
};

// Private Qt surface for the existing human review relay. The Qt owner must
// attach an authenticated human lease; no MCP tool/page API gets this object.
// Hub installs the validator only for a matched native human lease. It checks
// current native scope/frame ownership, never a model assertion.
// The actual operation remains linearized/rechecked by PendingMCPApproval in Hub.
class MCPApprovalSurface final : public QObject {
public:
    MCPApprovalSurface(QMessageBox&, JsonObject native_binding, QVector<QPointer<QAbstractButton>> buttons, QObject* parent = nullptr);
    MCPApprovalSurface(QWidget&, JsonObject native_binding, QVector<QPointer<QAbstractButton>> buttons, QObject* parent = nullptr);
    virtual ~MCPApprovalSurface() override;

    using HumanLeaseValidator = Function<bool(JsonObject const&, u64 frame_serial)>;
    using FrameSink = Function<void(MCPApprovalFrame const&)>;
    bool attach_human_lease(HumanLeaseValidator, FrameSink);
    MCPApprovalFrame const& cached_frame() const { return m_frame; }
    bool click_if_current(JsonObject const& native_binding, StringView surface_generation, u64 frame_serial, QPoint, QSize viewport, unsigned count = 1);
    bool last_click_was_navigation() const { return m_last_click_was_navigation; }
    bool last_input_was_interactive() const { return m_last_input_was_interactive; }
    bool last_key_was_not_dispatched() const { return m_last_key_was_not_dispatched; }
    using InputSnapshot = Function<void(Function<void(QImage)>)>;
    bool set_input_widget(QWidget&, InputSnapshot own_snapshot = {});
    void input_content_changed();
    bool input_if_current(JsonObject const&, StringView generation, u64 serial, JsonObject const& input);
    void revoke();

private:
    virtual bool eventFilter(QObject*, QEvent*) override;
    void invalidate();
    void queue_snapshot();
    void snapshot_own_widget();
    void cache_snapshot(QImage const&, QRect);
    bool is_current() const;
    void publish();
    void publish_candidate();
    void install_remote_details();
    bool details_are_complete() const;
    void disable_remote_approve();
    void update_navigation();
    void paginate_details();

    struct ButtonRegion {
        QPointer<QAbstractButton> button;
        QRect rect;
    };
    QPointer<QMessageBox> m_dialog;
    QPointer<QWidget> m_widget;
    QPointer<QWidget> m_input_widget;
    InputSnapshot m_input_snapshot;
    QPointer<QLabel> m_details_label;
    QPointer<QLabel> m_identity_label;
    QString m_identity_text;
    QPointer<QPlainTextEdit> m_details_document;
    QPointer<QAbstractButton> m_previous_details;
    QPointer<QAbstractButton> m_next_details;
    QVector<QString> m_detail_pages;
    int m_detail_page { 0 };
    bool m_details_end_seen { false };
    bool m_last_click_was_navigation { false };
    bool m_last_input_was_interactive { false };
    bool m_last_key_was_not_dispatched { false };
    QString m_required_details;
    bool m_details_required { false };
    JsonObject m_binding;
    QVector<QPointer<QAbstractButton>> m_buttons;
    QVector<ButtonRegion> m_button_regions;
    MCPApprovalFrame m_frame;
    Optional<MCPApprovalFrame> m_candidate;
    QByteArray m_neutral_png;
    HumanLeaseValidator m_human_validator;
    FrameSink m_sink;
    qint64 m_expires_at_ms { 0 };
    bool m_attached { false };
    bool m_revoked { false };
    bool m_rendering { false };
    bool m_snapshot_queued { false };
    bool m_input_snapshot_pending { false };
    bool m_dispatching { false };
    bool m_frame_consumed { false };
    bool m_has_published_frame { false };
};

}
