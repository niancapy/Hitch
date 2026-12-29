use hitchd_acp::config::{HitchHomePaths, NodeLocalConfig};
use hitchd_mesh::{
    access_link::{create_access_link, parse_access_link},
    identity::{MeshError, NodeIdentity},
    peer_store::{PeerSource, PeerTrustStore},
    relay::{MeshRouter, Route},
    ssh_bootstrap::RemotePeer,
    ssh_scanner::SshError,
    transport::{MeshFrame, StreamDir},
};
use hitchd_protocol::{
    JsonRpcId, JsonRpcRequest, JsonRpcResponse, JsonRpcSuccess, JsonRpcVersion, NodeId, NodeTarget,
    PtySessionId, RpcCall,
};
use hitchd_storage::{SecretRedactor, Storage};
use serde_json::json;
use std::{fs, sync::Arc, time::Duration};
use tempfile::TempDir;
use tokio::{io::duplex, net::TcpListener, time::timeout};

struct Node {
    router: Arc<MeshRouter>,
    identity: Arc<NodeIdentity>,
    trust: Arc<PeerTrustStore>,
    home: HitchHomePaths,
    _dir: TempDir,
}

impl Node {
    fn new(name: &'static str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = HitchHomePaths::new(dir.path());
        let storage = Storage::open(dir.path(), SecretRedactor::default()).unwrap();
        let trust = Arc::new(PeerTrustStore::open(&home, Arc::new(storage)).unwrap());
        let mut config = NodeLocalConfig::load_readonly_or_default(&home).unwrap();
        config.node_id = name.into();
        config.save_atomic(&home).unwrap();
        let identity = Arc::new(NodeIdentity::load_or_generate(&home).unwrap());
        let router = MeshRouter::new(
            identity.clone(),
            trust.clone(),
            move |route, request| async move {
                assert!(route.is_origin_verified());
                assert_eq!(route.is_direct(), route.hop_count < 2);
                let RpcCall::NodeSettingsGet(target) = request.call else {
                    panic!("wrong method")
                };
                assert_eq!(target.target_node_id.0, name);
                JsonRpcResponse::Success(JsonRpcSuccess {
                    jsonrpc: JsonRpcVersion::V2,
                    id: request.id,
                    result: json!({"node":name, "origin": route.origin_node_id, "hops": route.hop_count, "via": route.via}),
                })
            },
        );
        Self {
            router,
            identity,
            trust,
            home,
            _dir: dir,
        }
    }

    fn id(&self) -> &NodeId {
        self.identity.node_id()
    }

    fn trust_ssh(&self, other: &Node) {
        RemotePeer {
            node_id: other.id().clone(),
            public_key_hex: other.identity.public_key_hex(),
            endpoints: vec!["ssh-target".into()],
        }
        .trust(&self.trust, &other.id().0, true)
        .unwrap();
    }

    async fn link(&self) -> (TcpListener, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let (raw, payload) = create_access_link(&self.identity, "主机 & A", &addr, &[]).unwrap();
        assert!(raw.starts_with("hitch://pair?"));
        assert!(parse_access_link(&raw).unwrap() == payload);
        (listener, raw)
    }

    async fn accept(&self, listener: &TcpListener) -> Result<NodeId, MeshError> {
        self.router
            .accept_ws(listener.accept().await.unwrap().0)
            .await
    }

    async fn pair(&self, server: &Node) {
        let (listener, raw) = server.link().await;
        let (client, host) = timeout(Duration::from_secs(1), async {
            tokio::join!(self.router.pair(&raw), server.accept(&listener))
        })
        .await
        .unwrap();
        assert_eq!(&client.unwrap(), server.id());
        assert_eq!(&host.unwrap(), self.id());
    }

