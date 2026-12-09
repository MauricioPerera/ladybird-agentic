/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

//! IPC dispatch loop for the WebRTCClient service.
//!
//! Reads `WebRTCClientServer` messages off a `libipc_rust` transport,
//! dispatches each to a handler that drives `webrtc-rs`, and emits
//! `WebRTCClientClient` events (state changes, on_track, ICE candidates,
//! per-request completion replies). Promise-shaped commands carry a
//! `request_id` that the host correlates with a stored promise on its end.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Result, anyhow};
use libipc_rust::EndpointMessage;
use tokio::sync::{Mutex as AsyncMutex, mpsc, oneshot, watch};
use webrtc::data_channel::RTCDataChannel;
use webrtc::data_channel::data_channel_init::RTCDataChannelInit;
use webrtc::ice::candidate::CandidateType;
use webrtc::ice::url::{ProtoType, SchemeType, Url};
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::stats::{ICECandidateStats, StatsReport, StatsReportType};
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;

use crate::peer::{LocalNetwork, build_api};

use crate::ipc::{
    ServerMessage as Message, Transport, client as Client, server as Server, to_optional_string, to_string,
};

type SharedWriter = Arc<Transport>;

// A page controls everything below, so these bound what one renderer can make its helper hold.
const MAX_PEER_CONNECTIONS: usize = 256;
const MAX_TRANSCEIVERS: usize = 1024;
const MAX_AUDIO_SENDERS: usize = 1024;
const MAX_VIDEO_SENDERS: usize = 1024;
const MAX_DATA_CHANNELS: usize = 1024;
const MAX_ICE_SERVER_URLS: usize = 32;
// Data a channel may have waiting to go out. A page that sends more than this is closed rather than buffered.
const MAX_DATA_CHANNEL_BUFFERED_AMOUNT: usize = 16 * 1024 * 1024;
// Messages waiting for the renderer to read them. Past this, incoming media is dropped and data channels are closed,
// so a peer can't grow the helper's memory while the renderer is stalled.
const MAX_PENDING_OUTGOING_MESSAGES: usize = 2048;
// Messages from the renderer waiting to be handled. Past this, the renderer's sends wait instead.
const INCOMING_QUEUE_CAPACITY: usize = 256;
// Requests waiting behind a connection's host lookups. Past this, they're dropped.
const MAX_DEFERRED_REQUESTS: usize = 4 * INCOMING_QUEUE_CAPACITY;
const HOST_LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);
const TEARDOWN_TIMEOUT: Duration = Duration::from_secs(2);

/// Whether the browser lets this helper use the network at all. It doesn't when a proxy is configured, since none of
/// WebRTC's traffic could go through it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NetworkAccess {
    Allowed,
    Denied,
}

struct AudioSender {
    pc_id: u64,
    sender: Arc<webrtc::rtp_transceiver::rtp_sender::RTCRtpSender>,
    // The host encodes (and possibly encrypts, as Discord's DAVE transform does) each frame, so its bytes go straight
    // onto the wire.
    track: Arc<TrackLocalStaticSample>,
}

struct VideoSender {
    pc_id: u64,
    sender: Arc<webrtc::rtp_transceiver::rtp_sender::RTCRtpSender>,
    track: Arc<TrackLocalStaticSample>,
}

