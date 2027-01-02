use super::scheduler::Command;
use super::*;

struct Root(Weak<GatewayState>, ThreadId);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Spawn {
    task_id: Option<String>,
    prompt: String,
    #[serde(default)]
    deps: Vec<String>,
    #[serde(alias = "target_node_id")]
    node_id: Option<NodeId>,
    target_mount_id: Option<MountId>,
    workspace_strategy: Option<WorkspaceStrategyKind>,
    delivery_mode: Option<WorkerDeliveryMode>,
    profile_id: Option<ProfileId>,
    adapter: Option<AdapterKind>,
    model: Option<String>,
    effort: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    run_id: WorkerRunId,
    question_id: String,
    content_id: Option<String>,
    reply: Option<String>,
    #[serde(default)]
    escalate: bool,
}

fn parse<T: serde::de::DeserializeOwned>(value: Value) -> RpcResult<T> {
    serde_json::from_value(value).map_err(|_| invalid())
}

impl GatewayState {
    pub(in crate::gateway) async fn direct_broker(
        self: &Arc<Self>,
        thread: &ThreadSummary,
    ) -> RpcResult<BotToolBroker> {
        if thread.thread_kind != ThreadKind::Direct
            || thread.bot_id.is_some()
            || self.remote(&thread.origin_node_id)
        {
            return Err(error(403, "Direct parent required"));
        }
        BotToolBroker::start(
            0,
            Arc::new(Root(Arc::downgrade(self), thread.thread_id.clone())),
        )
        .await
        .map_err(internal)
    }

    fn spawn_task(&self, t: ThreadSummary, p: Spawn) -> RpcResult<OrchestrationTask> {
        let profile = if let Some(id) = &p.profile_id {
            Some(
                self.hub
                    .storage
                    .get_worker_profile(id)
                    .map_err(internal)?
                    .ok_or_else(invalid)?,
            )
        } else {
            None
        };
        let adapter = match (&profile, p.adapter) {
            (Some(pr), None) => pr.primary_adapter.clone(),
            (None, Some(a)) => a,
            _ => return Err(invalid()),
        };
        let task_id = p.task_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        if p.prompt.trim().is_empty()
            || p.prompt.len() > 32768
            || p.deps.len() > 128
            || !(1..=128).contains(&task_id.len())
            || task_id.chars().any(char::is_control)
            || p.deps
                .iter()
                .collect::<std::collections::HashSet<_>>()
                .len()
                != p.deps.len()
        {
            return Err(invalid());
        }
        let mount = if let Some(m) = &p.target_mount_id {
            Some(
                self.hub
                    .storage
                    .get_mount(m)
                    .map_err(internal)?
                    .ok_or_else(invalid)?,
            )
        } else {
            None
        };
        let node = p
            .node_id
            .or_else(|| mount.as_ref().map(|m| m.node_id.clone()))
            .or_else(|| profile.as_ref()?.default_node_id.clone())
            .unwrap_or_else(|| t.origin_node_id.clone());
        if self.remote(&node) {
            self.trusted(&node)?;
        } else {
            self.local(&node)?;
            self.registry.ensure_enabled(&adapter).map_err(disabled)?;
        }
        let prompt = match profile
            .as_ref()
            .and_then(|pr| pr.system_prompt_prefix.as_ref())
        {
            Some(prefix) => format!("{prefix}\n{}", p.prompt),
            None => p.prompt,
        };
        let spec = Spec {
            parent_host: t.origin_node_id,
            parent: t.thread_id,
            project: t.project_id,
            task_id,
            node,
            mount: p.target_mount_id,
            strategy: p
                .workspace_strategy
                .or_else(|| mount.map(|m| m.strategy_kind)),
            delivery_mode: p.delivery_mode,
            profile: p.profile_id,
            adapter,
            model: p.model.or_else(|| profile.as_ref()?.default_model.clone()),
            effort: p
                .effort
                .or_else(|| profile.as_ref()?.default_effort.clone()),
            budget: profile.and_then(|pr| pr.max_turn_budget_usd),
            prompt: self.redactor.redact_str(&prompt),
        };
        let value = encode(&spec)?;
        if value != self.redactor.redact_json(&value) {
            return Err(invalid());
        }
        self.submit(Order { spec, attempt: 1 }, p.deps)
    }

