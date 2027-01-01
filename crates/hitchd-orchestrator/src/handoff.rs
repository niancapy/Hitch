use crate::{context_firewall::bounded, *};
use hitchd_protocol::*;
use hitchd_storage::{SecretRedactor, Storage};
use serde_json::json;
use std::{collections::HashMap, path::Path};

pub struct HandoffEngine(std::sync::Arc<WorkerOrchestrator>);

fn env_file(path: &str) -> bool {
    path.split(['/', '\\']).any(|part| {
        part.trim_start_matches('"')
            .to_ascii_lowercase()
            .starts_with(".env")
    })
}

pub fn build_handoff_context(
    source_thread_id: &ThreadId,
    extra_instruction: Option<&str>,
    workspace_diff_opt: Option<&str>,
    storage: &Storage,
    redactor: &SecretRedactor,
) -> Result<HandoffContext> {
    let source = storage
        .get_thread(source_thread_id)?
        .ok_or(OrchestratorError::Invalid("unknown source thread"))?;
    if let Some(path) = &source.workspace_path {
        if Path::new(path).try_exists()? {
            redactor.load_workspace_env_files(Path::new(path))?;
        }
    }
    let clean = |text: &str, limit| bounded(text, limit, redactor, &mut false);
    let mut events = storage.query_events_after(
        source_thread_id,
        source.last_seq.saturating_sub(128),
        Some(128),
    )?;
    if source.last_seq > 128 {
        let mut first = storage.query_events_after(source_thread_id, 0, Some(2))?;
        first.retain(|e| e.seq <= source.last_seq - 128);
        first.append(&mut events);
        events = first;
    }
    let mut goals = Vec::new();
    let mut completed_steps = Vec::new();
    let mut touched_files = Vec::new();
    let mut tools = HashMap::new();
    for event in events {
        let p = event.payload;
        match event.event_kind {
            ThreadEventKind::UserMessage => {
                if let Some(text) = p["text"].as_str() {
                    goals.push(clean(text, 2048));
                }
            }
            ThreadEventKind::ToolCall => {
                if let (Some(call), Some(name)) = (p["call_id"].as_str(), p["tool_name"].as_str()) {
                    tools.insert(call.to_owned(), clean(name, 256));
                }
                for path in [&p["input"]["path"], &p["input"]["file_path"], &p["path"]]
                    .into_iter()
                    .filter_map(|s| s.as_str())
                {
                    if !env_file(path) {
                        let path = clean(path, 1024);
                        if !touched_files.contains(&path) {
                            touched_files.push(path);
                        }
                    }
                }
            }
            ThreadEventKind::ToolResult if p["is_error"] != true => {
                if let Some(tool) = p["call_id"].as_str().and_then(|id| tools.remove(id)) {
                    completed_steps.push(tool);
                }
            }
            ThreadEventKind::TurnCompleted => {
                completed_steps.push(clean(
                    p["summary"].as_str().unwrap_or("Turn completed"),
                    512,
                ));
            }
            _ => {}
        }
    }
    let goal_summary = match (goals.first(), goals.last()) {
        (Some(first), Some(last)) if first != last => clean(&format!("{first}\n{last}"), 4096),
        (Some(first), _) => first.clone(),
        _ => String::new(),
    };
    let step_start = completed_steps.len().saturating_sub(32);
    completed_steps.drain(..step_start);
    touched_files.truncate(128);
    // Omit the entire excerpt if an environment file might be part of the patch.
    let diff_excerpt = workspace_diff_opt
        .filter(|diff| !diff.to_ascii_lowercase().contains(".env"))
        .map(|text| clean(text, 4096));
    let context = HandoffContext {
        from_thread_id: source.thread_id,
        from_node_id: source.origin_node_id,
        from_adapter: source.adapter,
        goal_summary,
        completed_steps,
        touched_files,
        diff_excerpt,
        next_instruction: clean(
            extra_instruction.unwrap_or("Continue the current task."),
            4096,
        ),
    };
    Ok(serde_json::from_value(
        redactor.redact_json(&serde_json::to_value(context)?),
    )?)
}

pub fn format_handoff_prompt(context: &HandoffContext) -> String {
    let data = serde_json::to_string_pretty(context)
        .unwrap()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!("<handoff_context>\n{data}\n</handoff_context>")
}

impl HandoffEngine {
    pub fn new(service: impl Into<std::sync::Arc<WorkerOrchestrator>>) -> Self {
        Self(service.into())
    }
    pub async fn execute_handoff(
        &self,
        params: ThreadHandoffParams,
        workspace_diff: Option<&str>,
    ) -> Result<ThreadHandoffResult> {
        self.execute_handoff_with_fallbacks(params, workspace_diff)
            .await
            .map(|(result, _)| result)
    }

    pub async fn execute_handoff_with_fallbacks(
        &self,
        params: ThreadHandoffParams,
        workspace_diff: Option<&str>,
    ) -> Result<(ThreadHandoffResult, Vec<ResolvedCandidate>)> {
        let storage = &self.0.storage;
        let handoff_context = build_handoff_context(
            &params.thread_id,
            params.extra_instruction.as_deref(),
            workspace_diff,
            storage,
            &self.0.redactor,
        )?;
        let source = storage
            .get_thread(&params.thread_id)?
            .ok_or(OrchestratorError::Invalid("unknown source thread"))?;
        let plan = self
            .0
            .plan(
                &CallerScope::default(),
                WorkerSpawnRequest {
                    profile_id: params.target_profile_id,
                    node_id: params.target_node_id,
                    adapter: params.target_adapter,
                    model: params.model,
                    effort: params.effort,
                    ..Default::default()
                },
            )
            .await?;
        let target = plan.target;
        let now = now_ms();
        let thread = ThreadSummary {
            thread_id: ThreadId(id()),
            origin_node_id: target.node_id,
            adapter: target.adapter,
            last_seq: 0,
            status: ThreadStatus::Idle,
            created_at_ms: now,
            updated_at_ms: now,
            ..source
        };
        storage.create_thread(&thread)?;
        let turn = TurnId(id());
        storage.append_thread_event(&thread.thread_id,&turn,None,ThreadEventKind::UserMessage,
            &json!({"text":format_handoff_prompt(&handoff_context),"from_thread_id":params.thread_id,
                "model":target.model,"effort":target.effort,"profile_id":plan.request.profile_id,
                "max_turn_budget_usd":plan.profile.and_then(|profile| profile.max_turn_budget_usd)}),now)?;
        Ok((
            ThreadHandoffResult {
                from_thread_id: params.thread_id,
                to_thread_id: thread.thread_id,
                to_node_id: thread.origin_node_id,
                to_adapter: thread.adapter,
                handoff_context,
            },
            plan.fallbacks,
        ))
    }
}
