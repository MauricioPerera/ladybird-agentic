/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/Function.h>
#include <AK/JsonObject.h>
#include <AK/String.h>
#include <QByteArray>
#include <QObject>
#include <QPointer>
#include <QRect>
#include <QString>
#include <QVector>

class QAbstractButton;
class QMessageBox;
class QLabel;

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
    virtual ~MCPApprovalSurface() override;

    using HumanLeaseValidator = Function<bool(JsonObject const&, u64 frame_serial)>;
    using FrameSink = Function<void(MCPApprovalFrame const&)>;
    bool attach_human_lease(HumanLeaseValidator, FrameSink);
    MCPApprovalFrame const& cached_frame() const { return m_frame; }
    bool click_if_current(JsonObject const& native_binding, StringView surface_generation, u64 frame_serial, QPoint, QSize viewport, unsigned count = 1);
    void revoke();

private:
    virtual bool eventFilter(QObject*, QEvent*) override;
    void invalidate();
    void queue_snapshot();
    void snapshot_own_widget();
    bool is_current() const;
    void publish();
    void install_remote_details();
    bool details_are_complete() const;
    void disable_remote_approve();

    struct ButtonRegion {
        QPointer<QAbstractButton> button;
        QRect rect;
    };
    QPointer<QMessageBox> m_dialog;
    QPointer<QLabel> m_details_label;
    QString m_required_details;
    bool m_details_required { false };
    JsonObject m_binding;
    QVector<QPointer<QAbstractButton>> m_buttons;
    QVector<ButtonRegion> m_button_regions;
    MCPApprovalFrame m_frame;
    QByteArray m_neutral_png;
    HumanLeaseValidator m_human_validator;
    FrameSink m_sink;
    qint64 m_expires_at_ms { 0 };
    bool m_attached { false };
    bool m_revoked { false };
    bool m_rendering { false };
    bool m_snapshot_queued { false };
    bool m_dispatching { false };
    bool m_frame_consumed { false };
};

}
