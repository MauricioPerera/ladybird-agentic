/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <LibTest/TestCase.h>
#include <LibURL/Parser.h>
#include <LibWebCommon/HTML/NavigationURLPolicy.h>

TEST_CASE(navigation_url_policy_checks_every_redirect_target)
{
    Web::HTML::NavigationURLPolicy policy;
    policy.allowed_domains.append("allowed.example"_string);
    policy.blocked_domains.append("blocked.allowed.example"_string);

    auto allowed = URL::Parser::basic_parse("https://allowed.example/start"sv).release_value();
    auto allowed_redirect = URL::Parser::basic_parse("https://allowed.example/final"sv).release_value();
    auto blocked = URL::Parser::basic_parse("https://blocked.allowed.example/side-effect"sv).release_value();
    auto outside_allowlist = URL::Parser::basic_parse("https://outside.example/side-effect"sv).release_value();

    EXPECT(!Web::HTML::validate_redirect_against_navigation_url_policy(allowed, allowed_redirect, policy).has_value());
    EXPECT_EQ(Web::HTML::validate_redirect_against_navigation_url_policy(allowed, blocked, policy), Optional<Web::HTML::NavigationURLPolicyError> { Web::HTML::NavigationURLPolicyError::BlockedDomain });
    EXPECT_EQ(Web::HTML::validate_redirect_against_navigation_url_policy(allowed, outside_allowlist, policy), Optional<Web::HTML::NavigationURLPolicyError> { Web::HTML::NavigationURLPolicyError::DomainNotAllowed });
}

TEST_CASE(navigation_url_policy_blocks_private_redirects)
{
    Web::HTML::NavigationURLPolicy policy;
    auto public_url = URL::Parser::basic_parse("https://public.example/start"sv).release_value();
    auto loopback = URL::Parser::basic_parse("http://127.0.0.1/admin"sv).release_value();

    EXPECT_EQ(Web::HTML::validate_redirect_against_navigation_url_policy(public_url, loopback, policy), Optional<Web::HTML::NavigationURLPolicyError> { Web::HTML::NavigationURLPolicyError::PrivateNetwork });

    policy.allowed_domains.append("127.0.0.1"_string);
    EXPECT(!Web::HTML::validate_redirect_against_navigation_url_policy(public_url, loopback, policy).has_value());
}

TEST_CASE(navigation_url_policy_requires_redirect_origin_approval)
{
    Web::HTML::NavigationURLPolicy policy;
    policy.require_redirect_origin_approval = true;
    policy.approved_redirect_origins.append("https://approved.example"_string);

    auto source = URL::Parser::basic_parse("https://source.example/start"sv).release_value();
    auto same_origin = URL::Parser::basic_parse("https://source.example/final"sv).release_value();
    auto approved = URL::Parser::basic_parse("https://approved.example/final"sv).release_value();
    auto unapproved = URL::Parser::basic_parse("https://unapproved.example/final"sv).release_value();

    EXPECT(!Web::HTML::validate_redirect_against_navigation_url_policy(source, same_origin, policy).has_value());
    EXPECT(!Web::HTML::validate_redirect_against_navigation_url_policy(source, approved, policy).has_value());
    EXPECT_EQ(Web::HTML::validate_redirect_against_navigation_url_policy(source, unapproved, policy), Optional<Web::HTML::NavigationURLPolicyError> { Web::HTML::NavigationURLPolicyError::RedirectOriginNotApproved });
}
