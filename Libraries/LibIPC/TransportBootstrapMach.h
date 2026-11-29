/*
 * Copyright (c) 2026, Aliaksandr Kalenik <kalenik.aliaksandr@gmail.com>
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

#pragma once

#include <AK/Platform.h>
#include <AK/StringView.h>
#include <AK/Time.h>
#include <AK/Variant.h>

#if !defined(AK_OS_MACH)
#    error "TransportBootstrapMach is only available on Mach platforms"
#endif

#include <AK/HashTable.h>
#include <AK/Mutex.h>
#include <LibCore/MachPort.h>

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
    TransportBootstrapMachServer();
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
    //     transport that the child is gone. The pid remains registered after that request so the child cannot ask for
    //     an on-demand transport. A child that exits is unregistered from a thread of our own.
    void register_child_transport(pid_t, TransportBootstrapMachPorts);
    // For a child that has ended, whether or not it asked for its transport.
    void unregister_child_transport(pid_t);
    ErrorOr<BootstrapRequestResult> handle_bootstrap_request(pid_t, Core::MachPort reply_port);

private:
    Mutex m_child_registration_mutex;
    HashTable<pid_t> m_registered_child_pids;
    FFI::BootstrapServer* m_server { nullptr };
};

}
