use futures::{SinkExt, StreamExt, future::join_all};
use hitchd_relay::{
    auth::{Auth, issue_token},
    protocol::{encode_data, token_hash},
    server::{Config, router},
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    net::SocketAddr,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error, Message, client::IntoClientRequest},
};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;
const KEY: &str = "shared-test-key";
const SECRET: &str = "0123456789abcdef0123456789abcdef";
const TOKEN: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

async fn start(config: Config) -> SocketAddr {
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let app = router(config).unwrap();
    tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    addr
}

fn shared() -> Config {
    let mut config = Config::new(Auth::new(None, Some(KEY.into())).unwrap());
    config.window = 65536;
    config
}

async fn connect(addr: SocketAddr, path: &str) -> Result<Ws, u16> {
    upgrade(TcpStream::connect(addr).await.unwrap(), addr, path).await
}

async fn upgrade(socket: TcpStream, addr: SocketAddr, path: &str) -> Result<Ws, u16> {
    let mut request = format!("ws://{addr}{path}").into_client_request().unwrap();
    request
        .headers_mut()
        .insert("Sec-WebSocket-Protocol", "hitch-relay.v1".parse().unwrap());
    match tokio_tungstenite::client_async(request, MaybeTlsStream::Plain(socket)).await {
        Ok((ws, _)) => Ok(ws),
        Err(Error::Http(response)) => Err(response.status().as_u16()),
        Err(e) => panic!("{e}"),
    }
}

async fn send(ws: &mut Ws, value: Value) {
    ws.send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}
