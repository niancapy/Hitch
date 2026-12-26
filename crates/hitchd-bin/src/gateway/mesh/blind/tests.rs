use super::*;
use tokio_tungstenite::tungstenite::protocol::Role;

const ID: &str = "0123456789abcdef0123456789abcdef";

async fn connection(epoch: u64) -> (Connection, Socket) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = TcpStream::connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    let server = listener.accept().await.unwrap().0;
    let socket = Socket::from_raw_socket(MaybeTlsStream::Plain(client), Role::Client, None).await;
    let relay = Socket::from_raw_socket(MaybeTlsStream::Plain(server), Role::Server, None).await;
    (
        Connection {
            socket,
            epoch,
            window: MIN_WINDOW,
            ticket: String::new(),
        },
        relay,
    )
}

async fn burst(relay: &mut Socket, end: u64) {
    for n in 0..end {
        let frame = encode_data(ID, n * 64, &[n as u8; 64]).unwrap();
        relay.feed(Message::binary(frame)).await.unwrap();
    }
    control(relay, Control::Ping).await.unwrap();
    let mut premature = 0;
    loop {
        match read_control(relay).await.unwrap() {
            Control::Ack { through, .. } => premature = through,
            Control::Pong => break,
            Control::Close { code, .. } => panic!("closed {code}, premature ACK {premature}"),
            _ => panic!("unexpected relay control"),
        }
    }
    assert_eq!(premature, 0);
}

async fn delayed_reader(resume: bool) {
    let (stream, mut records) = Stream::new(ID.into(), MIN_WINDOW);
    let mut streams = VecDeque::from([stream]);
    if resume {
        let (mut link, mut relay) = connection(1).await;
        let (result, ()) = tokio::join!(link.pump(&mut streams, None), async {
            burst(&mut relay, 96).await;
            relay.close(None).await.unwrap();
        });
        assert!(matches!(result, Err(MeshError::Offline)));
        assert_eq!(streams[0].resume().recv_through, 0);
    }
    let (mut link, mut relay) = connection(2).await;
    let (result, ()) = tokio::join!(link.pump(&mut streams, None), async {
        burst(&mut relay, 128).await;
        assert_eq!(records.rx.next().await.unwrap().as_ref(), &[0; 64]);
        assert!(matches!(
            read_control(&mut relay).await.unwrap(),
            Control::Ack {
                epoch: 2,
                through: 64,
                ..
            }
        ));
        for n in 1..128 {
            assert_eq!(records.rx.next().await.unwrap().as_ref(), &[n; 64]);
        }
        let mut last = 64;
        while last < 8192 {
            let Control::Ack {
                id,
                epoch: 2,
                through,
            } = read_control(&mut relay).await.unwrap()
            else {
                panic!("expected cumulative ACK")
            };
            assert_eq!(id, ID);
            assert!(through > last && through <= 8192 && through % 64 == 0);
            last = through;
        }
        drop(records);
        assert!(matches!(
            read_control(&mut relay).await.unwrap(),
            Control::Close { .. }
        ));
    });
    result.unwrap();
    assert!(streams.is_empty());
}

#[tokio::test]
async fn blind_burst_waits_for_reader() {
    timeout(IO_TIMEOUT, delayed_reader(false)).await.unwrap();
}

#[tokio::test]
async fn blind_resume_replays_unconsumed_burst_once() {
    timeout(IO_TIMEOUT, delayed_reader(true)).await.unwrap();
}

#[tokio::test]
async fn blind_full_inbox_is_bounded_and_does_not_block_other_streams() {
    let (mut slow, _reader) = Stream::new(ID.into(), MIN_WINDOW);
    let (fast, mut peer) = Stream::new("a".repeat(32), MIN_WINDOW);
    for offset in [0, 32768] {
        slow.receive(
            DataFrame {
                id: ID,
                offset,
                record: &[1; 32768],
            },
            MIN_WINDOW,
        )
        .unwrap();
    }
    assert!(matches!(
        slow.receive(
            DataFrame {
                id: ID,
                offset: 65536,
                record: &[1]
            },
            MIN_WINDOW
        ),
        Err(MeshError::Frame)
    ));
    peer.tx.try_send(Bytes::from_static(b"other")).unwrap();
    let mut streams = VecDeque::from([slow, fast]);
    let Message::Binary(bytes) = timeout(IO_TIMEOUT, outbound(&mut streams))
        .await
        .unwrap()
        .unwrap()
    else {
        panic!("expected other stream data")
    };
    assert_eq!(decode_data(&bytes).unwrap().record, b"other");
}

#[tokio::test]
async fn blind_disconnect_wakes_credit_blocked_stream() {
    let (mut link, mut relay) = connection(1).await;
    let (stream, mut records) = Stream::new(ID.into(), MIN_WINDOW);
    records
        .tx
        .try_send(Bytes::from_static(&[1; 32768]))
        .unwrap();
    records
        .tx
        .try_send(Bytes::from_static(&[2; 32768]))
        .unwrap();
    records.tx.try_send(Bytes::from_static(b"blocked")).unwrap();
    let mut streams = VecDeque::from([stream]);
    timeout(Duration::from_secs(2), async {
        let (result, ()) = tokio::join!(link.pump(&mut streams, None), async {
            for offset in [0, 32768] {
                let Message::Binary(bytes) = relay.next().await.unwrap().unwrap() else {
                    panic!("expected data")
                };
                let frame = decode_data(&bytes).unwrap();
                assert_eq!(frame.offset, offset);
                assert_eq!(frame.record.len(), 32768);
            }
            drop(records);
            assert!(matches!(read_control(&mut relay).await.unwrap(),
                Control::Close { id, code: 1012, .. } if id == ID));
        });
        result.unwrap();
        assert!(streams.is_empty());
    })
    .await
    .unwrap();
}
