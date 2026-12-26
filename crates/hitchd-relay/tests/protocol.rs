use hitchd_relay::protocol::*;

const ID: &str = "0123456789abcdef0123456789abcdef";

#[test]
fn addresses_and_decimal_offsets_are_strict() {
    assert!(valid_routing_token(&"A".repeat(43)));
    assert!(!valid_routing_token(&"A".repeat(42)));
    assert!(!valid_routing_token(&"+".repeat(43)));
    assert_eq!(
        token_hash("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert!(!valid_stream_id(&ID.to_uppercase()));
    let ack = Control::Ack {
        id: ID.into(),
        epoch: 1,
        through: u64::MAX,
    };
    let wire = encode_control(&ack).unwrap();
    assert!(wire.contains(r#""through":"18446744073709551615""#));
    assert!(decode_control(&wire).unwrap() == ack);
    assert!(decode_control(&wire.replace(r#""18446744073709551615""#, "1")).is_err());
    assert!(decode_control(&format!("{}{}", wire, " ".repeat(65536))).is_err());
    assert!(decode_control(&wire.replace(ID, "bad")).is_err());
}

#[test]
fn binary_layout_bounds_and_overflow() {
    let mut frame = vec![3, 32];
    frame.extend_from_slice(ID.as_bytes());
    frame.extend_from_slice(&[0, 0, 0, 0, 0, 0, 1, 0, 8, 9]);
    assert_eq!(encode_data(ID, 256, &[8, 9]).unwrap(), frame);
    let record = decode_data(&frame).unwrap();
    assert_eq!(
        (record.id, record.offset, record.record),
        (ID, 256, &[8, 9][..])
    );
    for len in 0..=42 {
        assert!(decode_data(&frame[..len]).is_err());
    }
    for (index, value) in [(0, 1), (1, 31), (2, b'F'), (2, 255)] {
        let mut bad = frame.clone();
        bad[index] = value;
        assert!(decode_data(&bad).is_err());
    }
    frame[34..42].fill(255);
    assert!(decode_data(&frame).is_err());
    assert!(encode_data(ID, u64::MAX, &[0]).is_err());
    let mut full = encode_data(ID, 0, &[0; 65535]).unwrap();
    assert!(decode_data(&full).is_ok());
    full.push(0);
    assert!(decode_data(&full).is_err());
}

#[test]
fn only_record_boundaries_release_credit() {
    let mut flow = FlowWindow::new(6);
    flow.push(0, 4).unwrap();
    assert!(flow.push(5, 1).is_err());
    assert!(flow.push(4, 3).is_err());
    flow.push(4, 2).unwrap();
    assert!(flow.ack(5).is_err());
    assert!(flow.ack(7).is_err());
    assert_eq!(flow.ack(4).unwrap(), 1);
    assert_eq!(flow.ack(4).unwrap(), 0);
    assert!(flow.ack(0).is_err());
    assert_eq!(flow.available(), 4);
    flow.push(6, 4).unwrap();
    assert_eq!(flow.ack(10).unwrap(), 2);
}
