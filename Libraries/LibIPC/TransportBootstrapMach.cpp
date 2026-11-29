/*
 * Copyright (c) 2026, Aliaksandr Kalenik <kalenik.aliaksandr@gmail.com>
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#include <AK/ByteString.h>
#include <AK/Optional.h>
#include <AK/ScopeGuard.h>
#include <LibCore/MachPort.h>
#include <LibIPC/RustFFI.h>
#include <LibIPC/TransportBootstrapMach.h>
#include <Security/Security.h>
#include <bsm/libbsm.h>
#include <errno.h>
#include <unistd.h>

namespace IPC {

static TransportBootstrapMachPorts adopt_transport_ports(u32 receive_right, u32 send_right)
{
    return TransportBootstrapMachPorts {
        .receive_right = Core::MachPort::adopt_right(receive_right, Core::MachPort::PortRight::Receive),
        .send_right = Core::MachPort::adopt_right(send_right, Core::MachPort::PortRight::Send),
    };
}

ErrorOr<TransportBootstrapMachPorts> bootstrap_transport_from_server_port(Core::MachPort const& server_port, AK::Duration reply_timeout)
{
    u32 receive_right = MACH_PORT_NULL;
    u32 send_right = MACH_PORT_NULL;
    i32 kernel_error = KERN_SUCCESS;
    auto const reply_timeout_in_milliseconds = static_cast<u32>(clamp<i64>(reply_timeout.to_milliseconds(), 0, NumericLimits<u32>::max()));
    switch (FFI::ipc_mach_bootstrap_transport_from_server_port(server_port.port(), reply_timeout_in_milliseconds, &receive_right, &send_right, &kernel_error)) {
    case FFI::BootstrapOutcome::Received:
        return adopt_transport_ports(receive_right, send_right);
    case FFI::BootstrapOutcome::KernelError:
        return Core::mach_error_to_error(kernel_error);
    case FFI::BootstrapOutcome::ServerClosedBeforeReplying:
        return Error::from_string_literal("Mach bootstrap server closed before replying");
    case FFI::BootstrapOutcome::MalformedReply:
        return Error::from_string_literal("Malformed Mach bootstrap reply");
    }
    VERIFY_NOT_REACHED();
}

ErrorOr<TransportBootstrapMachPorts> bootstrap_transport_from_mach_server(StringView server_name)
{
    auto server_port = TRY(Core::MachPort::look_up_from_bootstrap_server(ByteString { server_name }));
    return bootstrap_transport_from_server_port(server_port);
}

static ErrorOr<SecCodeRef> copy_live_same_user_client_code(audit_token_t const& audit_token)
{
    if (audit_token_to_euid(audit_token) != geteuid())
        return Error::from_string_literal("Mach bootstrap client belongs to another user");

    auto audit_data = CFDataCreate(nullptr, reinterpret_cast<UInt8 const*>(&audit_token), sizeof(audit_token));
    if (!audit_data)
        return Error::from_errno(ENOMEM);
    ScopeGuard release_audit_data = [&] { CFRelease(audit_data); };

    void const* attribute_keys[] = { kSecGuestAttributeAudit };
    void const* attribute_values[] = { audit_data };
    auto attributes = CFDictionaryCreate(nullptr, attribute_keys, attribute_values, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    if (!attributes)
        return Error::from_errno(ENOMEM);
    ScopeGuard release_attributes = [&] { CFRelease(attributes); };

    SecCodeRef client_code = nullptr;
    if (SecCodeCopyGuestWithAttributes(nullptr, attributes, kSecCSDefaultFlags, &client_code) != errSecSuccess)
        return Error::from_string_literal("Mach bootstrap client is not a live code object");
    return client_code;
}

static ErrorOr<void> authenticate_on_demand_client(audit_token_t const& audit_token)
{
    auto client_code = TRY(copy_live_same_user_client_code(audit_token));
    ScopeGuard release_client_code = [&] { CFRelease(client_code); };

    SecCodeRef browser_code = nullptr;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &browser_code) != errSecSuccess)
        return Error::from_string_literal("Could not identify the browser code object");
    ScopeGuard release_browser_code = [&] { CFRelease(browser_code); };

    SecStaticCodeRef static_browser_code = nullptr;
    if (SecCodeCopyStaticCode(browser_code, kSecCSDefaultFlags, &static_browser_code) != errSecSuccess)
        return Error::from_string_literal("Could not inspect the browser code identity");
    ScopeGuard release_static_browser_code = [&] { CFRelease(static_browser_code); };

    SecRequirementRef browser_requirement = nullptr;
    if (SecCodeCopyDesignatedRequirement(static_browser_code, kSecCSDefaultFlags, &browser_requirement) != errSecSuccess)
        return Error::from_string_literal("The browser has no designated code requirement");
    ScopeGuard release_browser_requirement = [&] { CFRelease(browser_requirement); };

    // A designated requirement contains the executable's identifier and signing anchor. For ad-hoc local builds it
    // binds to that exact build instead, so both supported signing modes reject differently signed helper binaries.
    if (SecCodeCheckValidity(client_code, kSecCSStrictValidate, browser_requirement) != errSecSuccess)
        return Error::from_string_literal("Mach bootstrap client does not have the browser code identity");
    return {};
}

TransportBootstrapMachServer::OnDemandClientAuthenticator authenticate_on_demand_clients_as(Vector<ByteString> trusted_browser_executables)
{
    return [trusted_browser_executables = move(trusted_browser_executables)](audit_token_t const& audit_token) -> ErrorOr<void> {
        auto client_code = TRY(copy_live_same_user_client_code(audit_token));
        ScopeGuard release_client_code = [&] { CFRelease(client_code); };

        for (auto const& executable : trusted_browser_executables) {
            auto executable_url = CFURLCreateFromFileSystemRepresentation(nullptr, reinterpret_cast<UInt8 const*>(executable.characters()), executable.length(), false);
            if (!executable_url)
                continue;
            ScopeGuard release_executable_url = [&] { CFRelease(executable_url); };

            SecStaticCodeRef expected_code = nullptr;
            if (SecStaticCodeCreateWithPath(executable_url, kSecCSDefaultFlags, &expected_code) != errSecSuccess)
                continue;
            ScopeGuard release_expected_code = [&] { CFRelease(expected_code); };
            if (SecStaticCodeCheckValidity(expected_code, kSecCSStrictValidate, nullptr) != errSecSuccess)
                continue;

            SecRequirementRef expected_requirement = nullptr;
            if (SecCodeCopyDesignatedRequirement(expected_code, kSecCSDefaultFlags, &expected_requirement) != errSecSuccess)
                continue;
            ScopeGuard release_expected_requirement = [&] { CFRelease(expected_requirement); };
            if (SecCodeCheckValidity(client_code, kSecCSStrictValidate, expected_requirement) == errSecSuccess)
                return {};
        }
        return Error::from_string_literal("Mach bootstrap client does not match a trusted browser executable");
    };
}

TransportBootstrapMachServer::TransportBootstrapMachServer()
    : TransportBootstrapMachServer(authenticate_on_demand_client)
{
}

TransportBootstrapMachServer::TransportBootstrapMachServer(OnDemandClientAuthenticator authenticator)
    : m_on_demand_client_authenticator(move(authenticator))
    , m_server(FFI::ipc_mach_bootstrap_server_create())
{
}

TransportBootstrapMachServer::~TransportBootstrapMachServer()
{
    FFI::ipc_mach_bootstrap_server_destroy(m_server);
}

void TransportBootstrapMachServer::register_child_transport(pid_t pid, TransportBootstrapMachPorts ports)
{
    FFI::ipc_mach_bootstrap_server_register_child_transport(m_server, pid, ports.receive_right.release(), ports.send_right.release());
}

ErrorOr<TransportBootstrapMachServer::BootstrapRequestResult> TransportBootstrapMachServer::handle_bootstrap_request(pid_t pid, audit_token_t const& audit_token, Core::MachPort reply_port)
{
    if (pid <= 0 || audit_token_to_pid(audit_token) != pid)
        return Error::from_string_literal("Mach bootstrap pid does not match its audit token");

    Optional<TransportBootstrapMachPorts> child_transport;
    bool is_registered_child = false;
    {
        MutexLocker locker(m_child_registration_mutex);
        u32 receive_right = MACH_PORT_NULL;
        u32 send_right = MACH_PORT_NULL;
        switch (FFI::ipc_mach_bootstrap_server_take_child_transport(m_server, pid, &receive_right, &send_right)) {
        case FFI::ChildTransportStatus::Received:
            child_transport = adopt_transport_ports(receive_right, send_right);
            break;
        case FFI::ChildTransportStatus::Registered:
            is_registered_child = true;
            break;
        case FFI::ChildTransportStatus::NotRegistered:
            break;
        }
    }

    if (child_transport.has_value()) {
        auto ports = child_transport.release_value();
        auto const result = FFI::ipc_mach_bootstrap_send_transport_ports_to_child(reply_port.release(), ports.receive_right.release(), ports.send_right.release());
        if (result != KERN_SUCCESS)
            return Core::mach_error_to_error(result);
        return ChildTransportHandled {};
    }

    if (is_registered_child)
        return Error::from_string_literal("A helper process cannot request an on-demand Mach transport");

    if (!m_on_demand_client_authenticator)
        return Error::from_string_literal("Mach bootstrap has no on-demand client authenticator");
    TRY(m_on_demand_client_authenticator(audit_token));

    u32 receive_right = MACH_PORT_NULL;
    u32 send_right = MACH_PORT_NULL;
    auto const result = FFI::ipc_mach_bootstrap_create_on_demand_local_transport(reply_port.release(), &receive_right, &send_right);
    if (result != KERN_SUCCESS)
        return Core::mach_error_to_error(result);
    return OnDemandTransport { .ports = adopt_transport_ports(receive_right, send_right) };
}

}
