/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/RefCounted.h>
#include <AK/String.h>
#include <AK/Vector.h>
#include <AK/WeakPtr.h>
#include <AK/Weakable.h>
#include <LibURL/URL.h>
#include <LibWebCommon/HTML/CrossProcessId.h>
#include <LibWebView/Forward.h>

namespace WebView {

// An in-process capability, never parsed from a flow, result, page, or disk.
// The original native view grants a source-bound history lease on clean close.
// Operator/container/global permissions are checked afresh on every read.
// FlowStore persistence intentionally omits this capability: reload fails closed.
class FlowHistoryAuthority final
    : public RefCounted<FlowHistoryAuthority>
    , public Weakable<FlowHistoryAuthority> {
    friend class Application;

private:
    FlowHistoryAuthority() = default;

    struct Source {
        URL::URL url;
        String container;
        Web::HTML::CrossProcessId document_id;
        bool operator==(Source const&) const = default;
    };

    String generation;
    String run_id;
    u64 view_id { 0 };
    u64 browsing_session_id { 0 };
    WeakPtr<ViewImplementation> view;
    Vector<Source> sources;
    bool closed { false };
    bool invalidated { false };
    bool supports_closed_history { false };
    bool includes_screenshot { false };
    bool includes_webmcp { false };
};

}
