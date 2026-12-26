use futures::{SinkExt, StreamExt};
use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec, spawn_and_capture};
use hitchd_relay::protocol::token_hash;
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

fn relay() -> ManagedCommandSpec {
    ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
        .args(["relay"])
        .env_remove("HITCH_HOME")
        .env_remove("RELAY_TOKEN_SECRET")
        .env_remove("RELAY_TOKEN_SECRET_FILE")
        .env_remove("RELAY_REGISTRATION_KEY")
        .env_remove("RELAY_REGISTRATION_KEY_FILE")
}

#[tokio::test]
async fn missing_secret_fails_closed() {
    let out = spawn_and_capture(relay(), Duration::from_secs(5))
        .await
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("RELAY_REGISTRATION_KEY"));
}

#[tokio::test]
async fn standalone_health_and_no_sensitive_logs() {
    let root = tempfile::tempdir().unwrap();
    let key = "private-test-registration-key";
    let secret = root.path().join("key");
    std::fs::write(&secret, format!("{key}\n")).unwrap();
    let addr = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    let mut child = ManagedChild::spawn(
        relay()
            .cwd(root.path())
            .env("HOME", root.path())
            .env("USERPROFILE", root.path())
            .env("RELAY_LISTEN", "invalid")
            .env("RELAY_REGISTRATION_KEY_FILE", &secret)
            .args([
                "--listen",
                &addr.to_string(),
                "--flow-stream-window-kb",
                "64",
                "--resume-grace-s",
                "1",
            ]),
    )
    .unwrap();
    let token = "A".repeat(43);
    for (path, status) in [
        ("/healthz".to_owned(), "200"),
        (format!("/c/{token}/session"), "403"),
    ] {
        let mut socket = timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(socket) = TcpStream::connect(addr).await {
                    break socket;
                }
                assert!(child.try_wait().unwrap().is_none());
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        socket
            .write_all(
                format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
        let mut response = String::new();
        timeout(Duration::from_secs(3), socket.read_to_string(&mut response))
            .await
            .unwrap()
            .unwrap();
        assert!(response.starts_with(&format!("HTTP/1.1 {status}")));
        if status == "200" {
            let body: serde_json::Value =
                serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(body["ok"], true);
            assert_eq!(body["protocol"], "hitch-relay.v1");
            assert!(body["version"].is_string());
            assert_eq!(body.as_object().unwrap().len(), 3);
        }
    }
    let th = token_hash(&token);
    let mut request = format!("ws://{addr}/agent?th={th}")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("Sec-WebSocket-Protocol", "hitch-relay.v1".parse().unwrap());
    let (mut agent, _) = connect_async(request).await.unwrap();
    let body = serde_json::json!({"type":"register","v":1,"credential":key,"th":th});
    agent
        .send(Message::Text(body.to_string().into()))
        .await
        .unwrap();
    let msg = timeout(Duration::from_secs(3), agent.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let registration: serde_json::Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
    assert_eq!(registration["window"], 65536);
    child.terminate().await.unwrap();
    let out = child
        .wait_with_output_timeout(Duration::from_secs(3))
        .await
        .unwrap();
    for bytes in [out.stdout, out.stderr] {
        let log = String::from_utf8_lossy(&bytes);
        assert!(!log.contains(&token) && !log.contains("/c/") && !log.contains(key));
        assert!(!log.contains(registration["resume_ticket"].as_str().unwrap()));
    }
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
}
