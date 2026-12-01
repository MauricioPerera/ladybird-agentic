/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/Optional.h>
#include <AK/String.h>
#include <AK/StringView.h>
#include <AK/Vector.h>
#include <LibIPC/Forward.h>
#include <LibURL/URL.h>
#include <LibWebCommon/Export.h>

namespace Web::HTML {

// A browser-supplied policy carried by an automation-initiated navigation request.
struct NavigationURLPolicy {
    Vector<String> allowed_domains {};
    Vector<String> blocked_domains {};
    bool allow_private_network { false };
    bool require_redirect_origin_approval { false };
    Vector<String> approved_redirect_origins {};
};

enum class NavigationURLPolicyError {
    SchemeBlocked,
    EmptyHost,
    BlockedDomain,
    DomainNotAllowed,
    PrivateNetwork,
    RedirectOriginNotApproved,
};

WEBCOMMON_API bool navigation_domain_matches_pattern(StringView host, StringView pattern);
WEBCOMMON_API bool navigation_host_is_private_or_internal(StringView host);
WEBCOMMON_API bool navigation_url_may_access_private_network(URL::URL const&, NavigationURLPolicy const&);
WEBCOMMON_API Optional<NavigationURLPolicyError> validate_url_against_navigation_url_policy(URL::URL const&, NavigationURLPolicy const&);
WEBCOMMON_API Optional<NavigationURLPolicyError> validate_redirect_against_navigation_url_policy(URL::URL const& current_url, URL::URL const& redirect_url, NavigationURLPolicy const&);

}

namespace IPC {

template<>
WEBCOMMON_API ErrorOr<void> encode(Encoder&, Web::HTML::NavigationURLPolicy const&);

template<>
WEBCOMMON_API ErrorOr<Web::HTML::NavigationURLPolicy> decode(Decoder&);

}
