/*
 * Copyright (c) 2026, Aliaksandr Kalenik <kalenik.aliaksandr@gmail.com>
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/ByteString.h>
#include <AK/Platform.h>
#include <AK/StringView.h>
#include <AK/Time.h>
#include <AK/Variant.h>

#if !defined(AK_OS_MACH)
#    error "TransportBootstrapMach is only available on Mach platforms"
#endif

#include <AK/Function.h>
#include <AK/Mutex.h>
#include <AK/Vector.h>
#include <LibCore/MachPort.h>
#include <LibIPC/MachBootstrapMessages.h>

namespace IPC {

namespace FFI {

struct BootstrapServer;

}

struct TransportBootstrapMachPorts {
    Core::MachPort receive_right;
    Core::MachPort send_right;
};

ErrorOr<TransportBootstrapMachPorts> bootstrap_transport_from_mach_server(StringView server_name);
ErrorOr<TransportBootstrapMachPorts> bootstrap_transport_from_server_port(Core::MachPort const& server_port, AK::Duration reply_timeout = AK::Duration::from_seconds(5));

class TransportBootstrapMachServer {
    AK_MAKE_NONCOPYABLE(TransportBootstrapMachServer);

public:
    using OnDemandClientAuthenticator = Function<ErrorOr<void>(audit_token_t const&)>;

    TransportBootstrapMachServer();
    // Allows focused tests to supply deterministic authorization outcomes without invoking code-signing services.
    explicit TransportBootstrapMachServer(OnDemandClientAuthenticator);
    ~TransportBootstrapMachServer();

    struct ChildTransportHandled {
    };
    struct OnDemandTransport {
        TransportBootstrapMachPorts ports;
    };
    using BootstrapRequestResult = Variant<ChildTransportHandled, OnDemandTransport>;

    // Hold this lock across process spawn and child transport registration so a
    // child bootstrap request cannot observe an unregistered pid.
    Mutex& child_registration_lock() { return m_child_registration_mutex; }

    // Must be called while holding child_registration_lock().
    // NB: Until the child asks for its ports, we hold them ourselves, so nothing would tell the other end of the
    //     transport that the child is gone. The identity remains registered after that request so the child cannot ask
    //     for an on-demand transport. A serial-matched OS exit notification removes it from a thread of our own.
    void register_child_transport(pid_t, TransportBootstrapMachPorts);
    ErrorOr<BootstrapRequestResult> handle_bootstrap_request(pid_t, audit_token_t const&, Core::MachPort reply_port);

private:
    Mutex m_child_registration_mutex;
    OnDemandClientAuthenticator m_on_demand_client_authenticator;
    FFI::BootstrapServer* m_server { nullptr };
};

// Creates a policy that accepts the same-user live process only when it satisfies the designated requirement of one
// of the trusted browser executables. This supports servers such as WebDriver that run outside the browser executable.
TransportBootstrapMachServer::OnDemandClientAuthenticator authenticate_on_demand_clients_as(Vector<ByteString> trusted_browser_executables);

}
