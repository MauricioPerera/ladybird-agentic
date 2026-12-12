/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/JsonValue.h>
#include <QAbstractButton>
#include <QAbstractEventDispatcher>
#include <QApplication>
#include <QBuffer>
#include <QDateTime>
#include <QEvent>
#include <QFontMetrics>
#include <QGridLayout>
#include <QImage>
#include <QInputMethodEvent>
#include <QKeyEvent>
#include <QLabel>
#include <QMessageBox>
#include <QMouseEvent>
#include <QPainter>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QScopedValueRollback>
#include <QScrollBar>
#include <QSizePolicy>
#include <QTextLayout>
#include <QThread>
#include <QTimer>
#include <QUuid>
#include <QWheelEvent>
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
    : MCPApprovalSurface(static_cast<QWidget&>(dialog), move(binding), move(buttons), parent)
{
    m_dialog = &dialog;
    install_remote_details();
    m_frame.terminal = m_revoked;
    QObject::connect(&dialog, &QDialog::finished, this, [this](int) { revoke(); });
}

MCPApprovalSurface::MCPApprovalSurface(QWidget& widget, JsonObject binding, QVector<QPointer<QAbstractButton>> buttons, QObject* parent)
    : QObject(parent)
    , m_widget(&widget)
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
        || remaining <= 0 || remaining > (m_binding.get_string("kind"sv) == "vault_entry"sv ? 300000 : 60000) || m_neutral_png.isEmpty())
        m_revoked = true;
    else
        QTimer::singleShot(static_cast<int>(remaining), this, [this] { revoke(); });
    m_frame.terminal = m_revoked;
    // The inherited Qt application loop is the source. No source-state scan.
    qApp->installEventFilter(this);
    QObject::connect(qApp->eventDispatcher(), &QAbstractEventDispatcher::aboutToBlock, this, [this] { publish_candidate(); });
    QObject::connect(&widget, &QObject::destroyed, this, [this] { revoke(); });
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
    auto const metrics = m_dialog->fontMetrics();
    auto const bounds = metrics.boundingRect(QRect(0, 0, 680, 1000000), Qt::TextWordWrap | Qt::TextExpandTabs, m_required_details);
    if (bounds.height() > 240 || bounds.width() > 680) {
        // Same native text and callback. Long content is never elided, scaled,
        // converted to HTML or approved from an unreadable clipped label.
        m_dialog->setDetailedText({});
        m_dialog->setInformativeText({});
        auto* layout = qobject_cast<QGridLayout*>(m_dialog->layout());
        if (!layout) {
            m_revoked = true;
            return;
        }
        auto* identity = new QLabel(m_dialog);
        m_identity_label = identity;
        m_identity_text = QString("Profile: %1\nOrigin: %2").arg(qstring_from_ak_string(*container), qstring_from_ak_string(m_binding.get_string("origin"sv).value_or(String {})));
        identity->setTextFormat(Qt::PlainText);
        identity->setWordWrap(true);
        identity->setText(m_identity_text);
        identity->setMaximumWidth(680);
        auto* document = new QPlainTextEdit(m_dialog);
        m_details_document = document;
        document->setReadOnly(true);
        document->setFocusPolicy(Qt::NoFocus);
        document->setTextInteractionFlags(Qt::NoTextInteraction);
        document->setWordWrapMode(QTextOption::WrapAnywhere);
        document->setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
        document->setFixedSize(680, 260);
        document->setVerticalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
        paginate_details();
        document->setPlainText(m_detail_pages[0]);
        auto row = layout->rowCount();
        layout->addWidget(identity, row, 0, 1, qMax(1, layout->columnCount()));
        layout->addWidget(document, row + 1, 0, 1, qMax(1, layout->columnCount()));
        auto* previous = new QPushButton("Previous details", m_dialog);
        auto* next = new QPushButton("Next details", m_dialog);
        m_previous_details = previous;
        m_next_details = next;
        m_buttons.append(previous);
        m_buttons.append(next);
        layout->addWidget(previous, row + 2, 0);
        layout->addWidget(next, row + 2, qMax(1, layout->columnCount() - 1));
        QObject::connect(previous, &QPushButton::clicked, this, [this] {
            if (m_details_document) {
                if (m_detail_page > 0) {
                    --m_detail_page;
                    m_details_document->setPlainText(m_detail_pages[m_detail_page]);
                    update_navigation();
                }
            }
        });
        QObject::connect(next, &QPushButton::clicked, this, [this] {
            if (m_details_document) {
                if (m_detail_page + 1 < m_detail_pages.size()) {
                    ++m_detail_page;
                    m_details_document->setPlainText(m_detail_pages[m_detail_page]);
                    update_navigation();
                }
            }
        });
        update_navigation();
        return;
    }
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

