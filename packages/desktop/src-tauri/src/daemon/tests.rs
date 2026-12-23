use super::*;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

#[test]
fn executable_order() -> Result<()> {
    let root = tempfile::tempdir()?;
    let host = root.path().join("Hitch");
    let debug = root.path().join("debug");
    let name = format!("hitchd{}", env::consts::EXE_SUFFIX);
    let resolve = |bin| executable(bin, &host, Some(&debug));
    assert_eq!(resolve(None), PathBuf::from(&name));
    std::fs::create_dir(&debug)?;
    std::fs::write(debug.join(&name), "")?;
    assert_eq!(resolve(None), debug.join(&name));
    assert_eq!(executable(None, &host, None), PathBuf::from(&name));
    std::fs::write(root.path().join(&name), "")?;
    assert_eq!(resolve(None), root.path().join(&name));
    assert_eq!(resolve(Some("custom".into())), Path::new("custom"));
    Ok(())
}

#[test]
fn only_loopback_with_a_fixed_port() {
    assert_eq!(listen_address(None).unwrap().to_string(), "127.0.0.1:9400");
    for addr in ["127.0.0.1:8081", "[::1]:9401"] {
        assert_eq!(listen_address(Some(addr.into())).unwrap().to_string(), addr);
    }
    for addr in [
        "",
        "127.0.0.1:0",
        "127.0.0.1:65536",
        "0.0.0.0:9400",
        "10.0.0.1:9400",
    ] {
        assert!(listen_address(Some(addr.into())).is_err(), "{addr}");
    }
}

#[tokio::test]
async fn reuse_only_healthy_http_200_without_redirects() -> Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let daemon = Daemon::new(listener.local_addr()?)?;
    let valid = r#"{"status":"ok","service":"hitchd","protocol":"hitch-rpc-v2","node_id":"local","daemon_version":"test-version"}"#;
    for (code, body, healthy) in [
        (200, valid, true),
        (200, r#"{"status":"ok"}"#, false),
        (200, &valid.replace("ok", "offline"), false),
        (200, &valid.replace("hitchd", "other"), false),
        (200, &valid.replace("hitch-rpc-v2", "hitch-rpc-v1"), false),
        (200, &valid.replace("local", " "), false),
        (200, &valid.replace("test-version", ""), false),
        (200, "not JSON", false),
        (302, valid, false),
        (503, valid, false),
    ] {
        let serve = async {
            let (stream, _) = listener.accept().await.unwrap();
            let mut stream = BufReader::new(stream);
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            assert_eq!(line, "GET /health HTTP/1.1\r\n");
            let response = format!(
                "HTTP/1.1 {code} Test\r\nConnection: close\r\nLocation: /other\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            stream
                .get_mut()
                .write_all(response.as_bytes())
                .await
                .unwrap();
        };
        let (result, ()) = tokio::join!(daemon.ensure(), serve);
        if healthy {
            assert!(result?.is_none());
        } else {
            assert!(result.is_err(), "unexpected reuse of {code} {body}");
        }
    }
    Ok(())
}

#[cfg(windows)]
#[tokio::test]
async fn hidden_daemon_starts_with_listen_args_and_job_reaps_both_processes() -> Result<()> {
    use crate::process_cage::effective_windows_creation_flags;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };

    let temp = tempfile::tempdir()?;
    let address = TcpListener::bind("127.0.0.1:0").await?.local_addr()?;
    let daemon = Daemon::new(address)?;
    assert!(!daemon.probe().await?);
    let script = r#"
        const [cmd, flag, addr] = process.argv.slice(1);
        if (cmd !== 'daemon' || flag !== '--listen') process.exit(2);
        const child = require('node:child_process').spawn(process.execPath,
          ['-e', 'setTimeout(() => {}, 60000)'], {stdio: 'ignore', windowsHide: true});
        require('node:fs').writeFileSync('child.pid', String(child.pid));
        require('node:http').createServer((req, res) => res.end(JSON.stringify({
          status: 'ok', service: 'hitchd', protocol: 'hitch-rpc-v2', node_id: 'local', daemon_version: '2'
        })))
          .listen(Number(addr.split(':')[1]), '127.0.0.1');
    "#;
    let spec = ManagedCommandSpec::new("node")
        .cwd(temp.path())
        .args(["-e", script]);
    assert_eq!(
        effective_windows_creation_flags(spec.allow_gui_window),
        0x0800_0000
    );
    let mut child = daemon.start(spec).await?;
    let pid = std::fs::read_to_string(temp.path().join("child.pid"))?.parse::<u32>()?;
    assert_ne!(child.pid(), Some(pid));
    let handles = [child.pid().unwrap(), pid].map(|id| unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, id);
        assert!(!handle.is_null());
        assert_eq!(WaitForSingleObject(handle, 0), WAIT_TIMEOUT);
        OwnedHandle::from_raw_handle(handle)
    });
    assert!(daemon.ensure().await?.is_none());
    assert_eq!(
        serde_json::to_value(daemon.status().await)?,
        serde_json::json!({"address": address.to_string(), "healthy": true})
    );
    child.terminate().await?;
    for handle in handles {
        assert_eq!(
            unsafe { WaitForSingleObject(handle.as_raw_handle(), 5000) },
            WAIT_OBJECT_0
        );
    }
    assert!(!daemon.status().await.healthy);
    Ok(())
}