    async fn root_call(
        self: &Arc<Self>,
        parent: &ThreadId,
        name: &str,
        args: Value,
    ) -> RpcResult<Value> {
        let t = self.authorize_parent(parent)?;
        self.redactor
            .load_workspace_env_files(workspace::root(&t)?)
            .map_err(internal)?;
        if !name.starts_with("worker_") {
            return self.collaboration_call(&t, name, args).await;
        }
        let mut visible = vec![t.origin_node_id.clone()];
        if let Some(project) = &t.project_id {
            for m in self
                .hub
                .storage
                .list_mounts(Some(project))
                .map_err(internal)?
            {
                if !visible.contains(&m.node_id) && self.trusted(&m.node_id).is_ok() {
                    visible.push(m.node_id)
                }
            }
        }
        let scope = CallerScope {
            parent_thread_id: Some(parent.clone()),
            visible_nodes: Some(visible),
            ..Default::default()
        };
        let service = self.orchestrator();
        match name {
            "worker_list" if args == json!({}) => {
                encode(self.orchestration_snapshot(parent, None)?)
            }
            "worker_spawn" => encode(self.spawn_task(t, parse(args)?)?),
            "worker_catalog" | "worker_inspect" | "worker_wait" => {
                worker_mcp::call(&service, &scope, name, args)
                    .await
                    .map_err(orchestration_error)
            }
            "worker_cancel" | "worker_release" | "worker_reply" => {
                let reply = if name == "worker_reply" {
                    Some(parse::<Reply>(args.clone())?)
                } else {
                    None
                };
                let run = if let Some(r) = &reply {
                    if r.escalate == r.reply.is_some() {
                        return Err(invalid());
                    }
                    r.run_id.clone()
                } else {
                    if args.as_object().is_none_or(|a| a.len() != 1) {
                        return Err(invalid());
                    }
                    parse(args["run_id"].clone())?
                };
                let task = self
                    .orchestration_snapshot(parent, None)?
                    .tasks
                    .into_iter()
                    .find(|t| t.run_id == run)
                    .ok_or_else(invalid)?;
                if let Some(r) = reply {
                    let card = task
                        .pending_gate
                        .filter(|c| {
                            c.kind == WorkerGateKind::Question
                                && !c.requires_human
                                && c.request_id == r.question_id
                                && r.content_id.as_ref() == Some(&c.content_id)
                        })
                        .ok_or_else(|| error(409, "question_mismatch"))?;
                    return self
                        .resolve_worker_gate(
                            OrchestratorGateResolveParams {
                                parent_thread_id: parent.clone(),
                                target_node_id: None,
                                run_id: run,
                                dispatch_id: task.dispatch_id,
                                request_id: r.question_id,
                                content_id: card.content_id,
                                decision: WorkerGateDecision::Reply,
                                reply: r.reply,
                            },
                            false,
                        )
                        .await;
                }
                // Cancellation follows the persisted parent and dispatch, even after unmount.
                if self.cancel_unstarted(&task)? {
                    return Ok(json!({"released":true,"cancelled":true}));
                }
                self.worker_request(
                    &task.node_id,
                    Command::Cancel {
                        dispatch_id: task.dispatch_id,
                    },
                )
                .await
            }
            _ => Err(error(403, "forbidden")),
        }
    }
}

#[async_trait]
impl BotToolHandler for Root {
    fn tools(&self) -> Value {
        let mut list = worker_mcp::tools();
        let tools = list.as_array_mut().unwrap();
        let spawn = tools
            .iter_mut()
            .find(|v| v["name"] == "worker_spawn")
            .unwrap();
        let fields = spawn["inputSchema"]["properties"].as_object_mut().unwrap();
        fields.remove("workspace_path");
        for key in ["task_id", "target_mount_id"] {
            fields.insert(key.into(), json!({"type":"string"}));
        }
        fields.insert(
            "deps".into(),
            json!({"type":"array","items":{"type":"string"},"uniqueItems":true}),
        );
        fields.insert(
            "workspace_strategy".into(),
            json!({"enum":["read_only","in_place_exclusive","git_worktree"]}),
        );
        fields.insert(
            "delivery_mode".into(),
            json!({"enum":["keep_worktree","patch","commit"]}),
        );
        spawn["description"] = json!(
            "Submit a task. Returns task_id, dispatch_id and run_id immediately. Results arrive asynchronously. Remote nodes require a same-project mount."
        );
        let reply = tools
            .iter_mut()
            .find(|v| v["name"] == "worker_reply")
            .unwrap();
        reply["inputSchema"]["properties"]["content_id"] = json!({"type":"string"});
        reply["inputSchema"]["properties"]["escalate"] = json!({"type":"boolean"});
        reply["inputSchema"]["required"] = json!(["run_id", "question_id", "content_id"]);
        reply["description"] = json!(
            "Use the content_id from worker_list. Supply reply only for delegated business questions, or escalate=true to request a human decision. Never answer permissions."
        );
        let mut cancel = tools
            .iter()
            .find(|v| v["name"] == "worker_release")
            .unwrap()
            .clone();
        cancel["name"] = json!("worker_cancel");
        tools.push(cancel);
        tools.push(json!({"name":"worker_list","description":"List this parent's tasks and runs.","inputSchema":{"type":"object","properties":{},"additionalProperties":false}}));
        tools.extend(crate::gateway::collaboration::tools(
            self.0.upgrade().is_some_and(|s| s.bots_enabled),
        ));
        json!({"tools":list})
    }

    async fn call(&self, name: &str, args: Value) -> Value {
        let Some(state) = self.0.upgrade() else {
            return json!({"error":"session_closed"});
        };
        let result = match state.root_call(&self.1, name, args).await {
            Ok(v) => v,
            Err(e) => {
                json!({"error":if e.code == -32602 {"invalid_request"}else{&e.message},"code":e.code,"data":e.data})
            }
        };
        crate::gateway::collaboration::bounded(state.redactor.redact_json(&result))
    }
}