void MCPApprovalSurface::update_navigation()
{
    if (!m_details_document || !m_previous_details || !m_next_details)
        return;
    m_previous_details->setEnabled(m_detail_page > 0);
    m_next_details->setEnabled(m_detail_page + 1 < m_detail_pages.size());
    // The complete plain-text document is accessible, and sequential paging
    // has reached its end. This does not assert that a person read its text.
    if (m_detail_page + 1 == m_detail_pages.size())
        m_details_end_seen = true;
    invalidate();
    queue_snapshot();
}

void MCPApprovalSurface::paginate_details()
{
    // Native font shaping/wrapping determines lossless UTF-16 boundaries.
    // Only the visible page is installed in QPlainTextEdit: rendering a long
    // scrolling document can enqueue another layout/paint after publication.
    // Never redeem such an obsolete frame or wait using a scanning timer.
    auto font = m_details_document->font();
    int lines_per_page = qMax(1, 220 / QFontMetrics(font).lineSpacing());
    int page_start = 0;
    int offset = 0;
    int lines = 0;
    auto paragraphs = m_required_details.split('\n', Qt::KeepEmptyParts);
    for (int paragraph_index = 0; paragraph_index < paragraphs.size(); ++paragraph_index) {
        auto const& paragraph = paragraphs[paragraph_index];
        QTextLayout layout(paragraph, font);
        QTextOption options;
        options.setWrapMode(QTextOption::WrapAnywhere);
        layout.setTextOption(options);
        layout.beginLayout();
        bool empty = paragraph.isEmpty();
        for (;;) {
            auto line = layout.createLine();
            if (!line.isValid() && !empty)
                break;
            if (line.isValid())
                line.setLineWidth(620);
            int end = offset + (line.isValid() ? line.textStart() + line.textLength() : 0);
            bool last = end == offset + paragraph.size();
            if (last && paragraph_index + 1 < paragraphs.size())
                ++end; // Preserve, rather than synthesize/drop, each newline.
            if (++lines == lines_per_page && end > page_start) {
                m_detail_pages.append(m_required_details.mid(page_start, end - page_start));
                page_start = end;
                lines = 0;
            }
            if (empty)
                break;
        }
        layout.endLayout();
        offset += paragraph.size() + 1;
    }
    if (page_start < m_required_details.size() || m_detail_pages.isEmpty())
        m_detail_pages.append(m_required_details.mid(page_start));
}

bool MCPApprovalSurface::details_are_complete() const
{
    if (!m_details_required)
        return true;
    if (auto* document = m_details_document.data()) {
        auto* identity = m_identity_label.data();
        if (!m_dialog || !identity || !identity->isVisibleTo(m_dialog) || identity->textFormat() != Qt::PlainText
            || identity->text() != m_identity_text || !identity->wordWrap()
            || identity->heightForWidth(identity->width()) > identity->height()
            || !identity->visibleRegion().contains(identity->rect()))
            return false;
        auto rect = QRect(document->mapTo(m_dialog, QPoint {}), document->size());
        return m_dialog && document->parentWidget() == m_dialog && m_dialog->layout()
            && m_dialog->layout()->indexOf(document) >= 0 && document->isVisibleTo(m_dialog)
            && document->isReadOnly() && m_detail_page >= 0 && m_detail_page < m_detail_pages.size()
            && document->toPlainText() == m_detail_pages[m_detail_page] && document->verticalScrollBar()->maximum() == 0
            && document->wordWrapMode() == QTextOption::WrapAnywhere
            && m_dialog->rect().contains(rect) && document->visibleRegion().contains(document->rect())
            && m_previous_details && m_next_details;
    }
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
    if (m_input_widget)
        m_input_widget->setFocus(Qt::OtherFocusReason);
    publish();
    queue_snapshot();
    return true;
}