    async fn path(&self, target: &Node, via: Option<&Node>) -> Route {
        timeout(Duration::from_secs(3), async {
            loop {
                if let Ok(route) = self.router.route_to(target.id()) {
                    if route.via.as_ref() == via.map(Node::id) {
                        return route;
                    }
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap()
    }

    async fn rpc(&self, target: &Node, hops: u8, via: Option<&Node>) {
        let request = JsonRpcRequest {
            jsonrpc: JsonRpcVersion::V2,
            id: JsonRpcId::Integer(42),
            call: RpcCall::NodeSettingsGet(NodeTarget {
                target_node_id: target.id().clone(),
            }),
        };
        let response = timeout(
            Duration::from_secs(3),
            self.router.route_rpc(target.id(), request),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            response,
            JsonRpcResponse::Success(JsonRpcSuccess {
                jsonrpc: JsonRpcVersion::V2,
                id: JsonRpcId::Integer(42),
                result: json!({"node":target.id(),"origin":self.id(),"hops":hops,"via":via.map(Node::id)}),
            })
        );
    }
}

#[test]
fn persistent_identity_and_atomic_trust_mirror() {
    let a = Node::new("A");
    let b = Node::new("B");
    let key = a.home.state_sqlite().with_file_name("identity.key");
    let loaded = NodeIdentity::load_or_generate(&a.home).unwrap();
    assert_eq!(loaded.node_id(), a.id());
    assert_eq!(loaded.public_key_hex(), a.identity.public_key_hex());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&key).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    a.trust_ssh(&b);
    let signature = b.identity.sign(b"hello");
    a.trust
        .verify_peer_signature(b.id(), b"hello", &signature)
        .unwrap();
    assert!(
        a.trust
            .verify_peer_signature(b.id(), b"wrong", &signature)
            .is_err()
    );
    let db = rusqlite::Connection::open(a.home.state_sqlite()).unwrap();
    db.execute(
        "UPDATE mesh_peers SET last_physical_ms=123, last_logical=9",
        [],
    )
    .unwrap();
    a.trust_ssh(&b);
    let mut peer = a.trust.get_peer(b.id()).unwrap().unwrap();
    assert_eq!(peer.peer_source, PeerSource::SshBootstrap);
    assert_eq!(peer.alias, b.id().0);
    assert_eq!(peer.endpoints, ["ssh-target"]);
    assert!(peer.reconnect_launch);
    assert_eq!((peer.last_physical_ms, peer.last_logical), (123, 9));
    peer.public_key_hex = loaded.public_key_hex();
    assert!(matches!(a.trust.trust_upsert(&peer), Err(MeshError::Auth)));
    let mirror = key.with_file_name("peers.toml");
    let contents = fs::read_to_string(&mirror).unwrap();
    assert!(contents.contains(&b.identity.public_key_hex()));
    assert!(!contents.contains(&hex::encode(fs::read(&key).unwrap())));
    fs::remove_file(&mirror).unwrap();
    fs::create_dir(&mirror).unwrap();
    assert!(a.trust.remove_peer(b.id()).is_err());
    assert_eq!(a.trust.list_peers().unwrap().len(), 1);
    fs::remove_dir(&mirror).unwrap();
    a.trust.remove_peer(b.id()).unwrap();
    assert!(a.trust.list_peers().unwrap().is_empty());
    assert!(
        !fs::read_to_string(mirror)
            .unwrap()
            .contains(&b.identity.public_key_hex())
    );
    fs::write(&key, b"broken").unwrap();
    assert!(NodeIdentity::load_or_generate(&a.home).is_err());
    assert_eq!(fs::read(key).unwrap(), b"broken");
}

#[tokio::test]
async fn signed_pairing_consumes_ticket_and_rejects_impersonation() {
    let a = Node::new("A");
    let b = Node::new("B");
    let (listener, raw) = a.link().await;
    let endpoint = parse_access_link(&raw).unwrap().endpoint_url;
    for changed in [
        raw.replace("hitch://", "http://"),
        raw.replace("pair?", "else?"),
        raw.replace("alias=", "alias=changed"),
        raw.replace("endpoint=ws", "endpoint=http"),
        raw.replace("node_id=A", "node_id=C"),
        raw.replace("&sig=", "&node_id=A&sig="),
        format!("{raw}00"),
    ] {
        assert!(parse_access_link(&changed).is_err());
    }
    let expired = format!(
        "{}&expires_at_ms=1",
        raw.split_once("&expires_at_ms=").unwrap().0
    );
    let signed = format!(
        "{expired}&sig={}",
        hex::encode(a.identity.sign(expired.as_bytes()))
    );
    assert!(matches!(parse_access_link(&signed), Err(MeshError::Link)));
    let (client, server) = timeout(Duration::from_secs(1), async {
        tokio::join!(b.router.pair(&raw), a.accept(&listener))
    })
    .await
    .unwrap();
    assert_eq!(client.unwrap(), *a.id());
    assert_eq!(server.unwrap(), *b.id());
    assert_eq!(
        a.trust.get_peer(b.id()).unwrap().unwrap().public_key_hex,
        b.identity.public_key_hex()
    );
    let paired = b.trust.get_peer(a.id()).unwrap().unwrap();
    assert_eq!(paired.alias, "主机 & A");
    assert_eq!(paired.endpoints, std::slice::from_ref(&endpoint));
    assert_eq!(paired.public_key_hex, a.identity.public_key_hex());
    let stranger = Node::new("C");
    let (replay, server) = tokio::join!(stranger.router.pair(&raw), a.accept(&listener));
    assert!(replay.is_err());
    assert!(matches!(server, Err(MeshError::Auth)));
    assert!(stranger.trust.list_peers().unwrap().is_empty());
    let forged = Node::new("B");
    forged.trust_ssh(&a);
    let (client, server) = tokio::join!(
        forged.router.connect_ws(&endpoint, a.id()),
        a.accept(&listener)
    );
    assert!(client.is_err());
    assert!(matches!(server, Err(MeshError::Auth)));
    assert_eq!(a.trust.list_peers().unwrap().len(), 1);
    b.rpc(&a, 1, None).await;
}

#[tokio::test]
async fn ssh_bootstrap_cannot_replace_an_access_link_pin() {
    let local = Node::new("local");
    let remote = Node::new("remote");
    local.pair(&remote).await;
    let original = local.trust.get_peer(remote.id()).unwrap().unwrap();
    assert_eq!(original.peer_source, PeerSource::AccessLink);
    let impostor = RemotePeer {
        node_id: remote.id().clone(),
        public_key_hex: local.identity.public_key_hex(),
        endpoints: vec!["other:9400".into()],
    };
    assert!(matches!(
        impostor.trust(&local.trust, "other", false),
        Err(SshError::Trust(_))
    ));
    assert_eq!(local.trust.get_peer(remote.id()).unwrap(), Some(original));
}

fn pty(dir: StreamDir, bytes: &[u8]) -> MeshFrame {
    let mut payload = vec![0x42; 16];
    payload.extend_from_slice(bytes);
    MeshFrame::PtyBinary {
        pty_id: PtySessionId("pty-终端".into()),
        stream_dir: dir,
        payload,
    }
}

fn assert_pty(frame: MeshFrame, dir: StreamDir, expected: &[u8]) {
    let MeshFrame::PtyBinary {
        pty_id,
        stream_dir,
        payload,
    } = frame
    else {
        panic!("missing PTY frame")
    };
    assert_eq!(pty_id.0, "pty-终端");
    assert_eq!(stream_dir, dir);
    assert_eq!(payload[..16], [0x42; 16]);
    assert_eq!(&payload[16..], expected);
}

async fn round_trip(a: &Node, c: &Node, via: Option<&Node>) {
    let mut at_a = a.router.subscribe();
    let mut at_c = c.router.subscribe();
    let input: Vec<u8> = (0..=255).cycle().take(70_111).collect();
    let output = [0xff, 0, 1, 27, 91, 48, 109, 0xe2];
    let event = json!({"method":"event.thread","params":{"text":"订阅","seq":37}});
    a.router
        .route_binary_stream(c.id(), MeshFrame::Event(event.clone()))
        .unwrap();
    a.router
        .route_binary_stream(c.id(), pty(StreamDir::Input, &input))
        .unwrap();
    let (event_route, frame) = at_c.recv().await.unwrap();
    assert!(matches!(frame, MeshFrame::Event(value) if value == event));
    assert_eq!(&event_route.origin_node_id, a.id());
    assert_eq!(event_route.via.as_ref(), via.map(Node::id));
    let (pty_route, frame) = at_c.recv().await.unwrap();
    assert_pty(frame, StreamDir::Input, &input);
    assert_ne!(event_route.trace_id, pty_route.trace_id);
    c.router
        .reply_stream(&event_route, MeshFrame::Event(event.clone()))
        .unwrap();
    c.router
        .reply_stream(&pty_route, pty(StreamDir::Output, &output))
        .unwrap();
    let (reply, frame) = at_a.recv().await.unwrap();
    assert_eq!(reply.trace_id, event_route.trace_id);
    assert_eq!(reply.via, event_route.via);
    assert!(matches!(frame, MeshFrame::Event(value) if value == event));
    let (reply, frame) = at_a.recv().await.unwrap();
    assert_eq!(reply.trace_id, pty_route.trace_id);
    assert_eq!(reply.via, pty_route.via);
    assert_eq!(&reply.origin_node_id, c.id());
    assert_pty(frame, StreamDir::Output, &output);
}

#[tokio::test]
async fn three_node_websocket_mesh_routes_both_ways_and_stops_at_two_edges() {
    let a = Node::new("A");
    let b = Node::new("B");
    let c = Node::new("C");
    let d = Node::new("D");
    a.pair(&b).await;
    b.pair(&c).await;
    a.path(&c, Some(&b)).await;
    c.path(&a, Some(&b)).await;
    assert!(a.trust.get_peer(c.id()).unwrap().is_none());
    assert!(!a.router.route_to(c.id()).unwrap().is_origin_verified());
    a.trust_ssh(&c);
    c.trust_ssh(&a);
    tokio::join!(
        a.rpc(&c, 2, Some(&b)),
        c.rpc(&a, 2, Some(&b)),
        a.rpc(&a, 0, None)
    );
    timeout(Duration::from_secs(3), round_trip(&a, &c, Some(&b)))
        .await
        .unwrap();
    d.pair(&c).await;
    b.path(&d, Some(&c)).await;
    assert!(matches!(
        a.router
            .route_binary_stream(d.id(), pty(StreamDir::Input, &[1])),
        Err(MeshError::Offline)
    ));
    let mut notifications = c.router.subscribe();
    let mut replies = a.router.subscribe();
    a.router
        .route_binary_stream(c.id(), MeshFrame::Event(json!(1)))
        .unwrap();
    let (route, _) = timeout(Duration::from_secs(1), notifications.recv())
        .await
        .unwrap()
        .unwrap();
    a.pair(&c).await;
    c.router
        .reply_stream(&route, MeshFrame::Event(json!(2)))
        .unwrap();
    let (reply, _) = timeout(Duration::from_secs(1), replies.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.via.as_ref(), Some(b.id()));
    assert_eq!(reply.trace_id, route.trace_id);
    a.rpc(&c, 1, None).await;
}

#[tokio::test]
async fn trusted_stdio_duplex_multiplexes_rpc_and_pty() {
    let a = Node::new("A");
    let b = Node::new("B");
    a.trust_ssh(&b);
    let (client, server) = duplex(512);
    let (sent, received) = tokio::join!(
        a.router.attach_stream(client, Some(b.id())),
        b.router.attach_stream(server, None)
    );
    assert!(sent.is_err());
    assert!(matches!(received, Err(MeshError::Auth)));
    b.trust_ssh(&a);
    let (client, server) = duplex(512);
    let (sent, received) = tokio::join!(
        a.router.attach_stream(client, Some(b.id())),
        b.router.attach_stream(server, None)
    );
    assert_eq!(sent.unwrap(), *b.id());
    assert_eq!(received.unwrap(), *a.id());
    timeout(Duration::from_secs(5), round_trip(&a, &b, None))
        .await
        .unwrap();
    let mut incoming = b.router.subscribe();
    let bulk = vec![0x81; 512 * 1024];
    a.router
        .route_binary_stream(b.id(), pty(StreamDir::Input, &bulk))
        .unwrap();
    tokio::task::yield_now().await;
    tokio::join!(a.rpc(&b, 1, None), b.rpc(&a, 1, None));
    assert!(
        incoming.is_empty(),
        "control should pass a fragmented PTY frame"
    );
    let (_, frame) = timeout(Duration::from_secs(5), incoming.recv())
        .await
        .unwrap()
        .unwrap();
    assert_pty(frame, StreamDir::Input, &bulk);
}

#[tokio::test]
async fn gateway_upgrade_and_revocation_withdraw_the_relay_route() {
    use axum::{Router, extract::WebSocketUpgrade, routing::get};
    let a = Node::new("A");
    let b = Node::new("B");
    let c = Node::new("C");
    a.pair(&b).await;
    let (listener, raw) = c.link().await;
    let endpoint = parse_access_link(&raw).unwrap().endpoint_url;
    let (accepted, mut result) = tokio::sync::mpsc::channel(1);
    let router = c.router.clone();
    let gateway = Router::new().route(
        "/mesh",
        get(move |ws: WebSocketUpgrade| {
            let router = router.clone();
            let accepted = accepted.clone();
            async move {
                ws.on_upgrade(move |socket| async move {
                    accepted
                        .send(router.accept_upgraded_ws(socket).await)
                        .await
                        .unwrap();
                })
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, gateway).await.unwrap() });
    b.router.pair(&raw).await.unwrap();
    assert_eq!(result.recv().await.unwrap().unwrap(), *b.id());
    a.trust_ssh(&c);
    c.trust_ssh(&a);
    a.path(&c, Some(&b)).await;
    a.rpc(&c, 2, Some(&b)).await;
    let mut at_a = a.router.subscribe();
    c.path(&a, Some(&b)).await;
    c.router
        .route_binary_stream(a.id(), MeshFrame::Event(json!(1)))
        .unwrap();
    let (stale, _) = timeout(Duration::from_secs(1), at_a.recv())
        .await
        .unwrap()
        .unwrap();
    c.trust.remove_peer(b.id()).unwrap();
    timeout(Duration::from_secs(3), async {
        while a.router.route_to(c.id()).is_ok() || b.router.route_to(c.id()).is_ok() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    a.router
        .reply_stream(&stale, MeshFrame::Event(json!(2)))
        .unwrap();
    let (failed, frame) = timeout(Duration::from_secs(1), at_a.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(failed.trace_id, stale.trace_id);
    assert_eq!(&failed.origin_node_id, b.id());
    assert!(
        matches!(frame, MeshFrame::RouteFailed { target_node_id, busy: false } if target_node_id == *c.id())
    );
    assert!(b.router.connect_ws(&endpoint, c.id()).await.is_err());
    assert!(matches!(result.recv().await.unwrap(), Err(MeshError::Auth)));
    a.rpc(&b, 1, None).await;
    server.abort();
}

#[tokio::test]
async fn relay_failure_identifies_one_pty_view_and_direction() {
    let a = Node::new("A");
    let b = Node::new("B");
    let c = Node::new("C");
    a.pair(&b).await;
    b.pair(&c).await;
    a.trust_ssh(&c);
    c.trust_ssh(&a);
    let mut at_a = a.router.subscribe();
    c.path(&a, Some(&b)).await;
    c.router
        .route_binary_stream(a.id(), MeshFrame::Event(json!(1)))
        .unwrap();
    let (stale, _) = timeout(Duration::from_secs(1), at_a.recv())
        .await
        .unwrap()
        .unwrap();
    b.trust.remove_peer(c.id()).unwrap();
    timeout(Duration::from_secs(3), async {
        while b.router.route_to(c.id()).is_ok() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let first = uuid::Uuid::new_v4();
    for (id, key, dir) in [
        ("pty1", first, StreamDir::Input),
        ("pty1", uuid::Uuid::new_v4(), StreamDir::Input),
        ("pty2", first, StreamDir::Input),
        ("pty1", first, StreamDir::Output),
    ] {
        let frame = MeshFrame::PtyBinary {
            pty_id: PtySessionId(id.into()),
            stream_dir: dir,
            payload: key.as_bytes().to_vec(),
        };
        assert_eq!(frame.view_id(), Some(key));
        a.router.reply_stream(&stale, frame).unwrap();
        let (_, failure) = timeout(Duration::from_secs(1), at_a.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(failure, MeshFrame::PtyRouteFailed {
            target_node_id, busy:false, pty_id, view_id, stream_dir,
        } if target_node_id == *c.id() && pty_id.0 == id && view_id == key && stream_dir == dir));
        assert!(at_a.is_empty());
    }
    a.rpc(&b, 1, None).await;
}

#[tokio::test]
async fn blind_relay_rejects_changed_keys_replay_and_via_fallback() {
    use futures::channel::mpsc;
    use hitchd_mesh::transport::blind::{Grant, Records};
    let a = Node::new("agent");
    let b = Node::new("client");
    let middle = Node::new("middle");
    a.pair(&middle).await;
    b.pair(&middle).await;
    a.path(&b, Some(&middle)).await;
    let grant =
        Arc::new(Grant::issue(&a.identity, "wss://relay.invalid", &"A".repeat(43)).unwrap());
    let mut bad = grant.invitation().clone();
    bad.public_key_hex = b.identity.public_key_hex();
    assert!(Grant::accept(bad).is_err());
    let client = Arc::new(Grant::accept(grant.invitation().clone()).unwrap());
    let pair = async |peer: &Node, key: Arc<Grant>| {
        let (c_tx, a_rx) = mpsc::channel(4);
        let (a_tx, c_rx) = mpsc::channel(4);
        let stream = "0123456789abcdef0123456789abcdef";
        tokio::join!(
            a.router
                .attach_blind(Records { tx: a_tx, rx: a_rx }, grant.clone(), stream),
            peer.router
                .attach_blind(Records { tx: c_tx, rx: c_rx }, key, stream)
        )
    };
    let (left, right) = pair(&b, client.clone()).await;
    assert_eq!(&left.unwrap(), b.id());
    assert_eq!(&right.unwrap(), a.id());
    a.rpc(&b, 1, None).await;
    a.router.disconnect(b.id()).await;
    b.router.disconnect(a.id()).await;
    assert!(a.router.route_to(b.id()).is_err());
    assert!(b.router.route_to(a.id()).is_err());
    let replay = Arc::new(Grant::accept(grant.invitation().clone()).unwrap());
    assert!(pair(&b, replay).await.0.is_err());
    let imposter = Node::new("client");
    assert!(pair(&imposter, client.clone()).await.0.is_err());
    assert!(pair(&b, client.clone()).await.0.is_ok());
    a.trust.revoke_blind(Some(b.id())).unwrap();
    a.router.disconnect(b.id()).await;
    b.router.disconnect(a.id()).await;
    assert!(pair(&b, client).await.0.is_err());
    assert!(a.trust.get_peer(b.id()).unwrap().is_none());
}

#[tokio::test]
async fn blind_bound_redial_replaces_half_open_session() {
    use futures::channel::mpsc;
    use hitchd_mesh::transport::blind::{Grant, Records};
    let a = Node::new("agent");
    let b = Node::new("client");
    let grant =
        Arc::new(Grant::issue(&a.identity, "wss://relay.invalid", &"A".repeat(43)).unwrap());
    let client = Arc::new(Grant::accept(grant.invitation().clone()).unwrap());
    let connect = async |stream: &str| {
        let (c_tx, a_rx) = mpsc::channel(4);
        let (a_tx, c_rx) = mpsc::channel(4);
        let keep_open = c_tx.clone();
        let (agent, peer) = tokio::join!(
            a.router
                .attach_blind(Records { tx: a_tx, rx: a_rx }, grant.clone(), stream),
            b.router
                .attach_blind(Records { tx: c_tx, rx: c_rx }, client.clone(), stream)
        );
        assert_eq!(&peer.unwrap(), a.id());
        assert_eq!(&agent.unwrap(), b.id());
        keep_open
    };
    let _half_open = connect("0123456789abcdef0123456789abcdef").await;
    a.rpc(&b, 1, None).await;
    b.router.disconnect(a.id()).await;
    let old = a.router.link_epoch(b.id()).unwrap();
    timeout(
        Duration::from_secs(2),
        connect("fedcba9876543210fedcba9876543210"),
    )
    .await
    .unwrap();
    assert_ne!(a.router.link_epoch(b.id()).unwrap(), old);
    a.rpc(&b, 1, None).await;
    b.rpc(&a, 1, None).await;
}

#[tokio::test]
async fn modified_relay_ciphertext_cannot_consume_invitation() {
    use futures::{SinkExt, StreamExt, channel::mpsc};
    use hitchd_mesh::transport::blind::{Grant, Records};
    use tokio_tungstenite::tungstenite::Bytes;
    let a = Node::new("agent");
    let b = Node::new("client");
    let grant =
        Arc::new(Grant::issue(&a.identity, "wss://relay.invalid", &"A".repeat(43)).unwrap());
    let client = Arc::new(Grant::accept(grant.invitation().clone()).unwrap());
    let (c_tx, mut intercept) = mpsc::channel::<Bytes>(4);
    let (mut forged, a_rx) = mpsc::channel(4);
    let (a_tx, c_rx) = mpsc::channel(4);
    let stream = "0123456789abcdef0123456789abcdef";
    let mut events = a.router.subscribe();
    let (server, peer, ()) = tokio::join!(
        a.router
            .attach_blind(Records { tx: a_tx, rx: a_rx }, grant.clone(), stream),
        b.router
            .attach_blind(Records { tx: c_tx, rx: c_rx }, client, stream),
        async move {
            let hello = intercept.next().await.unwrap();
            assert_eq!(hello.len(), 48);
            forged.send(hello).await.unwrap();
            let mut proof = intercept.next().await.unwrap().to_vec();
            assert!(!proof.windows(6).any(|chunk| chunk == b"client"));
            proof[0] ^= 1;
            forged.send(proof.into()).await.unwrap();
        },
    );
    assert!(server.is_err() && peer.is_err());
    assert_eq!(grant.peer(), None);
    assert!(a.trust.list_peers().unwrap().is_empty());
    assert!(events.try_recv().is_err());
}
