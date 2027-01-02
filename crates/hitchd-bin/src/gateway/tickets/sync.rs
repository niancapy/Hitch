use super::*;
use hitchd_mesh::transport::MeshFrame;

pub(super) fn public_event(change: &mut TicketChangedNotification) {
    if let Some(fields) = change.event.payload.as_object_mut() {
        for key in ["_receipt", "_budget", "_review", "_mirror"] {
            fields.remove(key);
        }
    }
}

impl GatewayState {
    fn ticket_updated(&self, mut change: TicketChangedNotification) {
        public_event(&mut change);
        let _ = self
            .tickets
            .updates
            .send(RpcEvent::TicketUpdated(Box::new(change)));
    }

    pub(in crate::gateway) fn publish_tickets(&self) {
        let mut head = self.tickets.published.lock().unwrap();
        let host = self.mesh.identity.node_id();
        let store = &self.hub.storage;
        loop {
            let Ok(rows) = store.ticket_changes(&TicketSyncSinceParams {
                host_node_id: host.clone(),
                after_host_seq: *head,
                limit: 32,
            }) else {
                eprintln!("Ticket broadcast deferred after host sequence {}", *head);
                break;
            };
            if rows.is_empty() {
                break;
            }
            for change in rows {
                let t = &change.snapshot;
                self.reset_wakeups(|key, retry| {
                    key.0 == t.ticket_id
                        || (change.event.event_kind == "hold_set" && retry.root == t.root_ticket_id)
                });
                let proposal = t
                    .active_proposal_id
                    .as_ref()
                    .filter(|id| id.0.ends_with(&format!(":{}", t.revision)))
                    .cloned()
                    .or_else(|| {
                        change.event.payload["expired_proposal_id"]
                            .as_str()
                            .map(|id| ProposalId(id.into()))
                    });
                if let Some(id) = proposal
                    && let Ok(Some(proposal)) = store.proposal(&id)
                {
                    let _ = self.inbox.proposals.send(proposal);
                }
                if self.bots_enabled
                    && let Some(group) = &t.group_id
                {
                    let label = if change.event.event_kind == "created" {
                        Some("created")
                    } else if change.event.from_status == Some(t.status)
                        && change.event.event_kind != "block"
                    {
                        None
                    } else {
                        match t.status {
                            TicketStatus::Blocked => match t.block_kind {
                                Some(TicketBlockKind::DecisionGate) => Some("decision_gate"),
                                Some(TicketBlockKind::ReworkExhausted) => Some("rework_exhausted"),
                                _ => None,
                            },
                            TicketStatus::InReview => Some("in_review"),
                            TicketStatus::Rework => Some("rework"),
                            TicketStatus::Done => Some("done"),
                            TicketStatus::Cancelled => Some("cancelled"),
                            _ => None,
                        }
                    };
                    if let Some(label) = label
                        && self
                            .ticket_status(
                                group,
                                format!("#{} · {label} · {}", t.display_seq, t.title),
                            )
                            .is_err()
                    {
                        eprintln!("Ticket status delivery failed");
                    }
                }
                if let Ok(peers) = self.mesh.peers.list_peers() {
                    let frame = MeshFrame::Event(json!({"ticket_changed":change}));
                    for peer in peers {
                        let _ = self
                            .mesh
                            .router
                            .route_binary_stream(&peer.peer_node_id, frame.clone());
                    }
                }
                *head = t.host_seq;
                self.ticket_updated(change);
            }
        }
        self.tickets.wake.notify_one();
    }

    fn accept_ticket(&self, peer: &NodeId, change: &TicketChangedNotification) -> RpcResult<()> {
        if !self.remote(peer) {
            return Err(invalid());
        }
        self.require_bot_peer(peer)?;
        if let Some(clean) = self
            .hub
            .storage
            .mirror_ticket(peer, change)
            .map_err(failure)?
        {
            self.ticket_updated(clean);
        }
        Ok(())
    }

