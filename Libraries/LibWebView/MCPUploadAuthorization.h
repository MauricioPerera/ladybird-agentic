/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/String.h>
#include <LibURL/Origin.h>
#include <LibWebCommon/HTML/CrossProcessId.h>

namespace WebView {

struct MCPUploadAuthorization {
    Web::HTML::CrossProcessId document_id;
    URL::Origin origin;
    String container;

    bool matches(Web::HTML::CrossProcessId active_document_id, URL::Origin const& effective_origin, StringView active_container) const
    {
        return document_id == active_document_id && origin.is_same_origin(effective_origin) && container == active_container;
    }
};

}
