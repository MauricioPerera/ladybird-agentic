/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/IPv4Address.h>
#include <AK/IPv6Address.h>
#include <LibIPC/Decoder.h>
#include <LibIPC/Encoder.h>
#include <LibWebCommon/HTML/NavigationURLPolicy.h>

namespace Web::HTML {

bool navigation_domain_matches_pattern(StringView host, StringView pattern)
{
    auto pat = pattern.trim(" \t\r\n"sv);
    while (pat.ends_with('.'))
        pat = pat.substring_view(0, pat.length() - 1);
    while (host.ends_with('.'))
        host = host.substring_view(0, host.length() - 1);
    if (pat.is_empty() || host.is_empty())
        return false;
    if (pat == "*"sv)
        return true;
    if (pat.starts_with("*."sv)) {
        auto base = pat.substring_view(2);
        if (base.is_empty() || base.contains('*'))
            return false;
        if (host.equals_ignoring_ascii_case(base))
            return true;
        return host.length() > base.length() + 1
            && host.substring_view(host.length() - base.length()).equals_ignoring_ascii_case(base)
            && host[host.length() - base.length() - 1] == '.';
    }
    return host.equals_ignoring_ascii_case(pat);
}

static bool is_private_ipv4_octets(u8 a, u8 b, u8 c, u8 d)
{
    if (a == 0 || a == 10 || a == 127)
        return true;
    if (a == 100 && b >= 64 && b <= 127) // CGNAT 100.64.0.0/10
        return true;
    if (a == 169 && b == 254) // Link-local & cloud metadata 169.254.0.0/16
        return true;
    if (a == 172 && b >= 16 && b <= 31) // RFC1918 172.16.0.0/12
        return true;
    if (a == 192 && b == 0 && c == 0 && d != 9 && d != 10) // IETF protocol assignments, except globally reachable anycast
        return true;
    if (a == 192 && b == 0 && c == 2) // Documentation 192.0.2.0/24
        return true;
    if (a == 192 && b == 168) // RFC1918 192.168.0.0/16
        return true;
    if (a == 192 && b == 88 && c == 99 && d != 2) // Deprecated 6to4 relay anycast block
        return true;
    if (a == 198 && (b == 18 || b == 19)) // Benchmarking 198.18.0.0/15
        return true;
    if (a == 198 && b == 51 && c == 100) // Documentation 198.51.100.0/24
        return true;
    if (a == 203 && b == 0 && c == 113) // Documentation 203.0.113.0/24
        return true;
    if (a >= 224) // Multicast & reserved 224.0.0.0/4+
        return true;
    return false;
}

bool navigation_host_is_private_or_internal(StringView host)
{
    auto clean = host.trim_whitespace();
    while (clean.ends_with('.'))
        clean = clean.substring_view(0, clean.length() - 1);
    if (clean.starts_with('[') && clean.ends_with(']') && clean.length() >= 2)
        clean = clean.substring_view(1, clean.length() - 2);
    if (clean.is_empty())
        return true;

    if (clean.equals_ignoring_ascii_case("localhost"sv)
        || clean.ends_with(".localhost"sv, CaseSensitivity::CaseInsensitive)
        || clean.ends_with(".local"sv, CaseSensitivity::CaseInsensitive)
        || clean.ends_with(".internal"sv, CaseSensitivity::CaseInsensitive)
        || clean.ends_with(".home.arpa"sv, CaseSensitivity::CaseInsensitive))
        return true;

    if (auto ipv4 = IPv4Address::from_string(clean); ipv4.has_value())
        return is_private_ipv4_octets((*ipv4)[0], (*ipv4)[1], (*ipv4)[2], (*ipv4)[3]);

    if (auto ipv6 = IPv6Address::from_string(clean); ipv6.has_value()) {
        if (ipv6->is_zero())
            return true;
        if (ipv6->is_ipv4_mapped()) {
            auto p6 = (*ipv6)[6];
            auto p7 = (*ipv6)[7];
            return is_private_ipv4_octets(static_cast<u8>(p6 >> 8), static_cast<u8>(p6 & 0xff), static_cast<u8>(p7 >> 8), static_cast<u8>(p7 & 0xff));
        }
        bool is_loopback = true;
        for (size_t i = 0; i < 7; ++i) {
            if ((*ipv6)[i] != 0) {
                is_loopback = false;
                break;
            }
        }
        if (is_loopback && (*ipv6)[7] == 1)
            return true;
        auto p0 = (*ipv6)[0];
        if (p0 == 0 && (*ipv6)[1] == 0 && (*ipv6)[2] == 0 && (*ipv6)[3] == 0 && (*ipv6)[4] == 0 && (*ipv6)[5] == 0) // IPv4-compatible ::/96
            return true;
        if (p0 == 0x0064 && (*ipv6)[1] == 0xff9b && (*ipv6)[2] == 0 && (*ipv6)[3] == 0 && (*ipv6)[4] == 0 && (*ipv6)[5] == 0) { // Well-known translation 64:ff9b::/96
            auto p6 = (*ipv6)[6];
            auto p7 = (*ipv6)[7];
            if (is_private_ipv4_octets(static_cast<u8>(p6 >> 8), static_cast<u8>(p6 & 0xff), static_cast<u8>(p7 >> 8), static_cast<u8>(p7 & 0xff)))
                return true;
        }
        if (p0 == 0x0064 && (*ipv6)[1] == 0xff9b && (*ipv6)[2] == 0x0001) // Local-use translation 64:ff9b:1::/48
            return true;
        if (p0 == 0x0100 && (*ipv6)[1] == 0 && (*ipv6)[2] == 0 && (*ipv6)[3] == 0) // Discard-only 100::/64
            return true;
        if (p0 == 0x2001 && (*ipv6)[1] == 0x0002 && (*ipv6)[2] == 0) // Benchmarking 2001:2::/48
            return true;
        if (p0 == 0x2001 && (*ipv6)[1] == 0x0db8) // Documentation 2001:db8::/32
            return true;
        if (p0 == 0x2001 && ((*ipv6)[1] & 0xfff0) == 0x0010) // Deprecated ORCHID 2001:10::/28
            return true;
        if ((p0 & 0xfff0) == 0x3ff0) // Documentation 3fff::/20
            return true;
        if ((p0 & 0xfe00) == 0xfc00) // Unique local fc00::/7
            return true;
        if ((p0 & 0xffc0) == 0xfe80) // Link-local fe80::/10
            return true;
        if ((p0 & 0xffc0) == 0xfec0) // Deprecated site-local fec0::/10
            return true;
        if ((p0 & 0xff00) == 0xff00) // Multicast ff00::/8
            return true;
    }

    return false;
}

bool navigation_url_may_access_private_network(URL::URL const& url, NavigationURLPolicy const& policy)
{
    auto host = url.serialized_host();
    if (host.is_empty())
        return false;

    for (auto const& blocked : policy.blocked_domains) {
        if (navigation_domain_matches_pattern(host, blocked))
            return false;
    }

    if (policy.allow_private_network)
        return true;

    for (auto const& allowed : policy.allowed_domains) {
        auto pattern = allowed.bytes_as_string_view().trim_whitespace();
        if (navigation_domain_matches_pattern(host, pattern))
            return pattern != "*"sv;
    }

    return false;
}

Optional<NavigationURLPolicyError> validate_url_against_navigation_url_policy(URL::URL const& url, NavigationURLPolicy const& policy)
{
    if (url == URL::about_blank())
        return {};

    auto scheme = url.scheme();
    if (scheme != "http"sv && scheme != "https"sv)
        return NavigationURLPolicyError::SchemeBlocked;

    auto host = url.serialized_host();
    if (host.is_empty())
        return NavigationURLPolicyError::EmptyHost;

    for (auto const& blocked : policy.blocked_domains) {
        if (navigation_domain_matches_pattern(host, blocked))
            return NavigationURLPolicyError::BlockedDomain;
    }

    if (!policy.allowed_domains.is_empty()) {
        bool allowed = false;
        for (auto const& pattern : policy.allowed_domains) {
            if (navigation_domain_matches_pattern(host, pattern)) {
                allowed = true;
                break;
            }
        }
        if (!allowed)
            return NavigationURLPolicyError::DomainNotAllowed;
    }

    if (!navigation_url_may_access_private_network(url, policy) && navigation_host_is_private_or_internal(host))
        return NavigationURLPolicyError::PrivateNetwork;

    return {};
}

Optional<NavigationURLPolicyError> validate_redirect_against_navigation_url_policy(URL::URL const& current_url, URL::URL const& redirect_url, NavigationURLPolicy const& policy)
{
    if (auto error = validate_url_against_navigation_url_policy(redirect_url, policy); error.has_value())
        return error;

    if (!policy.require_redirect_origin_approval || current_url.origin().is_same_origin(redirect_url.origin()))
        return {};

    auto redirect_origin = redirect_url.origin();
    if (redirect_origin.is_opaque() || !policy.approved_redirect_origins.contains_slow(redirect_origin.serialize()))
        return NavigationURLPolicyError::RedirectOriginNotApproved;

    return {};
}

}

namespace IPC {

template<>
ErrorOr<void> encode(Encoder& encoder, Web::HTML::NavigationURLPolicy const& policy)
{
    TRY(encoder.encode(policy.allowed_domains));
    TRY(encoder.encode(policy.blocked_domains));
    TRY(encoder.encode(policy.allow_private_network));
    TRY(encoder.encode(policy.require_redirect_origin_approval));
    TRY(encoder.encode(policy.approved_redirect_origins));
    return {};
}

template<>
ErrorOr<Web::HTML::NavigationURLPolicy> decode(Decoder& decoder)
{
    return Web::HTML::NavigationURLPolicy {
        .allowed_domains = TRY(decoder.decode<Vector<String>>()),
        .blocked_domains = TRY(decoder.decode<Vector<String>>()),
        .allow_private_network = TRY(decoder.decode<bool>()),
        .require_redirect_origin_approval = TRY(decoder.decode<bool>()),
        .approved_redirect_origins = TRY(decoder.decode<Vector<String>>()),
    };
}

}