fn normalize_video_mime(mime: &str) -> String {
    let trimmed = mime.trim();
    if trimmed.eq_ignore_ascii_case("video/vp8") {
        webrtc::api::media_engine::MIME_TYPE_VP8.to_owned()
    } else if trimmed.eq_ignore_ascii_case("video/vp9") {
        webrtc::api::media_engine::MIME_TYPE_VP9.to_owned()
    } else if trimmed.eq_ignore_ascii_case("video/h264") {
        webrtc::api::media_engine::MIME_TYPE_H264.to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn negotiated_video_mimes_for_transceiver(
    remote: Option<&RTCSessionDescription>,
    target_mid: Option<&str>,
) -> Vec<String> {
    let Some(sdp) = remote.map(|desc| desc.sdp.as_str()) else {
        return Vec::new();
    };

    let mut in_video = false;
    let mut section_mid: Option<&str> = None;
    let mut formats: Vec<&str> = Vec::new();
    let mut pt_to_mime: HashMap<&str, String> = HashMap::new();

    let flush_section = |in_video: bool,
                         section_mid: Option<&str>,
                         formats: &[&str],
                         pt_to_mime: &HashMap<&str, String>|
     -> Option<Vec<String>> {
        if !in_video {
            return None;
        }
        if let Some(expected_mid) = target_mid
            && section_mid != Some(expected_mid)
        {
            return None;
        }
        let mut mimes = Vec::new();
        for pt in formats {
            if let Some(mime) = pt_to_mime.get(pt)
                && !mimes
                    .iter()
                    .any(|existing: &String| existing.eq_ignore_ascii_case(mime))
            {
                mimes.push(mime.clone());
            }
        }
        (!mimes.is_empty()).then_some(mimes)
    };

    for raw_line in sdp.lines() {
        let line = raw_line.trim();
        if line.starts_with("m=") {
            if let Some(found) = flush_section(in_video, section_mid, &formats, &pt_to_mime) {
                return found;
            }
            in_video = line.starts_with("m=video ");
            section_mid = None;
            formats.clear();
            pt_to_mime.clear();
            if in_video {
                formats.extend(line.split_ascii_whitespace().skip(3));
            }
            continue;
        }
        if !in_video {
            continue;
        }
        if let Some(mid) = line.strip_prefix("a=mid:") {
            section_mid = Some(mid.trim());
        } else if let Some(rest) = line.strip_prefix("a=rtpmap:") {
            let mut parts = rest.split_ascii_whitespace();
            let (Some(pt), Some(codec_spec)) = (parts.next(), parts.next()) else {
                continue;
            };
            let codec_name = codec_spec.split('/').next().unwrap_or("").trim();
            if codec_name.is_empty()
                || codec_name.eq_ignore_ascii_case("rtx")
                || codec_name.eq_ignore_ascii_case("red")
                || codec_name.eq_ignore_ascii_case("ulpfec")
            {
                continue;
            }
            pt_to_mime.insert(pt, normalize_video_mime(&format!("video/{codec_name}")));
        }
    }

    flush_section(in_video, section_mid, &formats, &pt_to_mime).unwrap_or_default()
}

fn select_video_send_codecs(requested_mime: &str, negotiated_media: &[String]) -> Vec<String> {
    use webrtc::api::media_engine::{MIME_TYPE_H264, MIME_TYPE_VP8, MIME_TYPE_VP9};
    let preferred_supported = [MIME_TYPE_VP8, MIME_TYPE_H264, MIME_TYPE_VP9];
    let mut result: Vec<String> = Vec::new();
    let mut push_unique = |mime: &str| {
        if !mime.is_empty() && !result.iter().any(|existing| existing.eq_ignore_ascii_case(mime)) {
            result.push(mime.to_owned());
        }
    };

    let requested = requested_mime.trim();
    let is_auto = requested.is_empty() || requested.eq_ignore_ascii_case("auto");
    if !is_auto {
        let normalized_req = normalize_video_mime(requested);
        if negotiated_media.is_empty()
            || negotiated_media
                .iter()
                .any(|mime| mime.eq_ignore_ascii_case(&normalized_req))
        {
            push_unique(&normalized_req);
            for mime in negotiated_media {
                if preferred_supported.iter().any(|s| s.eq_ignore_ascii_case(mime)) {
                    push_unique(mime);
                }
            }
            return result;
        }
        for supported in preferred_supported {
            if negotiated_media.iter().any(|m| m.eq_ignore_ascii_case(supported)) {
                push_unique(supported);
            }
        }
        push_unique(&normalized_req);
        return result;
    }

    if !negotiated_media.is_empty() {
        for supported in preferred_supported {
            if negotiated_media.iter().any(|m| m.eq_ignore_ascii_case(supported)) {
                push_unique(supported);
            }
        }
    }
    for supported in preferred_supported {
        push_unique(supported);
    }
    result
}

struct PlaceholderVideoTrack {
    id: String,
    stream_id: String,
}

impl webrtc::track::track_local::TrackLocal for PlaceholderVideoTrack {
    #[allow(clippy::elidable_lifetime_names)]
    fn bind<'life0, 'life1, 'async_trait>(
        &'life0 self,
        t: &'life1 webrtc::track::track_local::TrackLocalContext,
    ) -> Pin<
        Box<
            dyn Future<Output = webrtc::error::Result<webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecParameters>>
                + Send
                + 'async_trait,
        >,
    >
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        use webrtc::api::media_engine::MIME_TYPE_VP8;
        use webrtc::rtp_transceiver::rtp_codec::{RTCRtpCodecCapability, RTCRtpCodecParameters};
        let codec = t
            .codec_parameters()
            .iter()
            .find(|c| c.capability.mime_type.eq_ignore_ascii_case("video/VP8"))
            .cloned()
            .or_else(|| {
                t.codec_parameters()
                    .iter()
                    .find(|c| c.capability.mime_type.eq_ignore_ascii_case("video/H264"))
                    .cloned()
            })
            .or_else(|| {
                t.codec_parameters()
                    .iter()
                    .find(|c| {
                        let mime = c.capability.mime_type.as_str();
                        !mime.eq_ignore_ascii_case("video/rtx")
                            && !mime.eq_ignore_ascii_case("video/red")
                            && !mime.eq_ignore_ascii_case("video/ulpfec")
                    })
                    .cloned()
            })
            .or_else(|| t.codec_parameters().first().cloned())
            .unwrap_or_else(|| RTCRtpCodecParameters {
                capability: RTCRtpCodecCapability {
                    mime_type: MIME_TYPE_VP8.to_owned(),
                    clock_rate: 90000,
                    ..Default::default()
                },
                payload_type: 96,
                ..Default::default()
            });
        Box::pin(async move { Ok(codec) })
    }

    #[allow(clippy::elidable_lifetime_names)]
    fn unbind<'life0, 'life1, 'async_trait>(
        &'life0 self,
        _: &'life1 webrtc::track::track_local::TrackLocalContext,
    ) -> Pin<Box<dyn Future<Output = webrtc::error::Result<()>> + Send + 'async_trait>>
    where
        'life0: 'async_trait,
        'life1: 'async_trait,
        Self: 'async_trait,
    {
        Box::pin(async { Ok(()) })
    }

    fn id(&self) -> &str {
        &self.id
    }

    fn rid(&self) -> Option<&str> {
        None
    }

    fn stream_id(&self) -> &str {
        &self.stream_id
    }

    fn kind(&self) -> webrtc::rtp_transceiver::rtp_codec::RTPCodecType {
        webrtc::rtp_transceiver::rtp_codec::RTPCodecType::Video
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

#[derive(Default)]
struct Registry {
    // Every id the renderer has created a connection under and not closed yet, including those still waiting for
    // their host lookups, which aren't in pcs yet.
    pc_ids: HashSet<u64>,
    pcs: HashMap<u64, Arc<RTCPeerConnection>>,
    data_channels: HashMap<u64, Arc<RTCDataChannel>>,
    audio_senders: HashMap<u64, AudioSender>,
    video_senders: HashMap<u64, VideoSender>,
    channel_owners: HashMap<u64, u64>,
    transceivers: HashMap<u64, (u64, Arc<webrtc::rtp_transceiver::RTCRtpTransceiver>)>,
}

impl Registry {
    fn remove_data_channel(&mut self, channel_id: u64) -> Option<Arc<RTCDataChannel>> {
        self.channel_owners.remove(&channel_id);
        self.data_channels.remove(&channel_id)
    }
}

/// Host names the renderer is looking up for us, by request id.
#[derive(Default)]
struct HostLookups {
    next_request_id: AtomicU64,
    pending: std::sync::Mutex<HashMap<u64, oneshot::Sender<Vec<String>>>>,
}

impl HostLookups {
    fn pending(&self) -> std::sync::MutexGuard<'_, HashMap<u64, oneshot::Sender<Vec<String>>>> {
        self.pending.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn start(&self) -> (u64, oneshot::Receiver<Vec<String>>) {
        let request_id = self.next_request_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        self.pending().insert(request_id, sender);
        (request_id, receiver)
    }

    fn finish(&self, request_id: u64, addresses: Vec<String>) {
        if let Some(sender) = self.pending().remove(&request_id) {
            let _ = sender.send(addresses);
        }
    }

    fn forget(&self, request_id: u64) {
        self.pending().remove(&request_id);
    }

    fn cancel_all(&self) {
        self.pending().clear();
    }
}

struct State {
    network_access: NetworkAccess,
    registry: AsyncMutex<Registry>,
    writer: SharedWriter,
    next_remote_channel_id: AtomicU64,
    host_lookups: HostLookups,
}

impl State {
    fn new(writer: SharedWriter, network_access: NetworkAccess) -> Self {
        Self {
            network_access,
            registry: AsyncMutex::new(Registry::default()),
            writer,
            // Remote-opened channel ids start past the u32 range so they don't collide with
            // host-allocated ids on either side. The host uses the lower range.
            next_remote_channel_id: AtomicU64::new(1u64 << 32),
            host_lookups: HostLookups::default(),
        }
    }

    fn renderer_is_behind(&self) -> bool {
        self.writer.pending_message_count() > MAX_PENDING_OUTGOING_MESSAGES
    }
}

/// A request in the dispatch loop, or the creation of a connection whose request was already answered.
enum Deferred {
    Message(Message),
    Create(u64, PeerConfiguration),
}

async fn wait_for_disconnect(disconnected: &watch::Receiver<bool>) {
    let mut disconnected = disconnected.clone();
    let _ = disconnected.wait_for(|disconnected| *disconnected).await;
}

/// Run the dispatch loop on the given transport. Returns when the peer
/// disconnects or an unrecoverable error occurs.
pub async fn run(transport: Transport, network_access: NetworkAccess) -> Result<()> {
    let transport: SharedWriter = Arc::new(transport);
    let reader = transport.clone();
    let state = Arc::new(State::new(transport, network_access));

    let (message_sender, mut messages) = mpsc::channel::<Message>(INCOMING_QUEUE_CAPACITY);
    let (disconnect_sender, disconnected) = watch::channel(false);
    let weak_state = Arc::downgrade(&state);
    std::thread::spawn(move || {
        while let Some(message) = reader.receive() {
            let (bytes, attachments) = message.into_parts();
            let message = match Message::decode(bytes.as_ref(), attachments) {
                Ok(message) => message,
                Err(error) => {
                    log::warn!("refusing a message: {error:?}");
                    continue;
                }
            };
            // A handler in the dispatch loop may be waiting on this answer, so it can't wait in line behind it.
            if let Message::ResolvedHost(response) = message {
                if let Some(state) = weak_state.upgrade() {
                    let addresses = response.addresses.into_iter().map(to_string).collect();
                    state.host_lookups.finish(response.request_id, addresses);
                }
                continue;
            }
            if message_sender.blocking_send(message).is_err() {
                break;
            }
        }
        log::info!("peer disconnected");
        let _ = disconnect_sender.send(true);
    });

    // A connection whose ICE servers need host lookups waits for the renderer to answer them, so the loop keeps
    // reading meanwhile: the renderer may be blocked on a synchronous request of its own, which would hold up those
    // answers. The other requests wait in line behind the connection, so that everything still happens in the order
    // the renderer asked for it.
    let mut pending_creation: Option<Pin<Box<dyn Future<Output = Result<()>> + Send + '_>>> = None;
    let mut deferred: VecDeque<Deferred> = VecDeque::new();

    // Nothing is left to answer once the renderer is gone, so a handler that's stuck must not keep the helper alive.
    loop {
        let next = match pending_creation.is_none().then(|| deferred.pop_front()).flatten() {
            Some(next) => next,
            None => tokio::select! {
                biased;
                () = wait_for_disconnect(&disconnected) => break,
                result = async { pending_creation.as_mut().expect("a creation is pending").await }, if pending_creation.is_some() => {
                    pending_creation = None;
                    if let Err(error) = result {
                        log::warn!("handler error: {error:?}");
                    }
                    continue;
                },
                message = messages.recv() => match message {
                    Some(message) => Deferred::Message(message),
                    None => break,
                },
            },
        };

        let next = match next {
            // The renderer waits for the answer, so only the creation itself can wait in line.
            Deferred::Message(Message::CreatePeerConnection(req)) => {
                match begin_peer_connection(&state, req.pc_id, req.configuration).await {
                    Ok(Some(configuration)) => Deferred::Create(req.pc_id, configuration),
                    Ok(None) => continue,
                    Err(error) => {
                        log::warn!("handler error: {error:?}");
                        continue;
                    }
                }
            }
            next => next,
        };

        let renderer_waits = matches!(
            next,
            Deferred::Message(Message::InitTransport(_) | Message::GetSenderSsrc(_))
        );
        if pending_creation.is_some() && !renderer_waits {
            if deferred.len() >= MAX_DEFERRED_REQUESTS {
                log::warn!("dropping a request: too many are waiting for a peer connection's host lookups");
                continue;
            }
            deferred.push_back(next);
            continue;
        }

        let handled: Pin<Box<dyn Future<Output = Result<()>> + Send + '_>> = match next {
            Deferred::Create(pc_id, configuration) if needs_host_lookups(&configuration) => {
                pending_creation = Some(Box::pin(create_peer_connection(&state, pc_id, configuration)));
                continue;
            }
            Deferred::Create(pc_id, configuration) => Box::pin(create_peer_connection(&state, pc_id, configuration)),
            Deferred::Message(message) => Box::pin(dispatch(&state, message)),
        };
        tokio::select! {
            biased;
            () = wait_for_disconnect(&disconnected) => break,
            result = handled => if let Err(error) = result {
                log::warn!("handler error: {error:?}");
            },
        }
    }
    drop(pending_creation);

    state.host_lookups.cancel_all();
    let teardown = async {
        let peers = {
            let mut registry = state.registry.lock().await;
            registry.audio_senders.clear();
            registry.data_channels.clear();
            registry.channel_owners.clear();
            registry.transceivers.clear();
            std::mem::take(&mut registry.pcs)
        };
        for (_, peer) in peers {
            let _ = peer.close().await;
        }
    };
    if tokio::time::timeout(TEARDOWN_TIMEOUT, teardown).await.is_err() {
        log::warn!("gave up closing peer connections");
    }
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
enum HostCandidates {
    Exposed,
    Obfuscated,
}

#[derive(serde::Deserialize)]
struct HostConfiguration {
    ice_servers: Vec<RTCIceServer>,
    ice_transport_policy: String,
    bundle_policy: String,
    ice_candidate_pool_size: u8,
    host_candidates: HostCandidates,
}

struct PeerConfiguration {
    configuration: RTCConfiguration,
    local_network: LocalNetwork,
}

fn parse_configuration(json: &str, network_access: NetworkAccess) -> Result<PeerConfiguration> {
    use webrtc::peer_connection::policy::bundle_policy::RTCBundlePolicy;
    let host: HostConfiguration = serde_json::from_str(json)?;
    let mut configuration = RTCConfiguration {
        ice_servers: validate_ice_servers(host.ice_servers)?,
        ice_transport_policy: match host.ice_transport_policy.as_str() {
            "relay" => RTCIceTransportPolicy::Relay,
            "all" => RTCIceTransportPolicy::All,
            _ => return Err(anyhow!("Invalid ICE transport policy")),
        },
        bundle_policy: match host.bundle_policy.as_str() {
            "balanced" => RTCBundlePolicy::Balanced,
            "max-compat" => RTCBundlePolicy::MaxCompat,
            "max-bundle" => RTCBundlePolicy::MaxBundle,
            _ => return Err(anyhow!("Invalid bundle policy")),
        },
        ice_candidate_pool_size: host.ice_candidate_pool_size,
        ..Default::default()
    };
    let local_network = match (network_access, host.host_candidates) {
        // Relaying through no servers gathers no candidates, so ICE never enumerates interfaces or opens a socket.
        (NetworkAccess::Denied, _) => {
            configuration.ice_servers.clear();
            configuration.ice_transport_policy = RTCIceTransportPolicy::Relay;
            LocalNetwork::Unavailable
        }
        (NetworkAccess::Allowed, HostCandidates::Exposed) => LocalNetwork::Exposed,
        (NetworkAccess::Allowed, HostCandidates::Obfuscated) => LocalNetwork::Obfuscated,
    };
    Ok(PeerConfiguration {
        configuration,
        local_network,
    })
}

/// Keeps the ICE servers this helper can reach: STUN and TURN over UDP, which is all ICE gathers. Like Chromium, it
/// refuses ports below 1024 other than those of DNS, HTTP and HTTPS, so pages can't aim STUN and TURN traffic at
/// local services.
fn validate_ice_servers(servers: Vec<RTCIceServer>) -> Result<Vec<RTCIceServer>> {
    if servers.iter().map(|server| server.urls.len()).sum::<usize>() > MAX_ICE_SERVER_URLS {
        return Err(anyhow!("Too many ICE server URLs"));
    }
    let mut validated = Vec::new();
    for mut server in servers {
        let mut urls = Vec::new();
        for raw in &server.urls {
            let url = Url::parse_url(raw).map_err(|error| anyhow!("Invalid ICE server URL '{raw}': {error}"))?;
            let reachable = match url.scheme {
                SchemeType::Stun => true,
                SchemeType::Turn => url.proto == ProtoType::Udp,
                _ => false,
            };
            if !reachable {
                log::warn!("ignoring ICE server '{raw}': only STUN and TURN over UDP are supported");
                continue;
            }
            if url.port < 1024 && !matches!(url.port, 53 | 80 | 443) {
                log::warn!("ignoring ICE server '{raw}' on a restricted port");
                continue;
            }
            urls.push(raw.clone());
        }
        if !urls.is_empty() {
            server.urls = urls;
            validated.push(server);
        }
    }
    Ok(validated)
}

/// Looks host names up through the renderer, which asks RequestServer, so that the browser's DNS settings apply. The
/// dispatch loop waits for the answers, so the lookups all run at once under one deadline.
async fn look_up_hosts(state: &State, hosts: HashSet<String>) -> HashMap<String, Vec<Ipv4Addr>> {
    let mut lookups = Vec::new();
    for host in hosts {
        let (request_id, response) = state.host_lookups.start();
        let request = Client::ResolveHost {
            request_id,
            host: host.clone().into(),
        };
        if send(&state.writer, &request).is_err() {
            state.host_lookups.forget(request_id);
            continue;
        }
        lookups.push((host, request_id, response));
    }

    let deadline = tokio::time::Instant::now() + HOST_LOOKUP_TIMEOUT;
    let mut addresses_by_host = HashMap::new();
    for (host, request_id, response) in lookups {
        let Ok(Ok(addresses)) = tokio::time::timeout_at(deadline, response).await else {
            state.host_lookups.forget(request_id);
            log::warn!("looking up '{host}' failed");
            continue;
        };
        // ICE only gathers over IPv4.
        let addresses = addresses
            .iter()
            .filter_map(|address| match address.parse::<IpAddr>() {
                Ok(IpAddr::V4(address)) => Some(address),
                _ => None,
            })
            .collect();
        addresses_by_host.insert(host, addresses);
    }
    addresses_by_host
}

/// Replaces the host names in ICE server URLs with their addresses, since webrtc-rs would look them up with the
/// system's resolver.
async fn resolve_ice_servers(state: &State, servers: Vec<RTCIceServer>) -> Vec<RTCIceServer> {
    let hosts = servers
        .iter()
        .flat_map(|server| &server.urls)
        .filter_map(|raw| Url::parse_url(raw).ok())
        .filter(|url| url.host.parse::<IpAddr>().is_err())
        .map(|url| url.host)
        .collect();
    let addresses_by_host = look_up_hosts(state, hosts).await;

    let mut resolved = Vec::new();
    for mut server in servers {
        let mut urls = Vec::new();
        for raw in &server.urls {
            let Ok(mut url) = Url::parse_url(raw) else {
                continue;
            };
            match url.host.parse::<IpAddr>() {
                Ok(IpAddr::V4(_)) => urls.push(raw.clone()),
                Ok(IpAddr::V6(_)) => log::warn!("ignoring ICE server '{raw}': ICE only gathers over IPv4"),
                Err(_) => {
                    for address in addresses_by_host.get(&url.host).into_iter().flatten() {
                        url.host = address.to_string();
                        urls.push(url.to_string());
                    }
                }
            }
        }
        if !urls.is_empty() {
            server.urls = urls;
            resolved.push(server);
        }
    }
    resolved
}

/// Whether a remote candidate names its host, which webrtc-rs would look up with the system's resolver. mDNS names
/// are fine, since they're resolved on the local network.
fn candidate_needs_name_resolution(candidate: &str) -> bool {
    let candidate = candidate.strip_prefix("a=").unwrap_or(candidate);
    let Some(address) = candidate.split_ascii_whitespace().nth(4) else {
        return false;
    };
    address.parse::<IpAddr>().is_err() && !address.to_ascii_lowercase().ends_with(".local")
}

/// Whether a remote candidate names a transport protocol that webrtc-rs's ICE agent does not support
/// (such as legacy `ssltcp` relay candidates sent by Google Meet).
fn candidate_has_unsupported_transport(candidate: &str) -> bool {
    let candidate = candidate.strip_prefix("a=").unwrap_or(candidate);
    let Some(transport) = candidate.split_ascii_whitespace().nth(2) else {
        return false;
    };
    transport.eq_ignore_ascii_case("ssltcp")
}

/// Whether a remote candidate targets a restricted service port (< 1024 other than DNS/HTTP/HTTPS) or
/// a link-local/unspecified address such as cloud metadata endpoints.
/// Loopback addresses on ephemeral ports (>= 1024) remain allowed so local loopback peers continue working.
fn candidate_targets_restricted_endpoint(candidate: &str) -> bool {
    let candidate = candidate.strip_prefix("a=").unwrap_or(candidate);
    let mut parts = candidate.split_ascii_whitespace();
    let Some(address) = parts.nth(4) else {
        return false;
    };
    let Some(port_str) = parts.next() else {
        return false;
    };
    if port_str
        .parse::<u16>()
        .is_ok_and(|port| port < 1024 && !matches!(port, 53 | 80 | 443))
    {
        return true;
    }
    if let Ok(ip) = address.parse::<IpAddr>() {
        let mapped_v4 = match ip {
            IpAddr::V4(v4) => Some(v4),
            IpAddr::V6(v6) => {
                if v6.is_unspecified() || v6.is_multicast() || (v6.segments()[0] & 0xffc0) == 0xfe80 {
                    return true;
                }
                v6.to_ipv4_mapped()
            }
        };
        if let Some(v4) = mapped_v4
            && (v4.is_unspecified() || v4.is_link_local() || v4.is_broadcast() || v4.is_multicast())
        {
            return true;
        }
    }
    false
}

/// Drops the candidates in a remote description that only a DNS lookup could resolve or that target restricted endpoints.
fn remove_candidates_needing_name_resolution(sdp: &str) -> String {
    let mut result = String::with_capacity(sdp.len());
    for line in sdp.split_inclusive('\n') {
        if line.starts_with("a=candidate:") {
            let trimmed = line.trim_end();
            if candidate_needs_name_resolution(trimmed) {
                log::debug!("ignoring a remote candidate with a host name: {trimmed}");
                continue;
            }
            if candidate_targets_restricted_endpoint(trimmed) {
                log::warn!("ignoring restricted remote candidate in SDP: {trimmed}");
                continue;
            }
        }
        result.push_str(line);
    }
    result
}

/// Answers a request to create a peer connection, and returns what to create it with if it may be.
async fn begin_peer_connection(
    state: &State,
    pc_id: u64,
    configuration: libipc_rust::wire::Utf8String,
) -> Result<Option<PeerConfiguration>> {
    let parsed = {
        let mut registry = state.registry.lock().await;
        // A connection replaced under its id would never be closed, and would keep its resources and its events.
        if registry.pc_ids.contains(&pc_id) {
            Err(anyhow!("Peer connection id {pc_id} is already in use"))
        } else if registry.pc_ids.len() >= MAX_PEER_CONNECTIONS {
            Err(anyhow!("Too many peer connections"))
        } else {
            let parsed = parse_configuration(&to_string(configuration), state.network_access);
            if parsed.is_ok() {
                registry.pc_ids.insert(pc_id);
            }
            parsed
        }
    };
    let error = match &parsed {
        Ok(_) => String::new(),
        Err(error) => error.to_string(),
    };
    // The renderer waits for this answer, so it has to come before the host lookups the renderer serves.
    send(
        &state.writer,
        &Server::CreatePeerConnectionResponse { error: error.into() },
    )?;
    Ok(parsed.ok())
}

fn needs_host_lookups(configuration: &PeerConfiguration) -> bool {
    configuration.configuration.ice_servers.iter().any(|server| {
        server
            .urls
            .iter()
            .any(|raw| Url::parse_url(raw).is_ok_and(|url| url.host.parse::<IpAddr>().is_err()))
    })
}

async fn create_peer_connection(state: &Arc<State>, pc_id: u64, configuration: PeerConfiguration) -> Result<()> {
    let PeerConfiguration {
        mut configuration,
        local_network,
    } = configuration;
    configuration.ice_servers = resolve_ice_servers(state, std::mem::take(&mut configuration.ice_servers)).await;
    let created: Result<RTCPeerConnection> =
        async { Ok(build_api(local_network)?.new_peer_connection(configuration).await?) }.await;
    let pc = match created {
        Ok(pc) => Arc::new(pc),
        Err(error) => {
            // The renderer has already been told the connection exists, so it learns of this as a failure.
            log::warn!("creating peer connection {pc_id} failed: {error:#}");
            send(
                &state.writer,
                &Client::OnIceConnectionState {
                    pc_id,
                    state: "failed".into(),
                },
            )?;
            send(
                &state.writer,
                &Client::OnConnectionState {
                    pc_id,
                    state: "failed".into(),
                },
            )?;
            return Ok(());
        }
    };
    let mut registry = state.registry.lock().await;
    // The renderer may have closed the connection while its host lookups ran.
    if !registry.pc_ids.contains(&pc_id) {
        drop(registry);
        let _ = pc.close().await;
        return Ok(());
    }
    wire_pc_events(state, pc_id, &pc);
    registry.pcs.insert(pc_id, pc);
    Ok(())
}

async fn dispatch(state: &Arc<State>, message: Message) -> Result<()> {
    match message {
        Message::InitTransport(req) => {
            log::info!("InitTransport: peer_pid={}", req.peer_pid);
            let response = Server::InitTransportResponse {
                peer_pid: std::process::id() as i32,
            };
            send(&state.writer, &response)?;
        }
        Message::CreatePeerConnection(req) => {
            if let Some(configuration) = begin_peer_connection(state, req.pc_id, req.configuration).await? {
                create_peer_connection(state, req.pc_id, configuration).await?;
            }
        }
        Message::ClosePeerConnection(req) => {
            let pc = {
                let mut registry = state.registry.lock().await;
                registry.audio_senders.retain(|_, sender| sender.pc_id != req.pc_id);
                registry.video_senders.retain(|_, sender| sender.pc_id != req.pc_id);
                registry.transceivers.retain(|_, (owner, _)| *owner != req.pc_id);
                let channels: Vec<_> = registry
                    .channel_owners
                    .iter()
                    .filter_map(|(id, owner)| (*owner == req.pc_id).then_some(*id))
                    .collect();
                for id in channels {
                    registry.channel_owners.remove(&id);
                    registry.data_channels.remove(&id);
                }
                registry.pc_ids.remove(&req.pc_id);
                registry.pcs.remove(&req.pc_id)
            };
            if let Some(pc) = pc {
                let _ = pc.close().await;
            }
        }
        Message::GetSenderSsrc(req) => {
            let transceiver = state.registry.lock().await.transceivers.get(&req.sender_id).cloned();
            let ssrc = if let Some((_, transceiver)) = transceiver {
                transceiver
                    .sender()
                    .await
                    .get_parameters()
                    .await
                    .encodings
                    .first()
                    .map_or(0, |encoding| encoding.ssrc)
            } else {
                0
            };
            send(&state.writer, &Server::GetSenderSsrcResponse { ssrc })?;
        }
        Message::GetStats(req) => {
            let reports = async {
                let pc = find_pc(state, req.pc_id)
                    .await
                    .ok_or_else(|| anyhow!("Unknown peer connection"))?;
                serialize_stats(pc.get_stats().await)
            }
            .await;
            // The renderer holds a promise for every request, so failures have to be answered too.
            let (reports, error) = match reports {
                Ok(reports) => (reports, String::new()),
                Err(error) => (String::new(), error.to_string()),
            };
            send(
                &state.writer,
                &Client::OnStats {
                    pc_id: req.pc_id,
                    request_id: req.request_id,
                    reports: reports.into(),
                    error: error.into(),
                },
            )?;
        }
        Message::CreateOffer(req) => {
            let event = match find_pc(state, req.pc_id).await {
                Some(pc) => match pc
                    .create_offer(Some(webrtc::peer_connection::offer_answer_options::RTCOfferOptions {
                        ice_restart: req.ice_restart,
                        ..Default::default()
                    }))
                    .await
                {
                    Ok(d) => Client::OnCreateOfferResult {
                        pc_id: req.pc_id,
                        request_id: req.request_id,
                        ok: true,
                        sdp_type: format!("{:?}", d.sdp_type).to_lowercase().into(),
                        sdp: d.sdp.into(),
                        error_kind: String::new().into(),
                        error_message: String::new().into(),
                    },
                    Err(e) => {
                        log::warn!("create_offer pc_id={} failed: {e}", req.pc_id);
                        Client::OnCreateOfferResult {
                            pc_id: req.pc_id,
                            request_id: req.request_id,
                            ok: false,
                            sdp_type: String::new().into(),
                            sdp: String::new().into(),
                            error_kind: "OperationError".to_string().into(),
                            error_message: format!("{e}").into(),
                        }
                    }
                },
                None => Client::OnCreateOfferResult {
                    pc_id: req.pc_id,
                    request_id: req.request_id,
                    ok: false,
                    sdp_type: String::new().into(),
                    sdp: String::new().into(),
                    error_kind: "InvalidStateError".to_string().into(),
                    error_message: "unknown pc_id".to_string().into(),
                },
            };
            send(&state.writer, &event)?;
        }
        Message::CreateAnswer(req) => {
            let event = match find_pc(state, req.pc_id).await {
                Some(pc) => match pc.create_answer(None).await {
                    Ok(d) => Client::OnCreateAnswerResult {
                        pc_id: req.pc_id,
                        request_id: req.request_id,
                        ok: true,
                        sdp_type: format!("{:?}", d.sdp_type).to_lowercase().into(),
                        sdp: d.sdp.into(),
                        error_kind: String::new().into(),
                        error_message: String::new().into(),
                    },
                    Err(e) => {
                        log::warn!("create_answer pc_id={} failed: {e}", req.pc_id);
                        Client::OnCreateAnswerResult {
                            pc_id: req.pc_id,
                            request_id: req.request_id,
                            ok: false,
                            sdp_type: String::new().into(),
                            sdp: String::new().into(),
                            error_kind: "OperationError".to_string().into(),
                            error_message: format!("{e}").into(),
                        }
                    }
                },
                None => Client::OnCreateAnswerResult {
                    pc_id: req.pc_id,
                    request_id: req.request_id,
                    ok: false,
                    sdp_type: String::new().into(),
                    sdp: String::new().into(),
                    error_kind: "InvalidStateError".to_string().into(),
                    error_message: "unknown pc_id".to_string().into(),
                },
            };
            send(&state.writer, &event)?;
        }
        Message::SetLocalDescription(req) => {
            let (ok, error_kind, error_message) =
                apply_description(state, req.pc_id, &to_string(req.sdp_type), to_string(req.sdp), true).await;
            send(
                &state.writer,
                &Client::OnSetLocalDescriptionResult {
                    pc_id: req.pc_id,
                    request_id: req.request_id,
                    ok,
                    error_kind: error_kind.into(),
                    error_message: error_message.into(),
                },
            )?;
        }
        Message::SetRemoteDescription(req) => {
            let (ok, error_kind, error_message) =
                apply_description(state, req.pc_id, &to_string(req.sdp_type), to_string(req.sdp), false).await;
            send(
                &state.writer,
                &Client::OnSetRemoteDescriptionResult {
                    pc_id: req.pc_id,
                    request_id: req.request_id,
                    ok,
                    error_kind: error_kind.into(),
                    error_message: error_message.into(),
                },
            )?;
        }
        Message::AddIceCandidate(req) => {
            let candidate = to_string(req.candidate);
            let event = if candidate_needs_name_resolution(&candidate)
                || candidate_has_unsupported_transport(&candidate)
                || candidate_targets_restricted_endpoint(&candidate)
            {
                log::debug!("ignoring unsupported remote candidate: {candidate}");
                Client::OnAddIceCandidateResult {
                    pc_id: req.pc_id,
                    request_id: req.request_id,
                    ok: true,
                    error_kind: String::new().into(),
                    error_message: String::new().into(),
                }
            } else if let Some(pc) = find_pc(state, req.pc_id).await {
                let init = webrtc::ice_transport::ice_candidate::RTCIceCandidateInit {
                    candidate,
                    sdp_mid: to_optional_string(req.sdp_mid),
                    sdp_mline_index: req.sdp_mline_index.map(|v| v as u16),
                    username_fragment: to_optional_string(req.ufrag),
                };
                match pc.add_ice_candidate(init).await {
                    Ok(()) => Client::OnAddIceCandidateResult {
                        pc_id: req.pc_id,
                        request_id: req.request_id,
                        ok: true,
                        error_kind: String::new().into(),
                        error_message: String::new().into(),
                    },
                    Err(e) => {
                        log::warn!("add_ice_candidate pc_id={} failed: {e}", req.pc_id);
                        Client::OnAddIceCandidateResult {
                            pc_id: req.pc_id,
                            request_id: req.request_id,
                            ok: false,
                            error_kind: "OperationError".to_string().into(),
                            error_message: format!("{e}").into(),
                        }
                    }
                }
            } else {
                Client::OnAddIceCandidateResult {
                    pc_id: req.pc_id,
                    request_id: req.request_id,
                    ok: false,
                    error_kind: "InvalidStateError".to_string().into(),
                    error_message: "unknown pc_id".to_string().into(),
                }
            };
            send(&state.writer, &event)?;
        }
        Message::AddTransceiver(req) => {
            if state.registry.lock().await.transceivers.len() >= MAX_TRANSCEIVERS {
                return Err(anyhow!("Too many transceivers"));
            }
            if let Some(pc) = find_pc(state, req.pc_id).await {
                use webrtc::rtp_transceiver::rtp_codec::RTPCodecType;
                use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
                let kind = match to_string(req.kind).as_str() {
                    "audio" => RTPCodecType::Audio,
                    "video" => RTPCodecType::Video,
                    other => {
                        log::warn!("AddTransceiver: unknown kind {other}");
                        return Ok(());
                    }
                };
                let direction = match to_string(req.direction).as_str() {
                    "sendrecv" => RTCRtpTransceiverDirection::Sendrecv,
                    "sendonly" => RTCRtpTransceiverDirection::Sendonly,
                    "recvonly" => RTCRtpTransceiverDirection::Recvonly,
                    "inactive" => RTCRtpTransceiverDirection::Inactive,
                    other => {
                        log::warn!("AddTransceiver: unknown direction {other}");
                        RTCRtpTransceiverDirection::Sendrecv
                    }
                };
                let transceiver = if kind == RTPCodecType::Video
                    && matches!(
                        direction,
                        RTCRtpTransceiverDirection::Sendonly | RTCRtpTransceiverDirection::Sendrecv
                    ) {
                    let track = Arc::new(PlaceholderVideoTrack {
                        id: format!("video-{}", req.transceiver_id),
                        stream_id: format!("ladybird-stream-{}", req.pc_id),
                    });
                    pc.add_transceiver_from_track(
                        track,
                        Some(webrtc::rtp_transceiver::RTCRtpTransceiverInit {
                            direction,
                            send_encodings: Vec::new(),
                        }),
                    )
                    .await?
                } else {
                    // Audio needs a placeholder encoding so a microphone can be attached
                    // later. Receive-only video has no send pipeline; leave its sender empty. A dummy
                    // VP8 track would otherwise be bound even for receive-only video,
                    // rejecting an answer that selects another codec (e.g. H.264).
                    let init = webrtc::rtp_transceiver::RTCRtpTransceiverInit {
                        direction: if kind == RTPCodecType::Audio {
                            RTCRtpTransceiverDirection::Sendrecv
                        } else {
                            RTCRtpTransceiverDirection::Recvonly
                        },
                        send_encodings: Vec::new(),
                    };
                    let transceiver = pc.add_transceiver_from_kind(kind, Some(init)).await?;
                    transceiver.set_direction(direction).await;
                    transceiver
                };
                state
                    .registry
                    .lock()
                    .await
                    .transceivers
                    .insert(req.transceiver_id, (req.pc_id, transceiver));
            }
        }
        Message::SetTransceiverDirection(req) => {
            let transceiver = state
                .registry
                .lock()
                .await
                .transceivers
                .get(&req.transceiver_id)
                .cloned();
            if let Some((owner, transceiver)) = transceiver
                && owner == req.pc_id
            {
                use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection as D;
                let direction = match to_string(req.direction).as_str() {
                    "sendrecv" => D::Sendrecv,
                    "sendonly" => D::Sendonly,
                    "recvonly" => D::Recvonly,
                    "inactive" => D::Inactive,
                    _ => return Err(anyhow!("Invalid transceiver direction")),
                };
                transceiver.set_direction(direction).await;
            }
        }
        Message::StopTransceiver(req) => {
            let transceiver = state
                .registry
                .lock()
                .await
                .transceivers
                .get(&req.transceiver_id)
                .cloned();
            if let Some((owner, transceiver)) = transceiver
                && owner == req.pc_id
            {
                transceiver.stop().await?;
            }
        }
        Message::AddAudioTrack(req) => {
            {
                let registry = state.registry.lock().await;
                if registry.audio_senders.contains_key(&req.sender_id) {
                    return Ok(());
                }
                if registry.audio_senders.len() >= MAX_AUDIO_SENDERS {
                    return Err(anyhow!("Too many audio senders"));
                }
            }
            if let Some(pc) = find_pc(state, req.pc_id).await {
                use webrtc::api::media_engine::MIME_TYPE_OPUS;
                use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
                let track = Arc::new(TrackLocalStaticSample::new(
                    RTCRtpCodecCapability {
                        mime_type: MIME_TYPE_OPUS.to_owned(),
                        clock_rate: 48000,
                        channels: 2,
                        sdp_fmtp_line: String::new(),
                        rtcp_feedback: vec![],
                    },
                    format!("audio-{}", req.sender_id),
                    format!("ladybird-stream-{}", req.pc_id),
                ));
                let existing = state.registry.lock().await.transceivers.get(&req.sender_id).cloned();
                let added = if let Some((owner, transceiver)) = existing {
                    if owner != req.pc_id {
                        return Err(anyhow!("Sender belongs to another peer"));
                    }
                    let sender = transceiver.sender().await;
                    sender.replace_track(Some(track.clone())).await.map(|()| sender)
                } else {
                    pc.add_track(track.clone()).await
                };
                match added {
                    Ok(rtp_sender) => {
                        for transceiver in pc.get_transceivers().await {
                            if Arc::ptr_eq(&transceiver.sender().await, &rtp_sender) {
                                state
                                    .registry
                                    .lock()
                                    .await
                                    .transceivers
                                    .insert(req.sender_id, (req.pc_id, transceiver));
                                break;
                            }
                        }
                        let params = rtp_sender.get_parameters().await;
                        let ssrc = params.encodings.first().map(|e| e.ssrc).unwrap_or(0);
                        // Negotiation can miss senders added after the initial offer/answer because their
                        // negotiated flag is not set in time. Bind now to initialize the packetizer;
                        // otherwise write_sample silently does nothing. Already-started senders are bound.
                        match rtp_sender.send(&params).await {
                            Ok(()) | Err(webrtc::Error::ErrRTPSenderSendAlreadyCalled) => {}
                            Err(e) => log::warn!("rtp_sender.send (forcing bind): {e}"),
                        }
                        // Reading RTCP drives feedback/statistics interceptors and prevents
                        // feedback from accumulating behind an unread sender stream.
                        let feedback_sender = rtp_sender.clone();
                        tokio::spawn(async move { while feedback_sender.read_rtcp().await.is_ok() {} });
                        state.registry.lock().await.audio_senders.insert(
                            req.sender_id,
                            AudioSender {
                                pc_id: req.pc_id,
                                sender: rtp_sender,
                                track,
                            },
                        );
                        log::info!(
                            "AddAudioTrack pc_id={} sender_id={} ssrc={}",
                            req.pc_id,
                            req.sender_id,
                            ssrc
                        );
                        send(
                            &state.writer,
                            &Client::OnAudioTrackAdded {
                                pc_id: req.pc_id,
                                sender_id: req.sender_id,
                                ssrc,
                            },
                        )?;
                    }
                    Err(e) => log::warn!("pc.add_track: {e}"),
                }
            }
        }
        Message::AudioTrackEncodedFrame(req) => {
            let track = state
                .registry
                .lock()
                .await
                .audio_senders
                .get(&req.sender_id)
                .map(|sender| sender.track.clone());
            if let Some(track) = track {
                use std::time::Duration;
                use webrtc::media::Sample;
                let sample = Sample {
                    data: req.payload.into(),
                    duration: Duration::from_micros(req.duration_micros as u64),
                    ..Default::default()
                };
                let len = sample.data.len();
                match track.write_sample(&sample).await {
                    Ok(()) => log::trace!(
                        "audio_track_encoded_frame sender_id={} duration_us={} len={len}",
                        req.sender_id,
                        req.duration_micros
                    ),
                    Err(e) => log::debug!("audio_track_encoded_frame write_sample failed: {e}"),
                }
            } else {
                log::debug!(
                    "audio_track_encoded_frame: no AudioSender for sender_id={}",
                    req.sender_id
                );
            }
        }
        Message::AddVideoTrack(req) => {
            {
                let registry = state.registry.lock().await;
                if registry.video_senders.contains_key(&req.sender_id) {
                    return Ok(());
                }
                if registry.video_senders.len() >= MAX_VIDEO_SENDERS {
                    return Err(anyhow!("Too many video senders"));
                }
            }
            if let Some(pc) = find_pc(state, req.pc_id).await {
                use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
                let requested_mime = to_string(req.mime_type);
                let existing = state.registry.lock().await.transceivers.get(&req.sender_id).cloned();
                let target_mid = if let Some((owner, transceiver)) = &existing {
                    if *owner != req.pc_id {
                        return Err(anyhow!("Sender belongs to another peer"));
                    }
                    transceiver.mid().map(|mid| mid.to_string())
                } else {
                    None
                };
                let remote_desc = pc.remote_description().await;
                let negotiated_mimes =
                    negotiated_video_mimes_for_transceiver(remote_desc.as_ref(), target_mid.as_deref());
                let candidate_mimes = select_video_send_codecs(&requested_mime, &negotiated_mimes);

                let mut added: Option<(
                    Arc<webrtc::rtp_transceiver::rtp_sender::RTCRtpSender>,
                    Arc<TrackLocalStaticSample>,
                    String,
                )> = None;
                let mut last_error: Option<webrtc::Error> = None;
                for candidate_mime in candidate_mimes {
                    let track = Arc::new(TrackLocalStaticSample::new(
                        RTCRtpCodecCapability {
                            mime_type: candidate_mime.clone(),
                            clock_rate: 90000,
                            channels: 0,
                            sdp_fmtp_line: String::new(),
                            rtcp_feedback: vec![],
                        },
                        format!("video-{}", req.sender_id),
                        format!("ladybird-stream-{}", req.pc_id),
                    ));
                    let attempt = if let Some((_, transceiver)) = &existing {
                        let sender = transceiver.sender().await;
                        sender.replace_track(Some(track.clone())).await.map(|()| sender)
                    } else {
                        pc.add_track(track.clone()).await
                    };
                    match attempt {
                        Ok(rtp_sender) => {
                            added = Some((rtp_sender, track, candidate_mime));
                            break;
                        }
                        Err(e) => {
                            log::debug!("AddVideoTrack candidate {candidate_mime} failed: {e}");
                            last_error = Some(e);
                        }
                    }
                }
                match added {
                    Some((rtp_sender, track, chosen_mime)) => {
                        for transceiver in pc.get_transceivers().await {
                            if Arc::ptr_eq(&transceiver.sender().await, &rtp_sender) {
                                state
                                    .registry
                                    .lock()
                                    .await
                                    .transceivers
                                    .insert(req.sender_id, (req.pc_id, transceiver));
                                break;
                            }
                        }
                        let params = rtp_sender.get_parameters().await;
                        let ssrc = params.encodings.first().map(|e| e.ssrc).unwrap_or(0);
                        match rtp_sender.send(&params).await {
                            Ok(()) | Err(webrtc::Error::ErrRTPSenderSendAlreadyCalled) => {}
                            Err(e) => log::warn!("video rtp_sender.send (forcing bind): {e}"),
                        }
                        let feedback_sender = rtp_sender.clone();
                        let writer = state.writer.clone();
                        let pc_id = req.pc_id;
                        let sender_id = req.sender_id;
                        tokio::spawn(async move {
                            use webrtc::rtcp::payload_feedbacks::{
                                full_intra_request::FullIntraRequest, picture_loss_indication::PictureLossIndication,
                            };
                            while let Ok((packets, _)) = feedback_sender.read_rtcp().await {
                                let wants_keyframe = packets.iter().any(|packet| {
                                    let any = packet.as_any();
                                    any.downcast_ref::<PictureLossIndication>().is_some()
                                        || any.downcast_ref::<FullIntraRequest>().is_some()
                                });
                                if wants_keyframe {
                                    let _ = send(&writer, &Client::OnVideoKeyframeRequested { pc_id, sender_id });
                                }
                            }
                        });
                        state.registry.lock().await.video_senders.insert(
                            req.sender_id,
                            VideoSender {
                                pc_id: req.pc_id,
                                sender: rtp_sender,
                                track,
                            },
                        );
                        log::info!(
                            "AddVideoTrack pc_id={} sender_id={} ssrc={} mime_type={}",
                            req.pc_id,
                            req.sender_id,
                            ssrc,
                            chosen_mime
                        );
                        send(
                            &state.writer,
                            &Client::OnVideoTrackAdded {
                                pc_id: req.pc_id,
                                sender_id: req.sender_id,
                                ssrc,
                                mime_type: chosen_mime.into(),
                            },
                        )?;
                    }
                    None => {
                        if let Some(e) = last_error {
                            log::warn!("pc.add_track (video): {e}");
                        }
                    }
                }
            }
        }
        Message::VideoTrackEncodedFrame(req) => {
            let track = state
                .registry
                .lock()
                .await
                .video_senders
                .get(&req.sender_id)
                .map(|sender| sender.track.clone());
            if let Some(track) = track {
                use std::time::Duration;
                use webrtc::media::Sample;
                let sample = Sample {
                    data: req.payload.into(),
                    duration: Duration::from_micros(req.duration_micros as u64),
                    ..Default::default()
                };
                if let Err(e) = track.write_sample(&sample).await {
                    log::debug!("video_track_encoded_frame write_sample failed: {e}");
                }
            } else {
                log::debug!(
                    "video_track_encoded_frame: no VideoSender for sender_id={}",
                    req.sender_id
                );
            }
        }
        Message::RequestVideoKeyframe(req) => {
            if let Some(pc) = find_pc(state, req.pc_id).await {
                use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
                let pli = PictureLossIndication {
                    sender_ssrc: 0,
                    media_ssrc: req.media_ssrc,
                };
                if let Err(e) = pc.write_rtcp(&[Box::new(pli)]).await {
                    log::warn!(
                        "request_video_keyframe pc_id={} ssrc={} failed: {e}",
                        req.pc_id,
                        req.media_ssrc
                    );
                }
            }
        }
        Message::RemoveTrack(req) => {
            let (removed_audio, removed_video) = {
                let mut registry = state.registry.lock().await;
                (
                    registry.audio_senders.remove(&req.sender_id).map(|s| s.sender),
                    registry.video_senders.remove(&req.sender_id).map(|s| s.sender),
                )
            };
            if let Some(pc) = find_pc(state, req.pc_id).await {
                if let Some(sender) = removed_audio {
                    pc.remove_track(&sender).await?;
                }
                if let Some(sender) = removed_video {
                    pc.remove_track(&sender).await?;
                }
            }
            log::info!("RemoveTrack pc_id={} sender_id={}", req.pc_id, req.sender_id);
        }
        Message::AddDataChannel(req) => {
            if state.registry.lock().await.data_channels.len() >= MAX_DATA_CHANNELS {
                send(
                    &state.writer,
                    &Client::OnDataChannelError {
                        channel_id: req.channel_id,
                        error: "Too many data channels".to_owned().into(),
                    },
                )?;
                send(
                    &state.writer,
                    &Client::OnDataChannelClosed {
                        channel_id: req.channel_id,
                    },
                )?;
                return Ok(());
            }
            if let Some(pc) = find_pc(state, req.pc_id).await {
                let init = RTCDataChannelInit {
                    ordered: Some(req.ordered),
                    max_packet_life_time: req.max_packet_life_time,
                    max_retransmits: req.max_retransmits,
                    protocol: Some(to_string(req.protocol)),
                    // webrtc-rs encodes negotiated-ness via a Some(channel_id); host already
                    // enforced that `negotiated == true` requires `id` to be set.
                    negotiated: if req.negotiated { req.id } else { None },
                };
                match pc.create_data_channel(&to_string(req.label), Some(init)).await {
                    Ok(dc) => {
                        wire_data_channel_events(state, req.channel_id, &dc).await;
                        {
                            let mut registry = state.registry.lock().await;
                            registry.channel_owners.insert(req.channel_id, req.pc_id);
                            registry.data_channels.insert(req.channel_id, dc);
                        }
                    }
                    Err(e) => log::warn!("create_data_channel: {e}"),
                }
            }
        }
        Message::DataChannelSendText(req) => {
            let data = to_string(req.data);
            if let Some(dc) = find_data_channel_with_room_for(state, req.channel_id, data.len()).await
                && let Err(e) = dc.send_text(data).await
            {
                log::warn!("data_channel_send_text: {e}");
            }
        }
        Message::DataChannelSendBinary(req) => {
            if let Some(dc) = find_data_channel_with_room_for(state, req.channel_id, req.data.len()).await
                && let Err(e) = dc.send(&bytes::Bytes::from(req.data)).await
            {
                log::warn!("data_channel_send_binary: {e}");
            }
        }
        Message::DataChannelClose(req) => {
            let removed = state.registry.lock().await.remove_data_channel(req.channel_id);
            if let Some(dc) = removed
                && let Err(e) = dc.close().await
            {
                log::warn!("data_channel_close: {e}");
            }
        }
        _ => log::warn!("refusing a response sent to the WebRTCClient service"),
    }
    Ok(())
}

fn serialize_stats(report: StatsReport) -> Result<String> {
    let mut entries = serde_json::Map::with_capacity(report.reports.len());
    for (id, stats) in report.reports {
        let mut entry = match stats {
            StatsReportType::LocalCandidate(candidate) => serialize_candidate_stats(candidate, true)?,
            StatsReportType::RemoteCandidate(candidate) => {
                let address_is_signaled = candidate.candidate_type != CandidateType::PeerReflexive;
                serialize_candidate_stats(candidate, address_is_signaled)?
            }
            stats => serde_json::to_value(stats)?,
        };
        // webrtc-rs serializes epoch seconds; WebRTC DOM timestamps use milliseconds.
        if let Some(timestamp) = entry.get("timestamp").and_then(serde_json::Value::as_f64) {
            entry["timestamp"] = serde_json::json!(timestamp * 1000.0);
        }
        entries.insert(id, entry);
    }
    Ok(serde_json::to_string(&entries)?)
}

/// A peer-reflexive remote candidate's address is where the peer's connectivity checks came from, which the page may
/// never have seen. The peer may have hidden it behind an mDNS name, or the page may not have its candidates yet.
fn serialize_candidate_stats(mut candidate: ICECandidateStats, expose_address: bool) -> Result<serde_json::Value> {
    let address = std::mem::take(&mut candidate.ip);
    let mut entry = serde_json::to_value(candidate)?;
    if let Some(members) = entry.as_object_mut() {
        members.remove("ip");
        let address = if expose_address {
            serde_json::Value::String(address)
        } else {
            serde_json::Value::Null
        };
        members.insert("address".to_owned(), address);
    }
    Ok(entry)
}

async fn find_pc(state: &Arc<State>, pc_id: u64) -> Option<Arc<RTCPeerConnection>> {
    state.registry.lock().await.pcs.get(&pc_id).cloned()
}

async fn find_data_channel(state: &Arc<State>, channel_id: u64) -> Option<Arc<RTCDataChannel>> {
    state.registry.lock().await.data_channels.get(&channel_id).cloned()
}

/// Finds a channel that can take `length` more bytes. One that can't is closed, since the page is sending faster than
/// the peer accepts and its data would otherwise pile up here.
async fn find_data_channel_with_room_for(
    state: &Arc<State>,
    channel_id: u64,
    length: usize,
) -> Option<Arc<RTCDataChannel>> {
    let dc = find_data_channel(state, channel_id).await?;
    if dc.buffered_amount().await + length <= MAX_DATA_CHANNEL_BUFFERED_AMOUNT {
        return Some(dc);
    }
    fail_data_channel(state, channel_id, &dc, "Too much data is waiting to be sent").await;
    None
}

async fn fail_data_channel(state: &State, channel_id: u64, dc: &Arc<RTCDataChannel>, error: &str) {
    log::warn!("closing data channel {channel_id}: {error}");
    let _ = send(
        &state.writer,
        &Client::OnDataChannelError {
            channel_id,
            error: error.to_owned().into(),
        },
    );
    state.registry.lock().await.remove_data_channel(channel_id);
    let _ = dc.close().await;
}

async fn wire_data_channel_events(state: &Arc<State>, channel_id: u64, dc: &Arc<RTCDataChannel>) {
    let writer = state.writer.clone();
    dc.on_open(Box::new(move || {
        let writer = writer.clone();
        Box::pin(async move {
            log::debug!("data_channel open channel_id={channel_id}");
            let _ = send(&writer, &Client::OnDataChannelOpen { channel_id });
        })
    }));

    let writer = state.writer.clone();
    let weak_state = Arc::downgrade(state);
    dc.on_close(Box::new(move || {
        let writer = writer.clone();
        let weak_state = weak_state.clone();
        Box::pin(async move {
            log::debug!("data_channel close channel_id={channel_id}");
            if let Some(state) = weak_state.upgrade() {
                state.registry.lock().await.remove_data_channel(channel_id);
            }
            let _ = send(&writer, &Client::OnDataChannelClosed { channel_id });
        })
    }));

    let writer = state.writer.clone();
    dc.on_error(Box::new(move |err| {
        let writer = writer.clone();
        Box::pin(async move {
            log::debug!("data_channel error channel_id={channel_id}: {err}");
            let _ = send(
                &writer,
                &Client::OnDataChannelError {
                    channel_id,
                    error: format!("{err}").into(),
                },
            );
        })
    }));

    let writer = state.writer.clone();
    let weak_state = Arc::downgrade(state);
    let weak_dc = Arc::downgrade(dc);
    dc.on_message(Box::new(move |msg| {
        let writer = writer.clone();
        let weak_state = weak_state.clone();
        let weak_dc = weak_dc.clone();
        Box::pin(async move {
            if let Some(state) = weak_state.upgrade()
                && state.renderer_is_behind()
            {
                // Messages can't be dropped from a channel, so one that arrives faster than the renderer reads it is
                // closed instead. Closing waits for this handler, so it can't happen in here.
                if let Some(dc) = weak_dc.upgrade() {
                    tokio::spawn(async move {
                        fail_data_channel(
                            &state,
                            channel_id,
                            &dc,
                            "The page isn't keeping up with incoming messages",
                        )
                        .await;
                    });
                }
                return;
            }
            if msg.is_string {
                let text = String::from_utf8_lossy(&msg.data).into_owned();
                let _ = send(
                    &writer,
                    &Client::OnDataChannelMessageText {
                        channel_id,
                        data: text.into(),
                    },
                );
            } else {
                let _ = send(
                    &writer,
                    &Client::OnDataChannelMessageBinary {
                        channel_id,
                        data: msg.data.to_vec(),
                    },
                );
            }
        })
    }));

    let writer = state.writer.clone();
    dc.on_buffered_amount_low(Box::new(move || {
        let writer = writer.clone();
        Box::pin(async move {
            let _ = send(&writer, &Client::OnDataChannelBufferedAmountLow { channel_id });
        })
    }))
    .await;
}

async fn apply_description(
    state: &Arc<State>,
    pc_id: u64,
    sdp_type: &str,
    sdp: String,
    is_local: bool,
) -> (bool, String, String) {
    let Some(pc) = find_pc(state, pc_id).await else {
        return (false, "InvalidStateError".to_string(), "unknown pc_id".to_string());
    };
    // Discord's SDP marks every m= section as `a=inactive`, and webrtc-rs's
    // extract_ice_details skips inactive sections wholesale, so the SDP-embedded
    // candidates never make it into the ICE agent. Pull them out ourselves and
    // trickle them in after set_remote_description.
    let sdp = if is_local {
        sdp
    } else {
        remove_candidates_needing_name_resolution(&sdp)
    };
    let extracted_candidates = if !is_local {
        extract_candidate_lines(&sdp)
    } else {
        Vec::new()
    };

    log_sdp_summary(pc_id, if is_local { "local" } else { sdp_type }, &sdp);
    let parsed = if is_local && sdp.is_empty() {
        empty_session_description(sdp_type)
    } else {
        parse_session_description(sdp_type, sdp)
    };
    let Some(desc) = parsed else {
        let side = if is_local { "local" } else { "remote" };
        log::warn!("invalid {side} {sdp_type} SDP for pc_id={pc_id}");
        return (
            false,
            "InvalidAccessError".to_string(),
            "could not parse SDP".to_string(),
        );
    };
    let result = if is_local {
        pc.set_local_description(desc).await
    } else {
        pc.set_remote_description(desc).await
    };
    match result {
        Ok(()) => {
            for candidate in extracted_candidates {
                match pc.add_ice_candidate(candidate).await {
                    Ok(()) => {}
                    Err(e) => log::warn!("trickle ICE candidate from SDP failed: {e}"),
                }
            }
            (true, String::new(), String::new())
        }
        Err(e) => {
            let side = if is_local { "local" } else { "remote" };
            log::warn!("apply_description ({side} {sdp_type}) failed for pc_id={pc_id}: {e}");
            (false, "OperationError".to_string(), format!("{e}"))
        }
    }
}

fn log_sdp_summary(pc_id: u64, sdp_type: &str, sdp: &str) {
    let mut m_count = 0usize;
    let mut ssrc_count = 0usize;
    let mut extmaps: Vec<String> = Vec::new();
    let mut m_lines: Vec<String> = Vec::new();
    let mut directions: Vec<String> = Vec::new();
    let mut mids: Vec<String> = Vec::new();
    for line in sdp.lines() {
        let line = line.trim();
        if line.starts_with("m=") {
            m_count += 1;
            m_lines.push(line.to_string());
        } else if let Some(rest) = line.strip_prefix("a=") {
            if rest.starts_with("ssrc:") {
                ssrc_count += 1;
            } else if rest.starts_with("extmap:") {
                if !extmaps.contains(&rest.to_string()) {
                    extmaps.push(rest.to_string());
                }
            } else if rest == "sendrecv" || rest == "recvonly" || rest == "sendonly" || rest == "inactive" {
                directions.push(rest.to_string());
            } else if let Some(mid) = rest.strip_prefix("mid:") {
                mids.push(mid.to_string());
            }
        }
    }
    log::info!(
        "{sdp_type} SDP pc_id={pc_id} m_sections={m_count} ssrc_lines={ssrc_count} extmaps={} directions={:?} mids={:?}",
        extmaps.len(),
        directions,
        mids,
    );
    for ext in &extmaps {
        log::info!("  extmap: {ext}");
    }
    for m in m_lines.iter().take(3) {
        log::info!("  m=: {m}");
    }
}

fn extract_candidate_lines(sdp: &str) -> Vec<webrtc::ice_transport::ice_candidate::RTCIceCandidateInit> {
    use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
    let mut out = Vec::new();
    let mut section: Vec<String> = Vec::new();
    let mut mid = None;
    let mut index: Option<u16> = None;
    let flush =
        |out: &mut Vec<RTCIceCandidateInit>, section: &mut Vec<String>, mid: &Option<String>, index: Option<u16>| {
            for candidate in section.drain(..) {
                out.push(RTCIceCandidateInit {
                    candidate,
                    sdp_mid: mid.clone(),
                    sdp_mline_index: index,
                    username_fragment: None,
                });
            }
        };
    for line in sdp.lines().map(str::trim) {
        if line.starts_with("m=") {
            flush(&mut out, &mut section, &mid, index);
            mid = None;
            index = Some(index.map_or(0, |i| i + 1));
        } else if let Some(value) = line.strip_prefix("a=mid:") {
            mid = Some(value.to_owned());
        } else if let Some(candidate) = line.strip_prefix("a=candidate:") {
            let candidate = format!("candidate:{candidate}");
            if !candidate_targets_restricted_endpoint(&candidate) && !section.contains(&candidate) {
                section.push(candidate);
            }
        }
    }
    flush(&mut out, &mut section, &mid, index);
    out
}

fn empty_session_description(sdp_type: &str) -> Option<RTCSessionDescription> {
    use webrtc::peer_connection::sdp::sdp_type::RTCSdpType;
    let parsed_type = match sdp_type.to_ascii_lowercase().as_str() {
        "offer" => RTCSdpType::Offer,
        "answer" => RTCSdpType::Answer,
        "pranswer" => RTCSdpType::Pranswer,
        "rollback" => RTCSdpType::Rollback,
        other => {
            log::warn!("unknown sdp type: {other}");
            return None;
        }
    };
    let mut description = RTCSessionDescription::default();
    description.sdp_type = parsed_type;
    Some(description)
}

fn parse_session_description(sdp_type: &str, sdp: String) -> Option<RTCSessionDescription> {
    let result = match sdp_type.to_ascii_lowercase().as_str() {
        "offer" => RTCSessionDescription::offer(sdp),
        "answer" => RTCSessionDescription::answer(sdp),
        "pranswer" => RTCSessionDescription::pranswer(sdp),
        "rollback" => {
            let mut description = RTCSessionDescription::default();
            description.sdp_type = webrtc::peer_connection::sdp::sdp_type::RTCSdpType::Rollback;
            Ok(description)
        }
        other => {
            log::warn!("unknown sdp type: {other}");
            return None;
        }
    };
    match result {
        Ok(d) => Some(d),
        Err(e) => {
            log::warn!("session description parse: {e}");
            None
        }
    }
}

fn wire_pc_events(state: &Arc<State>, pc_id: u64, pc: &Arc<RTCPeerConnection>) {
    let writer = state.writer.clone();
    pc.on_peer_connection_state_change(Box::new(move |s| {
        let writer = writer.clone();
        Box::pin(async move {
            let state_str = format!("{s:?}").to_lowercase();
            log::debug!("pc_id={pc_id} connection_state={state_str}");
            let _ = send(
                &writer,
                &Client::OnConnectionState {
                    pc_id,
                    state: state_str.into(),
                },
            );
        })
    }));

    let writer = state.writer.clone();
    pc.on_signaling_state_change(Box::new(move |s| {
        let writer = writer.clone();
        Box::pin(async move {
            let state_str = format!("{s:?}").to_lowercase();
            log::debug!("pc_id={pc_id} signaling_state={state_str}");
            let _ = send(
                &writer,
                &Client::OnSignalingState {
                    pc_id,
                    state: state_str.into(),
                },
            );
        })
    }));

    let writer = state.writer.clone();
    pc.on_ice_connection_state_change(Box::new(move |s| {
        let writer = writer.clone();
        Box::pin(async move {
            let state_str = format!("{s:?}").to_lowercase();
            log::debug!("pc_id={pc_id} ice_connection_state={state_str}");
            let _ = send(
                &writer,
                &Client::OnIceConnectionState {
                    pc_id,
                    state: state_str.into(),
                },
            );
        })
    }));

    let writer = state.writer.clone();
    pc.on_ice_gathering_state_change(Box::new(move |s| {
        let writer = writer.clone();
        Box::pin(async move {
            let state_str = format!("{s:?}").to_lowercase();
            log::debug!("pc_id={pc_id} ice_gathering_state={state_str}");
            let _ = send(
                &writer,
                &Client::OnIceGatheringState {
                    pc_id,
                    state: state_str.into(),
                },
            );
        })
    }));

    let writer = state.writer.clone();
    pc.on_ice_candidate(Box::new(move |c| {
        let writer = writer.clone();
        Box::pin(async move {
            let event = match c.and_then(|c| c.to_json().ok()) {
                Some(json) => Client::OnIceCandidate {
                    pc_id,
                    candidate: Some(json.candidate.into()),
                    sdp_mid: json.sdp_mid.map(Into::into),
                    sdp_mline_index: json.sdp_mline_index.map(u32::from),
                },
                None => Client::OnIceCandidate {
                    pc_id,
                    candidate: None,
                    sdp_mid: None,
                    sdp_mline_index: None,
                },
            };
            let _ = send(&writer, &event);
        })
    }));

    let writer = state.writer.clone();
    pc.on_negotiation_needed(Box::new(move || {
        let writer = writer.clone();
        Box::pin(async move {
            let _ = send(&writer, &Client::OnNegotiationNeeded { pc_id });
        })
    }));

    let writer = state.writer.clone();
    let weak_state = Arc::downgrade(state);
    let weak_pc = Arc::downgrade(pc);
    pc.on_track(Box::new(move |track, receiver, transceiver| {
        let writer = writer.clone();
        let weak_state = weak_state.clone();
        let weak_pc = weak_pc.clone();
        Box::pin(async move {
            // FIXME: hand out monotonic ids and forward audio data through LibMedia plumbing
            //        rather than using ssrc-derived ids.
            let receiver_id = u64::from(track.ssrc());
            // The host's id for this transceiver, or 0 if the host never created it.
            let mut transceiver_id = 0;
            if let Some(state) = weak_state.upgrade() {
                let registry = state.registry.lock().await;
                if let Some((id, _)) = registry
                    .transceivers
                    .iter()
                    .find(|(_, (owner, registered))| *owner == pc_id && Arc::ptr_eq(registered, &transceiver))
                {
                    transceiver_id = *id;
                }
            }
            tokio::spawn(async move {
                while receiver.read_rtcp().await.is_ok() {}
            });
            let kind = format!("{}", track.kind());
            let stream_ids = [track.stream_id()];
            let track_mid = transceiver.mid();
            let track_rid = track.rid().to_string();
            log::info!(
                "on_track pc_id={pc_id} transceiver_id={transceiver_id} kind={kind} ssrc={} pt={} id={} stream_id={} mid={:?} rid={}",
                track.ssrc(),
                track.payload_type(),
                track.id(),
                track.stream_id(),
                track_mid,
                track_rid,
            );
            let _ = send(
                &writer,
                &Client::OnTrack {
                    pc_id,
                    receiver_id,
                    transceiver_id,
                    kind: kind.clone().into(),
                    stream_ids: stream_ids.iter().map(|id| id.as_str().into()).collect(),
                },
            );
            if kind == "audio" {
                let writer = writer.clone();
                tokio::spawn(async move {
                    let mut pkt_count: u64 = 0;
                    let mut ssrcs_seen: std::collections::HashSet<u32> = std::collections::HashSet::new();
                    loop {
                        match track.read_rtp().await {
                            Ok((packet, _)) => {
                                let ssrc = packet.header.ssrc;
                                let contributing_source = packet.header.csrc.first().copied().unwrap_or(ssrc);
                                let new_ssrc = ssrcs_seen.insert(ssrc);
                                if new_ssrc || pkt_count < 5 || pkt_count.is_multiple_of(200) {
                                    log::info!(
                                        "rtp pc_id={pc_id} track_ssrc={} pkt_ssrc={ssrc} pt={} seq={} ts={} ext={} ext_ids={:?} payload_len={} count={}",
                                        track.ssrc(),
                                        packet.header.payload_type,
                                        packet.header.sequence_number,
                                        packet.header.timestamp,
                                        packet.header.extension,
                                        packet.header.extensions.iter().map(|e| e.id).collect::<Vec<_>>(),
                                        packet.payload.len(),
                                        pkt_count,
                                    );
                                }
                                pkt_count += 1;
                                // Late audio is useless, so it's dropped while the renderer catches up.
                                if packet.payload.is_empty()
                                    || writer.pending_message_count() > MAX_PENDING_OUTGOING_MESSAGES
                                {
                                    continue;
                                }
                                let _ = send(
                                    &writer,
                                    &Client::OnEncodedAudioFrame {
                                        pc_id,
                                        receiver_id,
                                        ssrc,
                                        contributing_source,
                                        rtp_timestamp: packet.header.timestamp,
                                        sequence_number: packet.header.sequence_number,
                                        payload_type: packet.header.payload_type,
                                        payload: packet.payload.to_vec(),
                                    },
                                );
                            }
                            Err(e) => {
                                log::debug!("read_rtp ended pc_id={pc_id} track_ssrc={} after {pkt_count} pkts ssrcs={:?}: {e}", track.ssrc(), ssrcs_seen);
                                let _ = send(&writer, &Client::OnTrackEnded { pc_id, receiver_id });
                                break;
                            }
                        }
                    }
                });
            } else if kind == "video" {
                let writer = writer.clone();
                let weak_pc = weak_pc.clone();
                tokio::spawn(async move {
                    use std::time::{Duration, Instant};
                    use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;

                    use crate::video_rx::{VideoCodec, VideoFrameAssembler};

                    let send_pli = |weak_pc: &std::sync::Weak<RTCPeerConnection>, media_ssrc: u32, last_pli: &mut Option<Instant>| {
                        let now = Instant::now();
                        if last_pli.is_some_and(|prev| now.duration_since(prev) < Duration::from_millis(500)) {
                            return;
                        }
                        *last_pli = Some(now);
                        if let Some(pc) = weak_pc.upgrade() {
                            tokio::spawn(async move {
                                let pli = PictureLossIndication {
                                    sender_ssrc: 0,
                                    media_ssrc,
                                };
                                let _ = pc.write_rtcp(&[Box::new(pli)]).await;
                            });
                        }
                    };

                    let media_ssrc = track.ssrc();
                    let mut mime_type = track.codec().capability.mime_type.clone();
                    let mut assembler = VideoCodec::from_mime_type(&mime_type).map(VideoFrameAssembler::new);
                    let mut last_pli_sent: Option<Instant> = None;
                    let mut drop_until_keyframe = false;

                    send_pli(&weak_pc, media_ssrc, &mut last_pli_sent);

                    loop {
                        match track.read_rtp().await {
                            Ok((packet, _)) => {
                                if assembler.is_none() {
                                    let current_mime = track.codec().capability.mime_type;
                                    if !current_mime.is_empty() {
                                        mime_type = current_mime;
                                        assembler = VideoCodec::from_mime_type(&mime_type).map(VideoFrameAssembler::new);
                                    }
                                }
                                let Some(ref mut asm) = assembler else {
                                    continue;
                                };
                                let outcome = asm.push_packet(packet);
                                if outcome.request_pli {
                                    send_pli(&weak_pc, media_ssrc, &mut last_pli_sent);
                                }
                                for frame in outcome.frames {
                                    if writer.pending_message_count() > MAX_PENDING_OUTGOING_MESSAGES {
                                        drop_until_keyframe = true;
                                        send_pli(&weak_pc, media_ssrc, &mut last_pli_sent);
                                        continue;
                                    }
                                    if drop_until_keyframe {
                                        if !frame.is_keyframe {
                                            continue;
                                        }
                                        drop_until_keyframe = false;
                                    }
                                    let _ = send(
                                        &writer,
                                        &Client::OnEncodedVideoFrame {
                                            pc_id,
                                            receiver_id,
                                            ssrc: media_ssrc,
                                            rtp_timestamp: frame.rtp_timestamp,
                                            sequence_number: frame.sequence_number,
                                            payload_type: frame.payload_type,
                                            mime_type: mime_type.clone().into(),
                                            is_keyframe: frame.is_keyframe,
                                            payload: frame.data,
                                        },
                                    );
                                }
                            }
                            Err(e) => {
                                log::debug!("video read_rtp ended pc_id={pc_id} track_ssrc={media_ssrc}: {e}");
                                let _ = send(&writer, &Client::OnTrackEnded { pc_id, receiver_id });
                                break;
                            }
                        }
                    }
                });
            }
        })
    }));

    let state_for_dc = Arc::downgrade(state);
    pc.on_data_channel(Box::new(move |dc| {
        let state_for_dc = state_for_dc.clone();
        Box::pin(async move {
            let Some(state_for_dc) = state_for_dc.upgrade() else {
                return;
            };
            if state_for_dc.registry.lock().await.data_channels.len() >= MAX_DATA_CHANNELS {
                log::warn!("refusing a data channel from the remote peer: too many data channels");
                // Closing waits for this handler, so it can't happen in here.
                tokio::spawn(async move {
                    let _ = dc.close().await;
                });
                return;
            }
            let channel_id = state_for_dc.next_remote_channel_id.fetch_add(1, Ordering::Relaxed);

            // Snapshot channel parameters before registering callbacks (the `on_*`
            // closures move `dc` ownership into webrtc-rs internals).
            let label = dc.label().to_string();
            let protocol = dc.protocol().to_string();
            let ordered = dc.ordered();
            let max_packet_life_time = dc.max_packet_lifetime();
            let max_retransmits = dc.max_retransmits();
            let negotiated = dc.negotiated();
            let id = dc.id();

            log::debug!("on_data_channel pc_id={pc_id} channel_id={channel_id} label={label}");
            let _ = send(
                &state_for_dc.writer,
                &Client::OnDataChannel {
                    pc_id,
                    channel_id,
                    label: label.into(),
                    ordered,
                    max_packet_life_time,
                    max_retransmits,
                    protocol: protocol.into(),
                    negotiated,
                    id: Some(id),
                },
            );

            wire_data_channel_events(&state_for_dc, channel_id, &dc).await;
            let mut registry = state_for_dc.registry.lock().await;
            registry.channel_owners.insert(channel_id, pc_id);
            registry.data_channels.insert(channel_id, dc);
        })
    }));
}

fn send<M: EndpointMessage>(writer: &SharedWriter, msg: &M) -> Result<()> {
    crate::ipc::send(writer, msg)
}

#[cfg(test)]
mod tests {
    use super::*;
    use webrtc::ice::network_type::NetworkType;
    use webrtc::stats::RTCStatsType;

    const CONFIG: &str = r#"{"ice_servers":[],"ice_transport_policy":"all","bundle_policy":"balanced","ice_candidate_pool_size":0,"host_candidates":"exposed"}"#;

    fn configuration_with_urls(urls: &[&str]) -> String {
        serde_json::json!({
            "ice_servers": [{ "urls": urls, "username": "user", "credential": "password" }],
            "ice_transport_policy": "all",
            "bundle_policy": "balanced",
            "ice_candidate_pool_size": 0,
            "host_candidates": "obfuscated",
        })
        .to_string()
    }

    // The renderer's end has to stay open for the state to send anything.
    fn new_state(network_access: NetworkAccess) -> (Arc<State>, Transport) {
        let (writer, renderer) = crate::ipc::create_paired_transports().unwrap();
        (Arc::new(State::new(Arc::new(writer), network_access)), renderer)
    }

    #[test]
    fn restricted_remote_candidates_are_filtered() {
        assert!(candidate_targets_restricted_endpoint(
            "candidate:1 1 UDP 2130706431 169.254.169.254 80 typ host"
        ));
        assert!(candidate_targets_restricted_endpoint(
            "a=candidate:1 1 UDP 2130706431 169.254.169.254 50000 typ host"
        ));
        assert!(candidate_targets_restricted_endpoint(
            "candidate:1 1 UDP 2130706431 127.0.0.1 22 typ host"
        ));
        assert!(candidate_targets_restricted_endpoint(
            "candidate:1 1 UDP 2130706431 0.0.0.0 50000 typ host"
        ));
        assert!(candidate_targets_restricted_endpoint(
            "candidate:1 1 UDP 2130706431 :: 50000 typ host"
        ));
        assert!(candidate_targets_restricted_endpoint(
            "candidate:1 1 UDP 2130706431 fe80::1 50000 typ host"
        ));
        assert!(candidate_targets_restricted_endpoint(
            "candidate:1 1 UDP 2130706431 ::ffff:169.254.169.254 50000 typ host"
        ));

        // Loopback ephemeral ports and standard DNS/HTTP/HTTPS ports on public endpoints remain allowed.
        assert!(!candidate_targets_restricted_endpoint(
            "candidate:1 1 UDP 2130706431 127.0.0.1 54321 typ host"
        ));
        assert!(!candidate_targets_restricted_endpoint(
            "candidate:1 1 UDP 2130706431 ::1 54321 typ host"
        ));
        assert!(!candidate_targets_restricted_endpoint(
            "candidate:1 1 UDP 2130706431 203.0.113.10 443 typ srflx"
        ));
        assert!(!candidate_targets_restricted_endpoint(
            "candidate:1 1 UDP 2130706431 203.0.113.10 50000 typ srflx"
        ));
    }

    #[test]
    fn forwards_ice_configuration() {
        let PeerConfiguration {
            configuration: config,
            local_network,
        } = parse_configuration(r#"{"ice_servers":[{"urls":["turn:localhost:3478"],"username":"user","credential":"password"}],"ice_transport_policy":"relay","bundle_policy":"max-bundle","ice_candidate_pool_size":2,"host_candidates":"obfuscated"}"#, NetworkAccess::Allowed).unwrap();
        assert_eq!(local_network, LocalNetwork::Obfuscated);
        assert_eq!(config.ice_servers[0].urls, ["turn:localhost:3478"]);
        assert_eq!(config.ice_servers[0].username, "user");
        assert_eq!(config.ice_servers[0].credential, "password");
        assert_eq!(
            config.ice_transport_policy,
            webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy::Relay
        );
        assert_eq!(
            config.bundle_policy,
            webrtc::peer_connection::policy::bundle_policy::RTCBundlePolicy::MaxBundle
        );
        assert_eq!(config.ice_candidate_pool_size, 2);
    }

    #[test]
    fn keeps_only_reachable_ice_servers() {
        let urls = [
            "stun:192.0.2.1:3478",
            "stun:192.0.2.1:22",
            "turn:192.0.2.1:443?transport=udp",
            "turn:192.0.2.1:3478?transport=tcp",
            "turns:192.0.2.1:5349",
            "stun:192.0.2.1:53",
        ];
        let parsed = parse_configuration(&configuration_with_urls(&urls), NetworkAccess::Allowed).unwrap();
        assert_eq!(
            parsed.configuration.ice_servers[0].urls,
            [
                "stun:192.0.2.1:3478",
                "turn:192.0.2.1:443?transport=udp",
                "stun:192.0.2.1:53"
            ]
        );
        assert!(
            parse_configuration(
                &configuration_with_urls(&["http://example.com"]),
                NetworkAccess::Allowed
            )
            .is_err()
        );
        let too_many = vec!["stun:192.0.2.1:3478"; MAX_ICE_SERVER_URLS + 1];
        assert!(parse_configuration(&configuration_with_urls(&too_many), NetworkAccess::Allowed).is_err());
    }

    #[test]
    fn a_helper_without_network_access_gathers_nothing() {
        let parsed = parse_configuration(
            &configuration_with_urls(&["stun:192.0.2.1:3478"]),
            NetworkAccess::Denied,
        )
        .unwrap();
        assert!(parsed.configuration.ice_servers.is_empty());
        assert_eq!(parsed.configuration.ice_transport_policy, RTCIceTransportPolicy::Relay);
        assert_eq!(parsed.local_network, LocalNetwork::Unavailable);
    }

    #[test]
    fn candidates_with_host_names_are_dropped() {
        assert!(candidate_needs_name_resolution(
            "candidate:1 1 udp 2130706431 media.example.com 3478 typ host"
        ));
        assert!(!candidate_needs_name_resolution(
            "candidate:1 1 udp 2130706431 192.0.2.1 3478 typ host"
        ));
        assert!(!candidate_needs_name_resolution(
            "candidate:1 1 udp 2130706431 0d4d6f1c-2a3b-4c5d-8e9f-0a1b2c3d4e5f.local 3478 typ host"
        ));
        let sdp = "v=0\r\na=candidate:1 1 udp 1 media.example.com 3478 typ host\r\na=candidate:2 1 udp 1 192.0.2.1 3478 typ host\r\n";
        assert_eq!(
            remove_candidates_needing_name_resolution(sdp),
            "v=0\r\na=candidate:2 1 udp 1 192.0.2.1 3478 typ host\r\n"
        );
    }

    #[tokio::test]
    async fn ice_server_names_are_looked_up_through_the_renderer() {
        use crate::ipc::ClientMessage;
        let (writer, renderer) = crate::ipc::create_paired_transports().unwrap();
        let state = Arc::new(State::new(Arc::new(writer), NetworkAccess::Allowed));
        let lookups = state.clone();
        let renderer = std::thread::spawn(move || {
            let (bytes, attachments) = renderer.receive().unwrap().into_parts();
            let ClientMessage::ResolveHost(request) = ClientMessage::decode(bytes.as_ref(), attachments).unwrap()
            else {
                panic!("expected a host lookup");
            };
            assert_eq!(to_string(request.host), "stun.example");
            lookups.host_lookups.finish(
                request.request_id,
                vec!["192.0.2.1".to_owned(), "2001:db8::1".to_owned()],
            );
        });
        let servers = resolve_ice_servers(
            &state,
            vec![RTCIceServer {
                urls: vec![
                    "stun:stun.example:3478".to_owned(),
                    "stun:198.51.100.1:3478".to_owned(),
                    "stun:stun.example:3479".to_owned(),
                ],
                ..Default::default()
            }],
        )
        .await;
        renderer.join().unwrap();
        // The renderer answers a single lookup, so both URLs naming the host share it.
        assert_eq!(
            servers[0].urls,
            ["stun:192.0.2.1:3478", "stun:198.51.100.1:3478", "stun:192.0.2.1:3479"]
        );
    }

    fn post<M: EndpointMessage>(renderer: &Transport, message: &M) {
        let (bytes, attachments) = crate::ipc::encode(message).unwrap();
        renderer.post_message(bytes, attachments).unwrap();
    }

    /// Waits for the service's next message to the renderer, which may be a client event or a synchronous answer.
    fn receive(renderer: &Transport) -> Result<crate::ipc::ClientMessage, Message> {
        let (bytes, attachments) = renderer.receive().expect("the service hung up").into_parts();
        // None of the messages these tests expect carry attachments.
        match crate::ipc::ClientMessage::decode(bytes.as_ref(), Vec::new()) {
            Ok(message) => Ok(message),
            Err(_) => Err(Message::decode(bytes.as_ref(), attachments).expect("an answer from the service")),
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn synchronous_requests_do_not_wait_for_host_lookups() {
        use crate::ipc::ClientMessage;
        let (service, renderer) = crate::ipc::create_paired_transports().unwrap();
        let service = tokio::spawn(run(service, NetworkAccess::Allowed));
        let renderer = Arc::new(renderer);

        let elapsed = tokio::task::spawn_blocking({
            let renderer = renderer.clone();
            move || {
                post(
                    &renderer,
                    &Server::CreatePeerConnection {
                        pc_id: 1,
                        configuration: configuration_with_urls(&["stun:stun.example:3478"]).into(),
                    },
                );
                assert!(matches!(
                    receive(&renderer),
                    Err(Message::CreatePeerConnectionResponse(_))
                ));
                assert!(matches!(receive(&renderer), Ok(ClientMessage::ResolveHost(_))));

                // The renderer leaves the lookup unanswered while it waits for an answer of its own, as it does in
                // RTCRtpSender::get_parameters().
                let started = std::time::Instant::now();
                post(&renderer, &Server::GetSenderSsrc { sender_id: 1 });
                let Err(Message::GetSenderSsrcResponse(response)) = receive(&renderer) else {
                    panic!("expected the sender's SSRC");
                };
                assert_eq!(response.ssrc, 0);
                started.elapsed()
            }
        })
        .await
        .unwrap();
        assert!(
            elapsed < HOST_LOOKUP_TIMEOUT / 2,
            "the answer waited {elapsed:?} for the host lookups"
        );

        drop(renderer);
        tokio::time::timeout(Duration::from_secs(10), service)
            .await
            .expect("the service outlived its renderer")
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn a_peer_connection_id_cannot_be_reused() {
        let (state, _renderer) = new_state(NetworkAccess::Allowed);
        for _ in 0..2 {
            command(
                &state,
                Server::CreatePeerConnection {
                    pc_id: 1,
                    configuration: CONFIG.to_owned().into(),
                },
            )
            .await;
        }
        let first = find_pc(&state, 1).await.unwrap();
        assert_eq!(state.registry.lock().await.pcs.len(), 1);
        command(&state, Server::ClosePeerConnection { pc_id: 1 }).await;
        assert!(state.registry.lock().await.pc_ids.is_empty());
        command(
            &state,
            Server::CreatePeerConnection {
                pc_id: 1,
                configuration: CONFIG.to_owned().into(),
            },
        )
        .await;
        assert!(!Arc::ptr_eq(&first, &find_pc(&state, 1).await.unwrap()));
        command(&state, Server::ClosePeerConnection { pc_id: 1 }).await;
    }

    #[test]
    fn candidates_keep_their_media_section() {
        let candidates = extract_candidate_lines(
            "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=candidate:one\r\na=mid:audio\r\na=candidate:one\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:video\r\na=candidate:two\r\n",
        );
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0].sdp_mid.as_deref(), Some("audio"));
        assert_eq!(candidates[0].sdp_mline_index, Some(0));
        assert_eq!(candidates[1].sdp_mid.as_deref(), Some("video"));
        assert_eq!(candidates[1].sdp_mline_index, Some(1));
    }

    fn candidate_stats(stats_type: RTCStatsType, candidate_type: CandidateType, ip: &str) -> ICECandidateStats {
        ICECandidateStats {
            timestamp: tokio::time::Instant::now(),
            stats_type,
            id: String::new(),
            candidate_type,
            deleted: false,
            ip: ip.to_owned(),
            network_type: NetworkType::Udp4,
            port: 9,
            priority: 0,
            relay_protocol: String::new(),
            url: String::new(),
        }
    }

    #[test]
    fn peer_reflexive_remote_candidates_hide_their_address() {
        let local = candidate_stats(RTCStatsType::LocalCandidate, CandidateType::Host, "local-host.local");
        let signaled = candidate_stats(RTCStatsType::RemoteCandidate, CandidateType::Host, "remote-host.local");
        let learned = candidate_stats(RTCStatsType::RemoteCandidate, CandidateType::PeerReflexive, "192.0.2.1");
        let report = StatsReport {
            reports: HashMap::from([
                ("local".to_owned(), StatsReportType::LocalCandidate(local)),
                ("signaled".to_owned(), StatsReportType::RemoteCandidate(signaled)),
                ("learned".to_owned(), StatsReportType::RemoteCandidate(learned)),
            ]),
        };
        let serialized = serialize_stats(report).unwrap();
        assert!(!serialized.contains("192.0.2.1"));
        assert!(!serialized.contains("\"ip\""));
        let entries: serde_json::Value = serde_json::from_str(&serialized).unwrap();
        assert_eq!(entries["local"]["address"], "local-host.local");
        assert_eq!(entries["signaled"]["address"], "remote-host.local");
        assert_eq!(entries["learned"].get("address"), Some(&serde_json::Value::Null));
    }

    #[test]
    fn rollback_has_the_correct_type() {
        let description = parse_session_description("rollback", String::new()).unwrap();
        assert_eq!(
            description.sdp_type,
            webrtc::peer_connection::sdp::sdp_type::RTCSdpType::Rollback
        );
    }

    async fn command<M: EndpointMessage>(state: &Arc<State>, message: M) {
        let (bytes, attachments) = crate::ipc::encode(&message).unwrap();
        let message = Message::decode(&bytes, attachments).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), dispatch(state, message))
            .await
            .expect("IPC command deadlocked")
            .unwrap();
    }

    #[tokio::test]
    async fn receive_only_video_accepts_h264_only_answer() {
        use webrtc::api::{APIBuilder, media_engine::MediaEngine};
        use webrtc::rtp_transceiver::rtp_codec::{RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType};
        let (state, _renderer) = new_state(NetworkAccess::Allowed);
        command(
            &state,
            Server::CreatePeerConnection {
                pc_id: 1,
                configuration: CONFIG.to_owned().into(),
            },
        )
        .await;
        command(
            &state,
            Server::AddTransceiver {
                pc_id: 1,
                transceiver_id: 1,
                kind: "video".to_owned().into(),
                direction: "recvonly".to_owned().into(),
            },
        )
        .await;
        let local = find_pc(&state, 1).await.unwrap();
        // Discord selects H.264 even when no video is being sent.
        let mut media = MediaEngine::default();
        media
            .register_codec(
                RTCRtpCodecParameters {
                    capability: RTCRtpCodecCapability {
                        mime_type: "video/H264".to_owned(),
                        clock_rate: 90000,
                        sdp_fmtp_line: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f"
                            .to_owned(),
                        ..Default::default()
                    },
                    payload_type: 102,
                    ..Default::default()
                },
                RTPCodecType::Video,
            )
            .unwrap();
        let remote = APIBuilder::new()
            .with_media_engine(media)
            .build()
            .new_peer_connection(RTCConfiguration::default())
            .await
            .unwrap();
        let offer = local.create_offer(None).await.unwrap();
        local.set_local_description(offer.clone()).await.unwrap();
        remote.set_remote_description(offer).await.unwrap();
        let answer = remote.create_answer(None).await.unwrap();
        assert!(answer.sdp.contains("H264/90000"));
        assert!(!answer.sdp.contains("VP8/90000"));
        remote.set_local_description(answer.clone()).await.unwrap();
        let result = local.set_remote_description(answer).await;
        local.close().await.unwrap();
        remote.close().await.unwrap();
        result.expect("receive-only video must not try to bind a placeholder VP8 sender");
    }

    #[tokio::test]
    async fn sendonly_video_transceiver_emits_rtx_and_fid_and_accepts_h264_answer() {
        use webrtc::api::{APIBuilder, media_engine::MediaEngine};
        use webrtc::rtp_transceiver::rtp_codec::{RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType};
        let (state, _renderer) = new_state(NetworkAccess::Allowed);
        command(
            &state,
            Server::CreatePeerConnection {
                pc_id: 1,
                configuration: CONFIG.to_owned().into(),
            },
        )
        .await;
        command(
            &state,
            Server::AddTransceiver {
                pc_id: 1,
                transceiver_id: 1,
                kind: "video".to_owned().into(),
                direction: "sendonly".to_owned().into(),
            },
        )
        .await;
        let local = find_pc(&state, 1).await.unwrap();
        let offer = local.create_offer(None).await.unwrap();
        assert!(offer.sdp.contains("rtx/90000"), "offer must include video/rtx");
        assert!(
            offer.sdp.contains("a=ssrc-group:FID "),
            "sendonly video offer must include a=ssrc-group:FID"
        );
        assert!(
            offer.sdp.contains("a=ssrc:"),
            "sendonly video offer must include a=ssrc:"
        );
        assert!(
            offer.sdp.contains("a=msid:"),
            "sendonly video offer must include a=msid:"
        );

        let (invalid_ok, _, _) = apply_description(&state, 1, "offer", "not valid sdp".to_owned(), true).await;
        assert!(!invalid_ok, "invalid munged local SDP must be rejected");

        let munged_sdp = offer.sdp.replacen(
            "a=rtpmap:102 H264/90000",
            "a=rtpmap:102 H264/90000\r\na=rtcp-fb:102 rrtr",
            1,
        );
        assert_ne!(munged_sdp, offer.sdp, "offer must include H264 rtpmap");
        assert!(offer.sdp.contains("VP8/90000"), "sendonly video offer must include VP8");
        assert!(
            offer.sdp.contains("H264/90000"),
            "sendonly video offer must include H264"
        );
        let (munged_ok, err_kind, _) = apply_description(&state, 1, "offer", munged_sdp, true).await;
        assert!(!munged_ok, "unsupported munged offer SDP must be rejected");
        assert_eq!(err_kind, "OperationError");

        let (offer_ok, offer_err_kind, offer_err_msg) =
            apply_description(&state, 1, "offer", offer.sdp.clone(), true).await;
        assert!(offer_ok, "generated offer SDP failed: {offer_err_kind} {offer_err_msg}");

        let mut media = MediaEngine::default();
        media
            .register_codec(
                RTCRtpCodecParameters {
                    capability: RTCRtpCodecCapability {
                        mime_type: "video/H264".to_owned(),
                        clock_rate: 90000,
                        sdp_fmtp_line: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f"
                            .to_owned(),
                        ..Default::default()
                    },
                    payload_type: 102,
                    ..Default::default()
                },
                RTPCodecType::Video,
            )
            .unwrap();
        let remote = APIBuilder::new()
            .with_media_engine(media)
            .build()
            .new_peer_connection(RTCConfiguration::default())
            .await
            .unwrap();
        remote.set_remote_description(offer).await.unwrap();
        let answer = remote.create_answer(None).await.unwrap();
        assert!(answer.sdp.contains("H264/90000"));
        assert!(!answer.sdp.contains("VP8/90000"));
        remote.set_local_description(answer.clone()).await.unwrap();

        let (answer_ok, answer_err_kind, answer_err_msg) =
            apply_description(&state, 1, "answer", answer.sdp, false).await;
        remote.close().await.unwrap();
        command(&state, Server::ClosePeerConnection { pc_id: 1 }).await;
        assert!(
            answer_ok,
            "sendonly placeholder video must bind negotiated remote codec: {answer_err_kind} {answer_err_msg}"
        );
    }

    #[tokio::test]
    async fn closing_peer_releases_only_its_resources() {
        let (state, _renderer) = new_state(NetworkAccess::Allowed);
        for pc_id in [1, 2] {
            command(
                &state,
                Server::CreatePeerConnection {
                    pc_id,
                    configuration: CONFIG.to_owned().into(),
                },
            )
            .await;
            if pc_id == 1 {
                command(
                    &state,
                    Server::AddTransceiver {
                        pc_id,
                        transceiver_id: pc_id,
                        kind: "audio".to_owned().into(),
                        direction: "recvonly".to_owned().into(),
                    },
                )
                .await;
            }
            command(
                &state,
                Server::AddAudioTrack {
                    pc_id,
                    sender_id: pc_id,
                },
            )
            .await;
            command(
                &state,
                Server::AddAudioTrack {
                    pc_id,
                    sender_id: pc_id,
                },
            )
            .await;
            let pc = find_pc(&state, pc_id).await.unwrap();
            assert_eq!(
                pc.get_transceivers().await.len(),
                1,
                "attaching a track must reuse its transceiver"
            );
            command(
                &state,
                Server::AddDataChannel {
                    pc_id,
                    channel_id: pc_id,
                    label: "test".to_owned().into(),
                    ordered: true,
                    max_packet_life_time: None,
                    max_retransmits: None,
                    protocol: String::new().into(),
                    negotiated: false,
                    id: None,
                },
            )
            .await;
        }
        command(&state, Server::ClosePeerConnection { pc_id: 1 }).await;
        command(&state, Server::ClosePeerConnection { pc_id: 1 }).await;
        {
            let registry = state.registry.lock().await;
            assert!(!registry.pcs.contains_key(&1));
            assert!(!registry.audio_senders.contains_key(&1));
            assert!(!registry.data_channels.contains_key(&1));
            assert!(registry.pcs.contains_key(&2));
            assert!(registry.audio_senders.contains_key(&2));
            assert!(registry.data_channels.contains_key(&2));
        }
        command(&state, Server::ClosePeerConnection { pc_id: 2 }).await;
        assert!(state.registry.lock().await.channel_owners.is_empty());
        assert_eq!(
            Arc::strong_count(&state),
            1,
            "peer callbacks must not retain the service"
        );
    }

    #[test]
    fn ssltcp_remote_candidates_are_ignored() {
        assert!(candidate_has_unsupported_transport(
            "candidate:2747206055 1 ssltcp 1518280447 192.0.2.1 443 typ relay raddr 0.0.0.0 rport 0 generation 0"
        ));
        assert!(candidate_has_unsupported_transport(
            "a=candidate:1 1 SSLTCP 123 192.0.2.1 443 typ relay"
        ));
        assert!(!candidate_has_unsupported_transport(
            "candidate:1 1 udp 2122260223 192.0.2.1 54321 typ host"
        ));
        assert!(!candidate_has_unsupported_transport(
            "candidate:1 1 tcp 1518280447 192.0.2.1 9 typ host tcptype active"
        ));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn vp8_video_loopback_emits_assembled_encoded_video_frame() {
        use crate::ipc::ClientMessage;
        use bytes::Bytes;
        use std::time::Duration;
        use webrtc::api::media_engine::MIME_TYPE_VP8;
        use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
        use webrtc::media::Sample;
        use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
        use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
        use webrtc::track::track_local::TrackLocal;

        let (state, renderer) = new_state(NetworkAccess::Allowed);
        let (msg_tx, mut msg_rx) = tokio::sync::mpsc::unbounded_channel();
        let reader_thread = std::thread::spawn(move || {
            while let Some(received) = renderer.receive() {
                let (bytes, _) = received.into_parts();
                if let Ok(message) = ClientMessage::decode(bytes.as_ref(), Vec::new())
                    && msg_tx.send(message).is_err()
                {
                    break;
                }
            }
        });

        command(
            &state,
            Server::CreatePeerConnection {
                pc_id: 1,
                configuration: CONFIG.to_owned().into(),
            },
        )
        .await;
        command(
            &state,
            Server::AddTransceiver {
                pc_id: 1,
                transceiver_id: 1,
                kind: "video".to_owned().into(),
                direction: "recvonly".to_owned().into(),
            },
        )
        .await;

        let remote_api = crate::peer::build_default_api().unwrap();
        let remote = Arc::new(
            remote_api
                .new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let video_track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_VP8.to_owned(),
                clock_rate: 90000,
                ..Default::default()
            },
            "video".to_owned(),
            "remote-stream".to_owned(),
        ));
        remote
            .add_track(Arc::clone(&video_track) as Arc<dyn TrackLocal + Send + Sync>)
            .await
            .unwrap();

        let state_for_ice = Arc::clone(&state);
        remote.on_ice_candidate(Box::new(move |candidate| {
            let state = Arc::clone(&state_for_ice);
            Box::pin(async move {
                let Some(candidate) = candidate else {
                    return;
                };
                let Ok(json) = candidate.to_json() else {
                    return;
                };
                command(
                    &state,
                    Server::AddIceCandidate {
                        pc_id: 1,
                        request_id: 10,
                        candidate: json.candidate.into(),
                        sdp_mid: json.sdp_mid.map(Into::into),
                        sdp_mline_index: json.sdp_mline_index.map(u32::from),
                        ufrag: json.username_fragment.map(Into::into),
                    },
                )
                .await;
            })
        }));

        let offer = remote.create_offer(None).await.unwrap();
        remote.set_local_description(offer.clone()).await.unwrap();
        command(
            &state,
            Server::SetRemoteDescription {
                pc_id: 1,
                request_id: 1,
                sdp_type: "offer".to_owned().into(),
                sdp: offer.sdp.into(),
            },
        )
        .await;
        command(
            &state,
            Server::CreateAnswer {
                pc_id: 1,
                request_id: 2,
            },
        )
        .await;

        let answer_sdp = loop {
            match tokio::time::timeout(Duration::from_secs(5), msg_rx.recv())
                .await
                .expect("timed out waiting for CreateAnswerResult")
                .expect("IPC channel closed")
            {
                ClientMessage::OnCreateAnswerResult(res) => {
                    assert!(res.ok, "create_answer failed: {}", to_string(res.error_message));
                    break to_string(res.sdp);
                }
                ClientMessage::OnIceCandidate(cand) => {
                    if let Some(c) = to_optional_string(cand.candidate) {
                        let _ = remote
                            .add_ice_candidate(RTCIceCandidateInit {
                                candidate: c,
                                sdp_mid: to_optional_string(cand.sdp_mid),
                                sdp_mline_index: cand.sdp_mline_index.map(|v| v as u16),
                                ..Default::default()
                            })
                            .await;
                    }
                }
                _ => {}
            }
        };

        command(
            &state,
            Server::SetLocalDescription {
                pc_id: 1,
                request_id: 3,
                sdp_type: "answer".to_owned().into(),
                sdp: answer_sdp.clone().into(),
            },
        )
        .await;
        remote
            .set_remote_description(RTCSessionDescription::answer(answer_sdp).unwrap())
            .await
            .unwrap();

        let vp8_keyframe = [0x10u8, 0x00, 0x00, 0x9D, 0x01, 0x2A, 0x10, 0x00, 0x10, 0x00];
        let mut received_video = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let mut tick = tokio::time::interval(Duration::from_millis(50));

        while tokio::time::Instant::now() < deadline && received_video.is_none() {
            tokio::select! {
                _ = tick.tick() => {
                    let _ = video_track.write_sample(&Sample {
                        data: Bytes::copy_from_slice(&vp8_keyframe),
                        duration: Duration::from_millis(33),
                        ..Default::default()
                    }).await;
                }
                maybe_msg = msg_rx.recv() => {
                    let Some(msg) = maybe_msg else {
                        break;
                    };
                    match msg {
                        ClientMessage::OnIceCandidate(cand) => {
                            if let Some(c) = to_optional_string(cand.candidate) {
                                let _ = remote.add_ice_candidate(RTCIceCandidateInit {
                                    candidate: c,
                                    sdp_mid: to_optional_string(cand.sdp_mid),
                                    sdp_mline_index: cand.sdp_mline_index.map(|v| v as u16),
                                    ..Default::default()
                                }).await;
                            }
                        }
                        ClientMessage::OnEncodedVideoFrame(frame) => {
                            received_video = Some(frame);
                        }
                        _ => {}
                    }
                }
            }
        }

        let frame = received_video.expect("expected OnEncodedVideoFrame from VP8 loopback");
        assert!(to_string(frame.mime_type).eq_ignore_ascii_case("video/vp8"));
        assert!(frame.is_keyframe);
        assert_eq!(frame.payload, vp8_keyframe);

        let _ = tokio::time::timeout(Duration::from_secs(2), remote.close()).await;
        command(&state, Server::ClosePeerConnection { pc_id: 1 }).await;
        drop(msg_rx);
        drop(state);
        drop(reader_thread);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn h264_video_send_and_receive_loopback() {
        use crate::ipc::ClientMessage;
        use crate::video_rx::{VideoCodec, VideoFrameAssembler};
        use std::time::Duration;
        use webrtc::api::APIBuilder;
        use webrtc::api::media_engine::MediaEngine;
        use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
        use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
        use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
        use webrtc::rtp_transceiver::rtp_codec::{RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType};

        let (state, renderer) = new_state(NetworkAccess::Allowed);
        let (msg_tx, mut msg_rx) = tokio::sync::mpsc::unbounded_channel();
        let reader_thread = std::thread::spawn(move || {
            while let Some(received) = renderer.receive() {
                let (bytes, _) = received.into_parts();
                if let Ok(message) = ClientMessage::decode(bytes.as_ref(), Vec::new())
                    && msg_tx.send(message).is_err()
                {
                    break;
                }
            }
        });

        command(
            &state,
            Server::CreatePeerConnection {
                pc_id: 1,
                configuration: CONFIG.to_owned().into(),
            },
        )
        .await;
        command(
            &state,
            Server::AddVideoTrack {
                pc_id: 1,
                sender_id: 42,
                mime_type: "video/H264".to_owned().into(),
            },
        )
        .await;

        let local_ssrc = loop {
            if let ClientMessage::OnVideoTrackAdded(added) = tokio::time::timeout(Duration::from_secs(5), msg_rx.recv())
                .await
                .expect("timed out waiting for OnVideoTrackAdded")
                .expect("IPC channel closed")
            {
                assert_eq!(added.pc_id, 1);
                assert_eq!(added.sender_id, 42);
                assert_ne!(added.ssrc, 0);
                assert!(to_string(added.mime_type).eq_ignore_ascii_case("video/h264"));
                break added.ssrc;
            }
        };

        let mut media = MediaEngine::default();
        media
            .register_codec(
                RTCRtpCodecParameters {
                    capability: RTCRtpCodecCapability {
                        mime_type: "video/H264".to_owned(),
                        clock_rate: 90000,
                        sdp_fmtp_line: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f"
                            .to_owned(),
                        ..Default::default()
                    },
                    payload_type: 102,
                    ..Default::default()
                },
                RTPCodecType::Video,
            )
            .unwrap();
        let remote_api = APIBuilder::new().with_media_engine(media).build();
        let remote = Arc::new(
            remote_api
                .new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );

        let (rx_frame_tx, mut rx_frame_rx) = tokio::sync::mpsc::unbounded_channel();
        let remote_for_pli = Arc::clone(&remote);
        remote.on_track(Box::new(move |track, _, _| {
            let rx_frame_tx = rx_frame_tx.clone();
            let remote_for_pli = Arc::clone(&remote_for_pli);
            let media_ssrc = track.ssrc();
            Box::pin(async move {
                let mut assembler = VideoFrameAssembler::new(VideoCodec::H264);
                let mut sent_pli = false;
                while let Ok((pkt, _)) = track.read_rtp().await {
                    if !sent_pli {
                        sent_pli = true;
                        let _ = remote_for_pli
                            .write_rtcp(&[Box::new(PictureLossIndication {
                                sender_ssrc: 0,
                                media_ssrc,
                            })])
                            .await;
                    }
                    for frame in assembler.push_packet(pkt).frames {
                        let _ = rx_frame_tx.send(frame);
                    }
                }
            })
        }));

        let state_for_ice = Arc::clone(&state);
        remote.on_ice_candidate(Box::new(move |candidate| {
            let state = Arc::clone(&state_for_ice);
            Box::pin(async move {
                let Some(candidate) = candidate else {
                    return;
                };
                let Ok(json) = candidate.to_json() else {
                    return;
                };
                command(
                    &state,
                    Server::AddIceCandidate {
                        pc_id: 1,
                        request_id: 10,
                        candidate: json.candidate.into(),
                        sdp_mid: json.sdp_mid.map(Into::into),
                        sdp_mline_index: json.sdp_mline_index.map(u32::from),
                        ufrag: json.username_fragment.map(Into::into),
                    },
                )
                .await;
            })
        }));

        command(
            &state,
            Server::CreateOffer {
                pc_id: 1,
                request_id: 1,
                ice_restart: false,
            },
        )
        .await;
        let offer_sdp = loop {
            if let ClientMessage::OnCreateOfferResult(res) = tokio::time::timeout(Duration::from_secs(5), msg_rx.recv())
                .await
                .expect("timed out waiting for CreateOfferResult")
                .expect("IPC channel closed")
            {
                assert!(res.ok, "create_offer failed: {}", to_string(res.error_message));
                break to_string(res.sdp);
            }
        };

        command(
            &state,
            Server::SetLocalDescription {
                pc_id: 1,
                request_id: 2,
                sdp_type: "offer".to_owned().into(),
                sdp: offer_sdp.clone().into(),
            },
        )
        .await;
        remote
            .set_remote_description(RTCSessionDescription::offer(offer_sdp).unwrap())
            .await
            .unwrap();
        let answer = remote.create_answer(None).await.unwrap();
        assert!(answer.sdp.contains("H264/90000"));
        remote.set_local_description(answer.clone()).await.unwrap();
        command(
            &state,
            Server::SetRemoteDescription {
                pc_id: 1,
                request_id: 3,
                sdp_type: "answer".to_owned().into(),
                sdp: answer.sdp.into(),
            },
        )
        .await;

        let _ = local_ssrc;
        // Minimal Annex-B SPS + PPS + IDR slice.
        let h264_annex_b = [
            0x00u8, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1F, 0xE9, 0x01, 0x40, 0x7B, 0x20, 0x00, 0x00, 0x00, 0x01,
            0x68, 0xCE, 0x06, 0xE2, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, 0xA0,
        ];

        let mut received_assembled = None;
        let mut received_pli = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let mut tick = tokio::time::interval(Duration::from_millis(50));

        while tokio::time::Instant::now() < deadline && (received_assembled.is_none() || !received_pli) {
            tokio::select! {
                _ = tick.tick() => {
                    command(
                        &state,
                        Server::VideoTrackEncodedFrame {
                            sender_id: 42,
                            duration_micros: 33_000,
                            payload: h264_annex_b.to_vec(),
                        },
                    )
                    .await;
                }
                maybe_frame = rx_frame_rx.recv() => {
                    if let Some(frame) = maybe_frame
                        && received_assembled.is_none()
                    {
                        received_assembled = Some(frame);
                    }
                }
                maybe_msg = msg_rx.recv() => {
                    let Some(msg) = maybe_msg else {
                        break;
                    };
                    match msg {
                        ClientMessage::OnIceCandidate(cand) => {
                            if let Some(c) = to_optional_string(cand.candidate) {
                                let _ = remote.add_ice_candidate(RTCIceCandidateInit {
                                    candidate: c,
                                    sdp_mid: to_optional_string(cand.sdp_mid),
                                    sdp_mline_index: cand.sdp_mline_index.map(|v| v as u16),
                                    ..Default::default()
                                }).await;
                            }
                        }
                        ClientMessage::OnVideoKeyframeRequested(req)
                            if req.pc_id == 1 && req.sender_id == 42 =>
                        {
                            received_pli = true;
                        }
                        _ => {}
                    }
                }
            }
        }

        let assembled = received_assembled.expect("expected assembled H.264 frame at remote peer");
        assert!(assembled.is_keyframe);
        assert!(!assembled.data.is_empty());
        assert!(received_pli, "expected RTCP PLI to trigger OnVideoKeyframeRequested");

        let _ = tokio::time::timeout(Duration::from_secs(2), remote.close()).await;
        command(&state, Server::ClosePeerConnection { pc_id: 1 }).await;
        drop(msg_rx);
        drop(rx_frame_rx);
        drop(state);
        drop(reader_thread);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sendonly_video_offer_negotiates_vp8_when_remote_drops_h264() {
        use crate::ipc::ClientMessage;
        use crate::video_rx::{VideoCodec, VideoFrameAssembler};
        use std::time::Duration;
        use webrtc::api::APIBuilder;
        use webrtc::api::media_engine::MediaEngine;
        use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
        use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
        use webrtc::rtp_transceiver::rtp_codec::{RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType};

        let (state, renderer) = new_state(NetworkAccess::Allowed);
        let (msg_tx, mut msg_rx) = tokio::sync::mpsc::unbounded_channel();
        let (gathered_tx, gathered_rx) = tokio::sync::oneshot::channel();
        let reader_thread = std::thread::spawn(move || {
            let mut gathered_tx = Some(gathered_tx);
            let mut gathered_candidates = 0;
            while let Some(received) = renderer.receive() {
                let (bytes, _) = received.into_parts();
                if let Ok(message) = ClientMessage::decode(bytes.as_ref(), Vec::new()) {
                    let gathering_complete = if let ClientMessage::OnIceCandidate(candidate) = &message {
                        if candidate.candidate.is_some() {
                            gathered_candidates += 1;
                            false
                        } else {
                            true
                        }
                    } else {
                        false
                    };
                    if msg_tx.send(message).is_err() {
                        break;
                    }
                    if gathering_complete && let Some(sender) = gathered_tx.take() {
                        let _ = sender.send(gathered_candidates);
                    }
                }
            }
        });

        command(
            &state,
            Server::CreatePeerConnection {
                pc_id: 1,
                configuration: CONFIG.to_owned().into(),
            },
        )
        .await;
        command(
            &state,
            Server::AddTransceiver {
                pc_id: 1,
                transceiver_id: 1,
                kind: "video".to_owned().into(),
                direction: "sendonly".to_owned().into(),
            },
        )
        .await;
        command(
            &state,
            Server::CreateOffer {
                pc_id: 1,
                request_id: 1,
                ice_restart: false,
            },
        )
        .await;
        let offer_sdp = loop {
            if let ClientMessage::OnCreateOfferResult(res) = tokio::time::timeout(Duration::from_secs(5), msg_rx.recv())
                .await
                .expect("timed out waiting for CreateOfferResult")
                .expect("IPC channel closed")
            {
                assert!(res.ok, "create_offer failed: {}", to_string(res.error_message));
                break to_string(res.sdp);
            }
        };
        assert!(offer_sdp.contains("VP8/90000"), "offer missing VP8: {offer_sdp}");
        assert!(offer_sdp.contains("H264/90000"), "offer missing H264: {offer_sdp}");
        assert!(offer_sdp.contains("rtx/90000"), "offer missing RTX: {offer_sdp}");
        assert!(offer_sdp.contains("a=rtcp-fb:"), "offer missing rtcp-fb: {offer_sdp}");
        assert!(offer_sdp.contains("nack"), "offer missing nack feedback: {offer_sdp}");

        command(
            &state,
            Server::SetLocalDescription {
                pc_id: 1,
                request_id: 2,
                sdp_type: "offer".to_owned().into(),
                sdp: offer_sdp.clone().into(),
            },
        )
        .await;

        let mut media = MediaEngine::default();
        media
            .register_codec(
                RTCRtpCodecParameters {
                    capability: RTCRtpCodecCapability {
                        mime_type: "video/VP8".to_owned(),
                        clock_rate: 90000,
                        ..Default::default()
                    },
                    payload_type: 96,
                    ..Default::default()
                },
                RTPCodecType::Video,
            )
            .unwrap();
        let remote_api = APIBuilder::new().with_media_engine(media).build();
        let remote = Arc::new(
            remote_api
                .new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );

        let (rx_frame_tx, mut rx_frame_rx) = tokio::sync::mpsc::unbounded_channel();
        remote.on_track(Box::new(move |track, _, _| {
            let rx_frame_tx = rx_frame_tx.clone();
            Box::pin(async move {
                let mut assembler = VideoFrameAssembler::new(VideoCodec::Vp8);
                while let Ok((pkt, _)) = track.read_rtp().await {
                    for frame in assembler.push_packet(pkt).frames {
                        let _ = rx_frame_tx.send(frame);
                    }
                }
            })
        }));

        let state_for_ice = Arc::clone(&state);
        remote.on_ice_candidate(Box::new(move |candidate| {
            let state = Arc::clone(&state_for_ice);
            Box::pin(async move {
                let Some(candidate) = candidate else {
                    return;
                };
                let Ok(json) = candidate.to_json() else {
                    return;
                };
                command(
                    &state,
                    Server::AddIceCandidate {
                        pc_id: 1,
                        request_id: 10,
                        candidate: json.candidate.into(),
                        sdp_mid: json.sdp_mid.map(Into::into),
                        sdp_mline_index: json.sdp_mline_index.map(u32::from),
                        ufrag: json.username_fragment.map(Into::into),
                    },
                )
                .await;
            })
        }));

        remote
            .set_remote_description(RTCSessionDescription::offer(offer_sdp).unwrap())
            .await
            .unwrap();
        let answer = remote.create_answer(None).await.unwrap();
        assert!(answer.sdp.contains("VP8/90000"));
        assert!(!answer.sdp.contains("H264/90000"));

        command(
            &state,
            Server::SetRemoteDescription {
                pc_id: 1,
                request_id: 3,
                sdp_type: "answer".to_owned().into(),
                sdp: answer.sdp.clone().into(),
            },
        )
        .await;

        // Both peers must know the remote SDP before trickled candidates are applied.
        remote.set_local_description(answer).await.unwrap();

        // Exercise the ordering that used to lose every candidate while waiting for the track acknowledgement.
        // The reader has queued all local candidates before AddVideoTrack can produce its acknowledgement.
        let gathered_candidates = tokio::time::timeout(Duration::from_secs(5), gathered_rx)
            .await
            .expect("timed out gathering local ICE candidates")
            .expect("ICE gathering reader closed");
        assert!(
            gathered_candidates > 0,
            "expected a local ICE candidate for the loopback peer"
        );
        let mut forwarded_early_candidates = 0;

        command(
            &state,
            Server::AddVideoTrack {
                pc_id: 1,
                sender_id: 1,
                mime_type: "auto".to_owned().into(),
            },
        )
        .await;

        loop {
            match tokio::time::timeout(Duration::from_secs(5), msg_rx.recv())
                .await
                .expect("timed out waiting for OnVideoTrackAdded")
                .expect("IPC channel closed")
            {
                ClientMessage::OnVideoTrackAdded(added) => {
                    assert_eq!(added.pc_id, 1);
                    assert_eq!(added.sender_id, 1);
                    assert_ne!(added.ssrc, 0);
                    let mime_type = to_string(added.mime_type);
                    assert!(
                        mime_type.eq_ignore_ascii_case("video/vp8"),
                        "expected negotiated VP8, got {mime_type}"
                    );
                    break;
                }
                ClientMessage::OnIceCandidate(candidate) => {
                    if let Some(candidate_value) = to_optional_string(candidate.candidate) {
                        remote
                            .add_ice_candidate(RTCIceCandidateInit {
                                candidate: candidate_value,
                                sdp_mid: to_optional_string(candidate.sdp_mid),
                                sdp_mline_index: candidate.sdp_mline_index.map(|value| value as u16),
                                ..Default::default()
                            })
                            .await
                            .expect("early local ICE candidate rejected by the remote peer");
                        forwarded_early_candidates += 1;
                    }
                }
                _ => {}
            }
        }

        assert_eq!(
            forwarded_early_candidates, gathered_candidates,
            "early ICE candidates were discarded"
        );

        let vp8_keyframe = [0x10u8, 0x00, 0x00, 0x9D, 0x01, 0x2A, 0x10, 0x00, 0x10, 0x00];
        let mut received_assembled = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let mut tick = tokio::time::interval(Duration::from_millis(50));

        while tokio::time::Instant::now() < deadline && received_assembled.is_none() {
            tokio::select! {
                _ = tick.tick() => {
                    command(
                        &state,
                        Server::VideoTrackEncodedFrame {
                            sender_id: 1,
                            duration_micros: 33_000,
                            payload: vp8_keyframe.to_vec(),
                        },
                    )
                    .await;
                }
                maybe_frame = rx_frame_rx.recv() => {
                    if let Some(frame) = maybe_frame {
                        received_assembled = Some(frame);
                    }
                }
                maybe_msg = msg_rx.recv() => {
                    let Some(msg) = maybe_msg else {
                        break;
                    };
                    if let ClientMessage::OnIceCandidate(cand) = msg
                        && let Some(c) = to_optional_string(cand.candidate)
                    {
                        let _ = remote
                            .add_ice_candidate(RTCIceCandidateInit {
                                candidate: c,
                                sdp_mid: to_optional_string(cand.sdp_mid),
                                sdp_mline_index: cand.sdp_mline_index.map(|v| v as u16),
                                ..Default::default()
                            })
                            .await;
                    }
                }
            }
        }

        let assembled = received_assembled.expect("expected assembled VP8 frame at remote peer");
        assert!(assembled.is_keyframe);
        assert_eq!(assembled.data, vp8_keyframe);

        let _ = tokio::time::timeout(Duration::from_secs(2), remote.close()).await;
        command(&state, Server::ClosePeerConnection { pc_id: 1 }).await;
        drop(msg_rx);
        drop(rx_frame_rx);
        drop(state);
        drop(reader_thread);
    }
}