async fn read(ws: &mut Ws) -> Message {
    timeout(Duration::from_secs(4), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}
async fn control(ws: &mut Ws) -> Value {
    serde_json::from_str(read(ws).await.to_text().unwrap()).unwrap()
}
async fn closed(ws: &mut Ws, code: u16) {
    let Message::Close(Some(frame)) = read(ws).await else {
        panic!("expected close")
    };
    assert_eq!(u16::from(frame.code), code);
}
async fn register(addr: SocketAddr, key: &str, resume: Value) -> (Ws, Value) {
    let th = token_hash(TOKEN);
    let mut ws = connect(addr, &format!("/agent?th={th}")).await.unwrap();
    send(
        &mut ws,
        json!({"type":"register","v":1,"th":th,"credential":key,"resume":resume}),
    )
    .await;
    let result = control(&mut ws).await;
    (ws, result)
}
fn path() -> String {
    format!("/c/{TOKEN}/session")
}
async fn open(addr: SocketAddr, agent: &mut Ws) -> (Ws, String, Value) {
    let mut client = connect(addr, &path()).await.unwrap();
    let open = control(agent).await;
    assert_eq!(open["type"], "open");
    let id = open["id"].as_str().unwrap().to_owned();
    let opened = json!({"type":"opened","id":id});
    send(agent, opened.clone()).await;
    assert_eq!(control(&mut client).await, opened);
    let initial = control(&mut client).await;
    assert_eq!(initial["through"], "0");
    (client, id, initial["epoch"].clone())
}
fn data(id: &str, offset: u64, bytes: &[u8]) -> Message {
    Message::Binary(encode_data(id, offset, bytes).unwrap().into())
}
fn ack(id: &str, epoch: &Value, through: u64) -> Value {
    json!({"type":"ack","id":id,"epoch":epoch,"through":through.to_string()})
}
async fn disconnect(mut agent: Ws, addr: SocketAddr) {
    agent.close(None).await.unwrap();
    // Wait for server-side teardown without opening a competing stream.
    timeout(Duration::from_secs(3), async {
        while agent.next().await.is_some() {}
    })
    .await
    .unwrap();
    assert_eq!(connect(addr, &path()).await.unwrap_err(), 502);
}

#[tokio::test]
async fn http_is_never_proxied_and_upgrade_requires_protocol() {
    let addr = start(shared()).await;
    for (suffix, headers, status) in [
        ("session", "", "403"),
        ("x/y", "", "403"),
        ("session", "Upgrade: broken\r\n", "426"),
    ] {
        let mut s = TcpStream::connect(addr).await.unwrap();
        s.write_all(format!("GET /c/{TOKEN}/{suffix} HTTP/1.1\r\nHost: localhost\r\n{headers}Connection: close\r\n\r\n").as_bytes()).await.unwrap();
        let mut response = String::new();
        s.read_to_string(&mut response).await.unwrap();
        assert!(response.starts_with(&format!("HTTP/1.1 {status}")));
    }
    assert_eq!(connect(addr, &path()).await.unwrap_err(), 404);
    assert_eq!(
        connect(addr, &format!("/c/{TOKEN}/other"))
            .await
            .unwrap_err(),
        403
    );
    let err = connect_async(format!("ws://{addr}/agent?th={}", token_hash(TOKEN)))
        .await
        .unwrap_err();
    assert!(matches!(err,Error::Http(r) if r.status()==426));
}

#[tokio::test]
async fn authenticate_before_claiming_a_route() {
    let addr = start(shared()).await;
    let mut bad = connect(addr, &format!("/agent?th={}", "0".repeat(64)))
        .await
        .unwrap();
    send(
        &mut bad,
        json!({"type":"register","th":token_hash(TOKEN),"v":1,"credential":KEY}),
    )
    .await;
    assert_eq!(control(&mut bad).await["code"], 4002);
    closed(&mut bad, 4002).await;
    let (mut bad, _) = register(addr, "wrong", Value::Null).await;
    closed(&mut bad, 4003).await;
    let (mut agent, ok) = register(addr, KEY, Value::Null).await;
    assert_eq!(ok["window"], 65536);
    let (mut second, error) = register(addr, KEY, Value::Null).await;
    assert_eq!(error["code"], 4000);
    closed(&mut second, 4000).await;
    send(&mut agent, json!({"type":"ping"})).await;
    assert_eq!(control(&mut agent).await["type"], "pong");
}

#[tokio::test]
async fn signed_mode_takes_priority_and_checks_claims() {
    let addr = start(Config::new(
        Auth::new(Some(SECRET.into()), Some(KEY.into())).unwrap(),
    ))
    .await;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let th = token_hash(TOKEN);
    for bad in [
        KEY.into(),
        issue_token(SECRET, "node", &th, now - 200, now - 100).unwrap(),
        issue_token(SECRET, "node", &"1".repeat(64), now, now + 60).unwrap(),
        issue_token(SECRET, "node", &th, now + 300, now + 600).unwrap(),
        issue_token(&"b".repeat(32), "node", &th, now, now + 60).unwrap(),
    ] {
        let (mut agent, _) = register(addr, &bad, Value::Null).await;
        closed(&mut agent, 4401).await;
    }
    let (_agent, ok) = register(
        addr,
        &issue_token(SECRET, "node", &th, now, now + 60).unwrap(),
        Value::Null,
    )
    .await;
    assert_eq!(ok["type"], "registered");
}

#[tokio::test]
async fn stalled_stream_does_not_block_bidirectional_progress() {
    let mut config = shared();
    config.stall = Duration::from_secs(1);
    let addr = start(config).await;
    let (mut agent, ok) = register(addr, KEY, Value::Null).await;
    let (mut a, id_a, _) = open(addr, &mut agent).await;
    let (mut b, id_b, epoch) = open(addr, &mut agent).await;
    for offset in [0, 32768] {
        let frame = data(&id_a, offset, &[42; 32768]);
        agent.send(frame.clone()).await.unwrap();
        assert_eq!(read(&mut a).await, frame);
    }
    let frame = data(&id_b, 0, b"fresh");
    agent.send(frame.clone()).await.unwrap();
    assert_eq!(read(&mut b).await, frame);
    send(&mut b, ack(&id_b, &epoch, 5)).await;
    assert_eq!(control(&mut agent).await, ack(&id_b, &ok["epoch"], 5));
    b.send(frame.clone()).await.unwrap();
    assert_eq!(read(&mut agent).await, frame);
    send(&mut agent, ack(&id_b, &ok["epoch"], 5)).await;
    assert_eq!(control(&mut b).await, ack(&id_b, &epoch, 5));
    closed(&mut a, 1012).await;
    assert_eq!(control(&mut agent).await["id"], id_a);
    let next = data(&id_b, 5, b"ok");
    agent.send(next.clone()).await.unwrap();
    assert_eq!(read(&mut b).await, next);
}

#[tokio::test]
async fn resume_only_unconfirmed_ciphertext_and_rotate_ticket() {
    let addr = start(shared()).await;
    let (mut agent, first) = register(addr, KEY, Value::Null).await;
    let (mut client, id, epoch) = open(addr, &mut agent).await;
    let last = data(&id, 3, b"cipher");
    for frame in [data(&id, 0, b"one"), last.clone()] {
        client.send(frame.clone()).await.unwrap();
        assert_eq!(read(&mut agent).await, frame);
    }
    send(&mut agent, ack(&id, &first["epoch"], 3)).await;
    assert_eq!(control(&mut client).await, ack(&id, &epoch, 3));
    disconnect(agent, addr).await;
    let resume = json!({"ticket":first["resume_ticket"],"streams":[{"id":id,"recv_through":"3","send_through":"0"}]});
    let (mut agent, second) = register(addr, KEY, resume.clone()).await;
    assert_eq!(second["resumed"], true);
    assert_ne!(first["epoch"], second["epoch"]);
    assert_ne!(first["resume_ticket"], second["resume_ticket"]);
    assert_eq!(read(&mut agent).await, last);
    send(&mut agent, ack(&id, &second["epoch"], 9)).await;
    assert_eq!(control(&mut client).await, ack(&id, &epoch, 9));
    disconnect(agent, addr).await;
    let (mut bad, _) = register(addr, KEY, resume).await;
    closed(&mut bad, 4401).await;
    let (_agent,third)=register(addr,KEY,json!({"ticket":second["resume_ticket"],"streams":[{"id":id,"recv_through":"9","send_through":"0"}]})).await;
    assert_eq!(third["resumed"], true);
}

#[tokio::test]
async fn grace_expiry_closes_client_and_frees_route() {
    let mut config = shared();
    config.grace = Duration::from_secs(1);
    config.max_sockets = 1;
    let addr = start(config).await;
    let (mut agent, _) = register(addr, KEY, Value::Null).await;
    let (mut client, _, _) = open(addr, &mut agent).await;
    assert_eq!(connect(addr, &path()).await.unwrap_err(), 503);
    disconnect(agent, addr).await;
    closed(&mut client, 1012).await;
    assert_eq!(connect(addr, &path()).await.unwrap_err(), 404);
}

#[tokio::test]
async fn invalid_ack_and_window_overrun_only_close_the_offending_stream() {
    let addr = start(shared()).await;
    let (mut agent, ok) = register(addr, KEY, Value::Null).await;
    for invalid in [Some(1), Some(65536), None] {
        let (mut client, id, _) = open(addr, &mut agent).await;
        let first = data(&id, 0, &[10; 65535]);
        client.send(first.clone()).await.unwrap();
        assert_eq!(read(&mut agent).await, first);
        if let Some(through) = invalid {
            send(&mut agent, ack(&id, &ok["epoch"], through)).await;
        } else {
            client.send(data(&id, 65535, &[0, 1])).await.unwrap();
        }
        closed(&mut client, 1012).await;
        assert_eq!(control(&mut agent).await["id"], id);
    }
}

#[tokio::test]
async fn aggregate_limit_rejects_new_clients_and_returns_credit_on_close() {
    let mut config = shared();
    config.max_agents = 1;
    config.max_buffered_mb = 1;
    config.window = 1024 * 1024;
    let addr = start(config).await;
    let (mut agent, _) = register(addr, KEY, Value::Null).await;
    assert_eq!(
        connect(addr, &format!("/agent?th={}", "b".repeat(64)))
            .await
            .unwrap_err(),
        503
    );
    let (mut client, id, _) = open(addr, &mut agent).await;
    for i in 0..15 {
        let msg = data(&id, i * 65535, &[20; 65535]);
        agent.send(msg.clone()).await.unwrap();
        assert_eq!(read(&mut client).await, msg);
    }
    assert_eq!(connect(addr, &path()).await.unwrap_err(), 503);
    agent
        .send(data(&id, 15 * 65535, &[20; 65535]))
        .await
        .unwrap();
    closed(&mut client, 1012).await;
    assert_eq!(control(&mut agent).await["id"], id);
    let (_client, _, _) = open(addr, &mut agent).await;
}

#[tokio::test]
async fn concurrent_client_churn_keeps_the_agent_and_rejects_excess_upgrades() {
    const LIMIT: usize = 160;
    let mut config = shared();
    config.max_sockets = LIMIT;
    let addr = start(config).await;
    let (mut agent, _) = register(addr, KEY, Value::Null).await;
    let path = path();
    for _ in 0..2 {
        // Keep all upgrades concurrent without overflowing the OS listen backlog
        // before the single-threaded runtime can poll the server.
        let mut upgrades = Vec::new();
        for _ in 0..LIMIT + 8 {
            let socket = TcpStream::connect(addr).await.unwrap();
            upgrades.push(upgrade(socket, addr, &path));
        }
        let results = join_all(upgrades).await;
        let mut clients = Vec::new();
        for result in results {
            match result {
                Ok(client) => clients.push(client),
                Err(status) => assert_eq!(status, 503),
            }
        }
        assert_eq!(clients.len(), LIMIT);
        join_all(clients.iter_mut().map(|client| async {
            client.close(None).await.unwrap();
        }))
        .await;
        let mut live = HashSet::new();
        for _ in 0..2 * LIMIT {
            let event = control(&mut agent).await;
            let id = event["id"].as_str().unwrap();
            match event["type"].as_str() {
                Some("open") => assert!(live.insert(id.to_owned())),
                Some("close") => {
                    assert_eq!(event["code"], 1012);
                    assert!(live.remove(id));
                }
                _ => panic!("unexpected control: {event}"),
            }
        }
        assert!(live.is_empty());
    }
    let _client = open(addr, &mut agent).await;
}

#[tokio::test]
async fn excess_resume_entries_do_not_consume_the_ticket() {
    let mut config = shared();
    config.max_sockets = 1;
    let addr = start(config).await;
    let (mut agent, first) = register(addr, KEY, Value::Null).await;
    let (_client, id, _) = open(addr, &mut agent).await;
    disconnect(agent, addr).await;
    let state = json!({"id":id,"recv_through":"0","send_through":"0"});
    let resume =
        |count| json!({"ticket":first["resume_ticket"],"streams":vec![state.clone(); count]});
    let (mut excess, error) = register(addr, KEY, resume(2)).await;
    assert_eq!(error["code"], 4002);
    closed(&mut excess, 4002).await;
    let (_agent, second) = register(addr, KEY, resume(1)).await;
    assert_eq!(second["resumed"], true);
}

#[tokio::test]
async fn resume_closes_a_gone_client_once() {
    let mut config = shared();
    config.max_sockets = 2;
    let addr = start(config).await;
    let (mut agent, first) = register(addr, KEY, Value::Null).await;
    let (_live, _, _) = open(addr, &mut agent).await;
    let (mut gone, id, _) = open(addr, &mut agent).await;
    disconnect(agent, addr).await;
    gone.close(None).await.unwrap();
    timeout(Duration::from_secs(3), async {
        while gone.next().await.is_some() {}
    })
    .await
    .unwrap();
    let state = json!({"id":id,"recv_through":"0","send_through":"0"});
    let resume = json!({"ticket":first["resume_ticket"],"streams":[state,state]});
    let (mut agent, second) = register(addr, KEY, resume).await;
    assert_eq!(second["resumed"], true);
    send(&mut agent, json!({"type":"ping"})).await;
    assert_eq!(
        control(&mut agent).await,
        json!({"type":"close","id":id,"code":1012,"reason":"stream closed"})
    );
    assert_eq!(control(&mut agent).await["type"], "pong");
}

#[tokio::test]
async fn resume_intersection_validates_boundaries_and_returns_grace_period_ack() {
    let addr = start(shared()).await;
    let (mut agent, first) = register(addr, KEY, Value::Null).await;
    let (mut a, id_a, epoch) = open(addr, &mut agent).await;
    let (mut b, id_b, _) = open(addr, &mut agent).await;
    let (mut c, _, _) = open(addr, &mut agent).await;
    let down = data(&id_a, 0, b"download");
    agent.send(down.clone()).await.unwrap();
    assert_eq!(read(&mut a).await, down);
    let bad = data(&id_b, 0, b"upload");
    b.send(bad.clone()).await.unwrap();
    assert_eq!(read(&mut agent).await, bad);
    disconnect(agent, addr).await;
    send(&mut a, ack(&id_a, &epoch, 8)).await;
    let pending = data(&id_a, 0, b"pending");
    a.send(pending.clone()).await.unwrap();
    send(&mut a, json!({"type":"ping"})).await;
    assert_eq!(control(&mut a).await["type"], "pong");
    let (mut agent, second) = register(
        addr,
        KEY,
        json!({"ticket":first["resume_ticket"],"streams":[
            {"id":id_a,"recv_through":"0","send_through":"8"},
            {"id":id_b,"recv_through":"3","send_through":"0"}
        ]}),
    )
    .await;
    assert_eq!(second["resumed"], true);
    assert_eq!(
        control(&mut agent).await,
        json!({"type":"close","id":id_b,"code":1012,"reason":"stream closed"})
    );
    assert_eq!(control(&mut agent).await, ack(&id_a, &second["epoch"], 8));
    assert_eq!(read(&mut agent).await, pending);
    closed(&mut b, 1012).await;
    closed(&mut c, 1012).await;
    send(&mut agent, ack(&id_a, &second["epoch"], 7)).await;
    assert_eq!(control(&mut a).await, ack(&id_a, &epoch, 7));
}

#[tokio::test]
async fn resume_requires_the_original_signed_subject() {
    let config = Config::new(Auth::new(Some(SECRET.into()), None).unwrap());
    let addr = start(config).await;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let credential = |sub| issue_token(SECRET, sub, &token_hash(TOKEN), now, now + 120).unwrap();
    let (mut agent, first) = register(addr, &credential("one"), Value::Null).await;
    let (_client, id, _) = open(addr, &mut agent).await;
    disconnect(agent, addr).await;
    let resume = json!({"ticket":first["resume_ticket"],"streams":[{"id":id,"recv_through":"0","send_through":"0"}]});
    let (mut bad, _) = register(addr, &credential("two"), resume.clone()).await;
    closed(&mut bad, 4401).await;
    let (_agent, ok) = register(addr, &credential("one"), resume).await;
    assert_eq!(ok["resumed"], true);
}
