/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/JsonValue.h>
#include <QAbstractButton>
#include <QApplication>
#include <QBuffer>
#include <QDateTime>
#include <QEvent>
#include <QFontMetrics>
#include <QGridLayout>
#include <QImage>
#include <QLabel>
#include <QMessageBox>
#include <QMouseEvent>
#include <QPainter>
#include <QScopedValueRollback>
#include <QSizePolicy>
#include <QThread>
#include <QTimer>
#include <QUuid>
#include <UI/Qt/MCPApprovalSurface.h>
#include <UI/Qt/StringUtils.h>

namespace Ladybird {

static constexpr QSize frame_size { 800, 600 };

static QByteArray png_for(QImage const& image)
{
    QByteArray bytes;
    QBuffer buffer(&bytes);
    if (!buffer.open(QIODevice::WriteOnly) || !image.save(&buffer, "PNG"))
        return {};
    return bytes;
}

MCPApprovalSurface::MCPApprovalSurface(QMessageBox& dialog, JsonObject binding, QVector<QPointer<QAbstractButton>> buttons, QObject* parent)
    : QObject(parent)
    , m_dialog(&dialog)
    , m_binding(move(binding))
    , m_buttons(move(buttons))
{
    Q_ASSERT(QThread::currentThread() == qApp->thread());
    QImage neutral(frame_size, QImage::Format_ARGB32_Premultiplied);
    neutral.fill(QColor(28, 31, 40));
    m_neutral_png = png_for(neutral);
    m_frame.png = m_neutral_png;
    m_frame.native_binding = m_binding;
    m_frame.surface_generation = ak_string_from_qstring(QUuid::createUuid().toString(QUuid::WithoutBraces));
    m_expires_at_ms = m_binding.get_integer<i64>("expires_at_ms"sv).value_or(0);
    auto remaining = m_expires_at_ms - QDateTime::currentMSecsSinceEpoch();
    if (m_binding.get_u32("binding_version"sv) != 1u || !m_binding.get_bool("remote_eligible"sv).value_or(false)
        || !m_binding.get_string("request_id"sv).has_value() || !m_binding.get_string("browser_generation"sv).has_value()
        || !m_binding.get_u64("answer_id"sv).has_value() || !m_binding.get_u64("tab_id"sv).has_value()
        || !m_binding.get_string("container_id"sv).has_value() || !m_binding.get_string("origin"sv).has_value()
        || !m_binding.get_string("page_url"sv).has_value() || !m_binding.get_string("kind"sv).has_value()
        || !m_binding.get_u64("document_namespace_id"sv).has_value() || !m_binding.get_u64("document_local_id"sv).has_value()
        || remaining <= 0 || remaining > 60000 || m_neutral_png.isEmpty())
        m_revoked = true;
    else
        QTimer::singleShot(static_cast<int>(remaining), this, [this] { revoke(); });
    install_remote_details();
    m_frame.terminal = m_revoked;
    // The inherited Qt application loop is the source. No source-state scan.
    qApp->installEventFilter(this);
    QObject::connect(&dialog, &QDialog::finished, this, [this](int) { revoke(); });
    QObject::connect(&dialog, &QObject::destroyed, this, [this] { revoke(); });
}

void MCPApprovalSurface::disable_remote_approve()
{
    if (!m_details_required || !m_dialog)
        return;
    for (auto const& button : m_buttons)
        if (button && m_dialog->buttonRole(button) == QMessageBox::AcceptRole)
            button->setEnabled(false);
}

void MCPApprovalSurface::install_remote_details()
{
    if (!m_dialog || !m_binding.get_bool("remote_eligible"sv).value_or(false))
        return;
    m_details_required = true;
    disable_remote_approve();
    // The presenting identity comes only from the authoritative native binding,
    // including when this operation has no extra details. Never use model intent.
    auto container = m_binding.get_string("container_id"sv);
    auto page_url = m_binding.get_string("page_url"sv);
    if (!container.has_value() || container->is_empty() || !page_url.has_value() || page_url->is_empty()) {
        m_revoked = true;
        return;
    }
    m_required_details = QString("Profile: %1\nPage: %2").arg(qstring_from_ak_string(*container), qstring_from_ak_string(*page_url));
    // Preserve the original QMessageBox browser-wide warning and every native
    // argument. The entire identity + warning + details must pass the fit guard.
    if (!m_dialog->informativeText().isEmpty())
        m_required_details += "\n\n" + m_dialog->informativeText();
    if (!m_dialog->detailedText().isEmpty())
        m_required_details += "\n\n" + m_dialog->detailedText();
    auto* label = new QLabel(m_dialog);
    m_details_label = label; // Exact owned QObject, not a title/name lookup.
    label->setTextFormat(Qt::PlainText);
    label->setTextInteractionFlags(Qt::NoTextInteraction);
    label->setAlignment(Qt::AlignLeft | Qt::AlignTop);
    label->setWordWrap(true);
    label->setMargin(0);
    label->setIndent(0);
    label->setContentsMargins(0, 0, 0, 0);
    label->setMaximumWidth(700);
    label->setSizePolicy(QSizePolicy::Preferred, QSizePolicy::Minimum);
    label->setText(m_required_details);
    // Same QMessageBox/tree/callback; remove the now-redundant hidden Details
    // expander only for this remote-eligible prompt. Local Qt stays unchanged.
    m_dialog->setDetailedText({});
    m_dialog->setInformativeText({});
    // QMessageBox setters may rebuild its layout; obtain it only afterwards.
    auto* layout = qobject_cast<QGridLayout*>(m_dialog->layout());
    if (!layout) {
        label->hide();
        m_revoked = true;
        return;
    }
    layout->addWidget(label, layout->rowCount(), 0, 1, qMax(1, layout->columnCount()));
}

bool MCPApprovalSurface::details_are_complete() const
{
    if (!m_details_required)
        return true;
    auto* label = m_details_label.data();
    if (!m_dialog || !label || label->parentWidget() != m_dialog || !m_dialog->layout()
        || m_dialog->layout()->indexOf(label) < 0 || !label->isVisibleTo(m_dialog)
        || label->textFormat() != Qt::PlainText || label->text() != m_required_details
        || !label->wordWrap() || label->hasScaledContents() || label->margin() != 0 || label->indent() != 0)
        return false;
    auto content = label->contentsRect();
    auto rectangle = QRect(label->mapTo(m_dialog, content.topLeft()), content.size());
    if (content.isEmpty() || !m_dialog->rect().contains(rectangle) || !label->visibleRegion().contains(content))
        return false;
    // QLabel does not elide plain text or contain a scrollable document. Check
    // both its own height-for-width layout and native font metrics at the exact
    // allocated width, rejecting clipped long tokens as well as excess lines.
    int needed_height = label->heightForWidth(label->width());
    int flags = static_cast<int>(Qt::TextWordWrap) | static_cast<int>(Qt::TextExpandTabs)
        | static_cast<int>(Qt::AlignLeft) | static_cast<int>(Qt::AlignTop);
    auto needed = label->fontMetrics().boundingRect(QRect(0, 0, content.width(), 1000000), flags, m_required_details);
    return needed_height >= 0 && needed_height <= label->height()
        && QRect(QPoint(0, 0), content.size()).contains(needed);
}

MCPApprovalSurface::~MCPApprovalSurface()
{
    if (qApp)
        qApp->removeEventFilter(this);
}

bool MCPApprovalSurface::attach_human_lease(HumanLeaseValidator validator, FrameSink sink)
{
    Q_ASSERT(QThread::currentThread() == thread());
    if (m_revoked || m_attached || !validator || !sink)
        return false;
    // No default validator and no fallback to an MCP/client-provided identity.
    if (!validator(m_binding, 0))
        return false;
    m_attached = true;
    m_human_validator = move(validator);
    m_sink = move(sink);
    publish();
    queue_snapshot();
    return true;
}

bool MCPApprovalSurface::is_current() const
{
    return !m_revoked && m_attached && m_dialog && m_dialog->isVisible()
        && QDateTime::currentMSecsSinceEpoch() < m_expires_at_ms;
}

void MCPApprovalSurface::publish()
{
    if (m_sink)
        m_sink(m_frame);
}

void MCPApprovalSurface::invalidate()
{
    ++m_frame.serial;
    m_frame.valid = false;
    m_frame.terminal = m_revoked;
    m_frame.png = m_neutral_png;
    m_frame.dialog_rect = {};
    m_button_regions.clear();
    m_frame_consumed = false;
    publish();
}

void MCPApprovalSurface::revoke()
{
    if (m_revoked)
        return;
    m_revoked = true;
    disable_remote_approve();
    m_human_validator = {};
    invalidate();
}

void MCPApprovalSurface::queue_snapshot()
{
    if (m_revoked || !m_attached || m_snapshot_queued)
        return;
    m_snapshot_queued = true;
    // Coalesces an actual UI invalidation, not a repeating scan/timer.
    QTimer::singleShot(0, this, [this] {
        m_snapshot_queued = false;
        snapshot_own_widget();
    });
}

bool MCPApprovalSurface::eventFilter(QObject* object, QEvent* event)
{
    if (!m_dialog || m_rendering)
        return false;
    auto* widget = qobject_cast<QWidget*>(object);
    if (!widget || (widget != m_dialog && !m_dialog->isAncestorOf(widget)))
        return false;
    if (widget == m_dialog && event->type() == QEvent::Hide) {
        revoke();
        return false;
    }
    switch (event->type()) {
    case QEvent::Paint:
    case QEvent::Resize:
    case QEvent::Move:
    case QEvent::Show:
    case QEvent::StyleChange:
    case QEvent::FontChange:
    case QEvent::LayoutRequest:
        invalidate();
        queue_snapshot();
        break;
    default:
        break;
    }
    return false;
}

void MCPApprovalSurface::snapshot_own_widget()
{
    Q_ASSERT(QThread::currentThread() == thread());
    if (!is_current() || !m_human_validator || !m_human_validator(m_binding, m_frame.serial)) {
        revoke();
        return;
    }
    if (!details_are_complete()) {
        revoke();
        return;
    }
    auto size = m_dialog->size();
    if (size.isEmpty() || size.width() > frame_size.width() || size.height() > frame_size.height()) {
        revoke();
        return;
    }
    // No Approve is enabled or exported until every native detail is readable.
    bool enabled_approve = false;
    if (m_details_required) {
        for (auto const& button : m_buttons) {
            if (button && m_dialog->buttonRole(button) == QMessageBox::AcceptRole && !button->isEnabled()) {
                button->setEnabled(true);
                enabled_approve = true;
            }
        }
    }
    // setEnabled() queues a real Qt repaint. Publishing now would expose an
    // image immediately invalidated by that pending Paint (before a human can
    // use it). Its Paint event will queue the next snapshot; never poll or
    // bypass the strict current-frame checks to redeem the obsolete image.
    if (enabled_approve)
        return;
    QScopedValueRollback rendering(m_rendering, true);
    QImage canvas(frame_size, QImage::Format_ARGB32_Premultiplied);
    canvas.fill(QColor(28, 31, 40));
    QPoint offset((frame_size.width() - size.width()) / 2, (frame_size.height() - size.height()) / 2);
    QPainter painter(&canvas);
    // Render only this QMessageBox's own widget tree. No root/window crop,
    // screen grab, compositor pixmap, browser chrome or alternative widget.
    m_dialog->render(&painter, offset, QRegion(m_dialog->rect()), QWidget::DrawWindowBackground | QWidget::DrawChildren);
    painter.end();
    auto png = png_for(canvas);
    if (png.isEmpty() || png.size() > 8 * 1024 * 1024) {
        revoke();
        return;
    }
    m_button_regions.clear();
    for (auto const& button : m_buttons) {
        if (button && button->isVisible() && button->isEnabled())
            m_button_regions.append({ button, QRect(button->mapTo(m_dialog, QPoint {}), button->size()).translated(offset) });
    }
    ++m_frame.serial;
    m_frame.png = move(png);
    m_frame.dialog_rect = QRect(offset, size);
    m_frame.valid = true;
    m_frame.terminal = false;
    m_frame_consumed = false;
    publish();
}

bool MCPApprovalSurface::click_if_current(JsonObject const& binding, StringView generation, u64 serial, QPoint point, QSize viewport, unsigned count)
{
    Q_ASSERT(QThread::currentThread() == thread());
    if (!details_are_complete()) {
        revoke();
        return false;
    }
    if (m_dispatching || !is_current() || !m_frame.valid || m_frame_consumed || count != 1 || viewport != frame_size
        || serial != m_frame.serial || generation != m_frame.surface_generation
        || !JsonValue { binding }.equals(JsonValue { m_binding }) || !m_frame.dialog_rect.contains(point))
        return false;
    if (!m_human_validator || !m_human_validator(m_binding, serial)) {
        revoke();
        return false;
    }
    QPointer<QAbstractButton> target;
    for (auto const& region : m_button_regions) {
        if (region.button && region.rect.contains(point)) {
            auto actual = QRect(region.button->mapTo(m_dialog, QPoint {}), region.button->size()).translated(m_frame.dialog_rect.topLeft());
            if (actual != region.rect || !region.button->isVisible() || !region.button->isEnabled()) {
                invalidate();
                return false;
            }
            target = region.button;
            break;
        }
    }
    if (!target)
        return false;
    QScopedValueRollback dispatching(m_dispatching, true);
    m_frame_consumed = true; // Invalidate before dispatch, including reentrant calls.
    QPoint local = target->mapFrom(m_dialog, point - m_frame.dialog_rect.topLeft());
    QPoint global = target->mapToGlobal(local);
    QMouseEvent press(QEvent::MouseButtonPress, local, global, Qt::LeftButton, Qt::LeftButton, Qt::NoModifier);
    QApplication::sendEvent(target, &press);
    if (!target || !is_current() || !details_are_complete() || !m_human_validator || !m_human_validator(m_binding, serial)) {
        if (target)
            target->setDown(false);
        revoke();
        return false;
    }
    QMouseEvent release(QEvent::MouseButtonRelease, local, global, Qt::LeftButton, Qt::NoButton, Qt::NoModifier);
    QApplication::sendEvent(target, &release);
    // This acknowledges scoped input dispatch, not callback approval/tool success.
    // The normal QMessageBox callback returns to Hub, which rechecks authority.
    return true;
}

}