    pub(in crate::gateway) fn receive_ticket(self: &Arc<Self>, peer: &NodeId, value: &Value) {
        let Ok(change) = serde_json::from_value::<TicketChangedNotification>(value.clone()) else {
            return;
        };
        if change.host_node_id != *peer {
            return;
        }
        if self
            .accept_ticket(peer, &change)
            .is_err_and(|e| e.code == 409)
        {
            self.schedule_pull(peer.clone());
        }
    }

    // Unsolicited RPCs break older peers. Advertise the durable head before pulling.
    pub(in crate::gateway) fn sync_tickets(&self, request_reply: bool) {
        if request_reply {
            self.reset_wakeups(|_, retry| {
                self.remote(&retry.node)
                    && self
                        .mesh
                        .router
                        .link_epoch(&retry.node)
                        .is_ok_and(|epoch| retry.epoch.as_ref() != Some(&epoch))
            });
            self.tickets.wake.notify_one();
        }
        if let Ok(peers) = self.mesh.peers.list_peers() {
            for peer in peers {
                if self.mesh.router.link_epoch(&peer.peer_node_id).is_ok() {
                    self.send_ticket_head(&peer.peer_node_id, request_reply);
                }
            }
        }
    }

    fn send_ticket_head(&self, peer: &NodeId, reply: bool) {
        if let Ok(head) = self.hub.storage.ticket_head(self.mesh.identity.node_id()) {
            let frame = MeshFrame::Event(json!({"ticket_head":head,"request_reply":reply}));
            let _ = self.mesh.router.route_binary_stream(peer, frame);
        }
    }

    pub(in crate::gateway) fn receive_ticket_head(
        self: &Arc<Self>,
        peer: &NodeId,
        head: u64,
        reply: bool,
    ) {
        if self.require_bot_peer(peer).is_err() || head > MAX_SAFE_INTEGER {
            return;
        }
        if reply {
            self.send_ticket_head(peer, false);
        }
        if self
            .hub
            .storage
            .ticket_cursor(peer)
            .is_ok_and(|seq| seq < head)
        {
            self.schedule_pull(peer.clone());
        }
    }

    fn pull_lock(&self, peer: &NodeId) -> Arc<AsyncMutex<()>> {
        self.tickets
            .pulls
            .lock()
            .unwrap()
            .entry(peer.clone())
            .or_default()
            .clone()
    }

    pub(super) fn schedule_pull(self: &Arc<Self>, peer: NodeId) {
        // Queue at most one follow-up if a gap arrives while the last page is in flight.
        if !self.tickets.scheduled.lock().unwrap().insert(peer.clone()) {
            return;
        }
        let state = self.clone();
        tokio::spawn(async move {
            let _guard = state.pull_lock(&peer).lock_owned().await;
            state.tickets.scheduled.lock().unwrap().remove(&peer);
            if let Err(e) = state.pull_pages(&peer).await
                && !matches!(e.code, 404 | 408)
            {
                eprintln!("Ticket sync deferred ({})", e.code);
            }
        });
    }

    pub(super) async fn pull_tickets(&self, peer: &NodeId) -> RpcResult<()> {
        let _guard = self.pull_lock(peer).lock_owned().await;
        self.pull_pages(peer).await
    }

    async fn pull_pages(&self, peer: &NodeId) -> RpcResult<()> {
        loop {
            self.require_bot_peer(peer)?;
            let after = self.hub.storage.ticket_cursor(peer).map_err(failure)?;
            let call = RpcCall::TicketSyncSince(TicketSyncSinceParams {
                host_node_id: peer.clone(),
                after_host_seq: after,
                limit: 32,
            });
            let reply = self.mesh.request(peer, JsonRpcId::Null, call).await?;
            let page: Vec<TicketChangedNotification> =
                serde_json::from_value(reply).map_err(|_| invalid())?;
            if page.is_empty() {
                return Ok(());
            }
            if page.len() > 32 {
                return Err(invalid());
            }
            for (offset, change) in page.iter().enumerate() {
                if change.host_seq != after + 1 + offset as u64 || change.host_node_id != *peer {
                    return Err(invalid());
                }
                self.accept_ticket(peer, change)?;
            }
        }
    }
}