bool MCPApprovalSurface::is_current() const
{
    return !m_revoked && m_attached && m_widget && m_widget->isVisible()
        && QDateTime::currentMSecsSinceEpoch() < m_expires_at_ms;
}

void MCPApprovalSurface::publish()
{
    if (m_sink)
        m_sink(m_frame);
}

void MCPApprovalSurface::invalidate()
{
    m_candidate.clear();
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
    if (!m_widget || m_rendering)
        return false;
    auto* widget = qobject_cast<QWidget*>(object);
    if (widget && widget->isAncestorOf(m_widget) && event->type() == QEvent::Hide) {
        if (m_has_published_frame)
            revoke();
        return false;
    }
    if (!widget || (widget != m_widget && !m_widget->isAncestorOf(widget)))
        return false;
    if (widget == m_widget && event->type() == QEvent::Hide) {
        if (m_has_published_frame)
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
    case QEvent::EnabledChange:
    case QEvent::FocusIn:
    case QEvent::FocusOut:
    case QEvent::WindowActivate:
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
    if (!m_revoked && m_attached && m_widget && !m_widget->isVisible() && !m_has_published_frame
        && QDateTime::currentMSecsSinceEpoch() < m_expires_at_ms)
        return; // Initial native popover animation: await its Show/Paint event.
    if (m_input_widget && !m_has_published_frame && (!m_widget->window()->isActiveWindow() || !m_input_widget->hasFocus()))
        return; // Await the owned editor's native activation/focus event.
    if (!is_current() || !m_human_validator || !m_human_validator(m_binding, m_frame.serial)) {
        revoke();
        return;
    }
    if (!details_are_complete()) {
        revoke();
        return;
    }
    if (m_input_snapshot_pending)
        return; // Coalesce actual invalidations behind one owned readback.
    for (auto const& button : m_buttons) {
        if (button && !button->isVisibleTo(m_widget))
            return; // Original popover animation: await the buttons' Show/Paint.
    }
    auto size = m_widget->size();
    if (size.isEmpty() || size.width() > frame_size.width() || size.height() > frame_size.height()) {
        revoke();
        return;
    }
    // No Approve is enabled or exported until every native detail is readable.
    bool enabled_approve = false;
    if (m_details_required) {
        for (auto const& button : m_buttons) {
            if (button && m_dialog->buttonRole(button) == QMessageBox::AcceptRole && !button->isEnabled()
                && (!m_details_document || m_details_end_seen)) {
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
    // Render only this native surface's own widget tree. No root/window crop,
    // screen grab, compositor pixmap, browser chrome or alternative widget.
    // Render at its own origin before placing it on the canvas: Qt graphics
    // effects otherwise offset the child pixels. Ignore the widget's own
    // translucent-window mask, which can have a nonzero origin on X11. The
    // image and input regions must retain the same owned-widget coordinates.
    QImage owned(size, QImage::Format_ARGB32_Premultiplied);
    owned.fill(Qt::transparent);
    QPainter owned_painter(&owned);
    m_widget->render(&owned_painter, QPoint {}, QRegion(m_widget->rect()), QWidget::DrawWindowBackground | QWidget::DrawChildren | QWidget::IgnoreMask);
    owned_painter.end();
    QPainter painter(&canvas);
    painter.drawImage(offset, owned);
    painter.end();
    if (m_input_snapshot) {
        // A native GPU child window is not part of QWidget::render(). Reuse
        // the owned WebContentView's original frame readback, never a screen
        // grab. No frame is offered until that exact view has real pixels.
        if (!m_input_widget || !m_widget->isAncestorOf(m_input_widget) || !m_input_widget->isVisibleTo(m_widget))
            return;
        auto target = QRect(m_input_widget->mapTo(m_widget, QPoint {}), m_input_widget->size()).translated(offset);
        m_input_snapshot_pending = true;
        m_input_snapshot([self = QPointer { this }, serial = m_frame.serial, canvas = move(canvas), target, bounds = QRect(offset, size)](QImage image) mutable {
            if (!self)
                return;
            self->m_input_snapshot_pending = false;
            if (!self->is_current() || !self->m_input_widget || !self->m_widget->isAncestorOf(self->m_input_widget))
                return;
            if (self->m_frame.serial != serial) {
                self->queue_snapshot(); // An actual invalidation crossed readback.
                return;
            }
            if (image.isNull())
                return; // Await the next native paint, never retry on a timer.
            QPainter painter(&canvas);
            painter.drawImage(target, image);
            painter.end();
            self->cache_snapshot(canvas, bounds);
        });
        return;
    }
    cache_snapshot(canvas, QRect(offset, size));
}

void MCPApprovalSurface::cache_snapshot(QImage const& canvas, QRect bounds)
{
    if (!is_current() || !m_human_validator || !m_human_validator(m_binding, m_frame.serial))
        return;
    auto png = png_for(canvas);
    if (png.isEmpty() || png.size() > 8 * 1024 * 1024) {
        revoke();
        return;
    }
    m_button_regions.clear();
    for (auto const& button : m_buttons) {
        if (button && button->isVisible() && button->isEnabled())
            m_button_regions.append({ button, QRect(button->mapTo(m_widget, QPoint {}), button->size()).translated(bounds.topLeft()) });
    }
    ++m_frame.serial;
    auto candidate = m_frame;
    candidate.png = move(png);
    candidate.dialog_rect = bounds;
    candidate.valid = true;
    candidate.terminal = false;
    m_candidate = move(candidate);
    // Rendering native editors may queue their final layout/focus repaint.
    // Publish only after Qt drains that work. Every actual invalidation clears
    // this candidate. The idle hook only publishes cache, never captures or
    // polls the browser; stale-frame rejection remains unchanged.
}

void MCPApprovalSurface::publish_candidate()
{
    if (!m_candidate.has_value() || !m_widget)
        return;
    // aboutToBlock can precede lower-priority layout/update requests posted
    // by the render or by enabling the original button. Deliver only the
    // already-posted work of this owned tree before exporting its candidate.
    // The normal event filter invalidates it if anything changed; the ensuing
    // native paint queues a fresh snapshot. No scan, frame alias or retry.
    auto self = QPointer { this };
    QVector<QPointer<QWidget>> owned { m_widget };
    for (auto* child : m_widget->findChildren<QWidget*>())
        owned.append(child);
    for (auto event : { QEvent::LayoutRequest, QEvent::UpdateRequest }) {
        for (auto const& widget : owned) {
            if (widget && m_widget && (widget == m_widget || m_widget->isAncestorOf(widget)))
                QApplication::sendPostedEvents(widget, event);
            if (!self)
                return;
        }
    }
    if (!m_candidate.has_value())
        return;
    if (m_input_widget && !m_has_published_frame && (!m_widget->window()->isActiveWindow() || !m_input_widget->hasFocus()))
        return;
    if (!is_current() || !m_human_validator || !m_human_validator(m_binding, m_candidate->serial) || !details_are_complete()) {
        revoke();
        return;
    }
    m_frame = m_candidate.release_value();
    m_has_published_frame = true;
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
        || !JsonValue { binding }.equals(JsonValue { m_binding }) || !m_frame.dialog_rect.contains(point)) {
        return false;
    }
    if (!m_human_validator || !m_human_validator(m_binding, serial)) {
        revoke();
        return false;
    }
    QPointer<QAbstractButton> target;
    for (auto const& region : m_button_regions) {
        if (region.button && region.rect.contains(point)) {
            auto actual = QRect(region.button->mapTo(m_widget, QPoint {}), region.button->size()).translated(m_frame.dialog_rect.topLeft());
            if (actual != region.rect || !region.button->isVisible() || !region.button->isEnabled()) {
                invalidate();
                return false;
            }
            target = region.button;
            break;
        }
    }
    m_last_input_was_interactive = false;
    m_last_click_was_navigation = target == m_previous_details || target == m_next_details;
    QPointer<QWidget> input_target = target.data();
    if (!input_target && m_input_widget && m_input_widget->isVisibleTo(m_widget)
        && QRect(m_input_widget->mapTo(m_widget, QPoint {}), m_input_widget->size()).translated(m_frame.dialog_rect.topLeft()).contains(point)) {
        input_target = m_input_widget;
        m_last_input_was_interactive = true;
        m_last_click_was_navigation = false;
    }
    if (!input_target) {
        return false;
    }
    QScopedValueRollback dispatching(m_dispatching, true);
    m_frame_consumed = true; // Invalidate before dispatch, including reentrant calls.
    QPoint local = input_target->mapFrom(m_widget, point - m_frame.dialog_rect.topLeft());
    QPoint global = input_target->mapToGlobal(local);
    QMouseEvent press(QEvent::MouseButtonPress, local, global, Qt::LeftButton, Qt::LeftButton, Qt::NoModifier);
    QApplication::sendEvent(input_target, &press);
    if (!input_target || !is_current() || !details_are_complete() || !m_human_validator || !m_human_validator(m_binding, serial)) {
        if (target)
            target->setDown(false);
        revoke();
        return false;
    }
    QMouseEvent release(QEvent::MouseButtonRelease, local, global, Qt::LeftButton, Qt::NoButton, Qt::NoModifier);
    QApplication::sendEvent(input_target, &release);
    if (m_last_input_was_interactive) {
        invalidate();
        queue_snapshot();
    }
    // This acknowledges scoped input dispatch, not callback approval/tool success.
    // The normal QMessageBox callback returns to Hub, which rechecks authority.
    return true;
}

bool MCPApprovalSurface::set_input_widget(QWidget& widget, InputSnapshot own_snapshot)
{
    if (m_attached || !m_widget || !m_widget->isAncestorOf(&widget) || m_binding.get_string("kind"sv) != "vault_entry"sv)
        return false;
    m_input_widget = &widget;
    m_input_snapshot = move(own_snapshot);
    return true;
}

void MCPApprovalSurface::input_content_changed()
{
    if (!m_input_widget)
        return;
    invalidate();
    queue_snapshot();
}

bool MCPApprovalSurface::input_if_current(JsonObject const& binding, StringView generation, u64 serial, JsonObject const& input)
{
    m_last_key_was_not_dispatched = false;
    if (m_dispatching || !m_input_widget || !is_current()
        || !m_input_widget->isVisibleTo(m_widget)
        || !JsonValue { binding }.equals(JsonValue { m_binding }) || !m_human_validator || !m_human_validator(m_binding, serial)) {
        return false;
    }
    if (!m_frame.valid || m_frame_consumed || serial != m_frame.serial || generation != m_frame.surface_generation) {
        // An owned repaint crossed the broker's check. This key has not entered
        // Qt; it may wait for a newer capability, never reuse this stale one.
        m_last_key_was_not_dispatched = input.get_string("input_type"sv) == "key"sv;
        return false;
    }
    auto type = input.get_string("input_type"sv);
    QString text;
    int key = 0;
    QPoint wheel_point;
    int wheel_delta = 0;
    if (type == "wheel"sv) {
        auto x = input.get_i32("x"sv);
        auto y = input.get_i32("y"sv);
        auto delta = input.get_i32("delta"sv);
        if (!x.has_value() || !y.has_value() || !delta.has_value() || (*delta != -1 && *delta != 1))
            return false;
        wheel_point = m_input_widget->mapFrom(m_widget, QPoint(*x, *y) - m_frame.dialog_rect.topLeft());
        if (!m_input_widget->rect().contains(wheel_point))
            return false;
        wheel_delta = *delta;
    } else if (type == "text"sv) {
        auto value = input.get_string("text"sv);
        if (!value.has_value() || value->is_empty() || value->bytes().size() > 4096)
            return false;
        text = qstring_from_ak_string(*value);
        for (auto ch : text)
            if ((ch.unicode() < 0x20 && ch != '\n' && ch != '\t') || ch.unicode() == 0x7f)
                return false;
    } else if (type == "key"sv) {
        auto symbol = input.get_u32("keysym"sv);
        if (!symbol.has_value())
            return false;
        switch (*symbol) {
        case 0xff08:
            key = Qt::Key_Backspace;
            break;
        case 0xff09:
            key = Qt::Key_Tab;
            break;
        case 0xff0d:
            key = Qt::Key_Return;
            break;
        case 0xff1b:
            key = Qt::Key_Escape;
            break;
        case 0xff50:
            key = Qt::Key_Home;
            break;
        case 0xff51:
            key = Qt::Key_Left;
            break;
        case 0xff52:
            key = Qt::Key_Up;
            break;
        case 0xff53:
            key = Qt::Key_Right;
            break;
        case 0xff54:
            key = Qt::Key_Down;
            break;
        case 0xff55:
            key = Qt::Key_PageUp;
            break;
        case 0xff56:
            key = Qt::Key_PageDown;
            break;
        case 0xff57:
            key = Qt::Key_End;
            break;
        case 0xffff:
            key = Qt::Key_Delete;
            break;
        default: {
            if (*symbol < 0x01000000 && *symbol > 0xff)
                return false; // X11 function keysyms are not Unicode text.
            char32_t codepoint = *symbol >= 0x01000000 ? *symbol - 0x01000000 : *symbol;
            if (codepoint < 0x20 || codepoint > 0x10ffff || (codepoint >= 0xd800 && codepoint <= 0xdfff) || (codepoint >= 0x7f && codepoint < 0xa0))
                return false;
            text = QString::fromUcs4(&codepoint, 1);
            break;
        }
        }
    } else {
        return false;
    }
    QScopedValueRollback dispatching(m_dispatching, true);
    m_frame_consumed = true;
    m_last_input_was_interactive = true;
    m_last_click_was_navigation = false;
    m_input_widget->setFocus(Qt::OtherFocusReason);
    if (type == "wheel"sv) {
        QWheelEvent event(wheel_point, m_input_widget->mapToGlobal(wheel_point), {}, { 0, -wheel_delta * 120 }, Qt::NoButton, Qt::NoModifier, Qt::NoScrollPhase, false);
        QApplication::sendEvent(m_input_widget, &event);
    } else if (type == "text"sv) {
        QInputMethodEvent event;
        event.setCommitString(text);
        QApplication::sendEvent(m_input_widget, &event);
    } else {
        auto modifiers = input.get_bool("shift"sv).value_or(false) ? Qt::ShiftModifier : Qt::NoModifier;
        QKeyEvent press(QEvent::KeyPress, key, modifiers, text);
        QApplication::sendEvent(m_input_widget, &press);
        if (!m_input_widget || !is_current() || !m_human_validator || !m_human_validator(m_binding, serial)) {
            revoke();
            return false;
        }
        QKeyEvent release(QEvent::KeyRelease, key, modifiers, text);
        QApplication::sendEvent(m_input_widget, &release);
    }
    invalidate();
    queue_snapshot();
    return true;
}

}
