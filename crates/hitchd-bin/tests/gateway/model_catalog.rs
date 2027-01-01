use super::*;
use hitchd_acp::config::{HitchHomePaths, NodeLocalConfig};
use std::fs;

fn fixture(adapter: AdapterKind) -> (TempDir, HitchHomePaths) {
    let dir = tempfile::tempdir().unwrap();
    let home = HitchHomePaths::new(dir.path());
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    let script = dir.path().join("models.cjs");
    fs::write(&script, r#"
const fs = require("node:fs");
const send = v => console.log(JSON.stringify(v));
if (process.argv.includes("--version")) {
    console.log(fs.existsSync(__dirname + "/upgrade") ? "logged in 2.0.0" : "logged in 1.2.3");
    process.exit(0);
}
if (process.argv.includes("login")) process.exit(0);
if (process.argv.includes("models")) {
    console.log("fallback\tFallback");
    console.log("unlabelled\t   ");
    process.exit(0);
}
if (fs.existsSync(__dirname + "/offline") && !process.argv.includes("app-server")) process.exit(1);
require("node:readline").createInterface({input:process.stdin}).on("line", async line => {
    const {id,method,type} = JSON.parse(line);
    if (process.argv.includes("app-server")) {
        if (method === "initialize") send({id,result:{}});
        if (method === "model/list") send({id,result:{data:[
            {id:"bundled",displayName:"Bundled",supportedReasoningEfforts:[{reasoningEffort:"high"}]},
            {id:"private",hidden:true}
        ]}});
        return;
    }
    if (type === "get_available_models") {
        if (fs.existsSync(__dirname + "/probe-port")) {
            const port = Number(fs.readFileSync(__dirname + "/probe-port", "utf8"));
            require("node:net").connect(port, "127.0.0.1");
            return;
        }
        while (fs.existsSync(__dirname + "/hold")) await new Promise(resolve => setTimeout(resolve,10));
        const agent = process.env.PI_CODING_AGENT_DIR;
        fs.writeFileSync(agent + "/probe-marker", "ok");
        if (fs.existsSync(__dirname + "/require-auth")) {
            if (process.platform !== "win32" && (fs.statSync(agent).mode & 0o777) !== 0o700) process.exit(1);
            const auth = agent + "/auth.json";
            const key = fs.existsSync(auth) && JSON.parse(fs.readFileSync(auth, "utf8")).lab.key;
            const models = key === "sk-fixtureAuth12345" ? [{provider:"lab",id:"private",name:key}] : [];
            fs.writeFileSync(auth, "{}");
            send({id,command:type,type:"response",success:true,data:{models}});
            return;
        }
        send({id,command:type,type:"response",success:true,data:{models:[
            {provider:"lab",id:"live",reasoning:true,thinkingLevelMap:{minimal:null,xhigh:"high"}},
            {provider:"lab",id:"quick",reasoning:false}
        ]}});
        return;
    }
    if (type) {
        const data = type === "get_state" ? {sessionId:"pi", model:{provider:"current"}} : {};
        if (type === "set_model") {
            const {provider,modelId} = JSON.parse(line);
            fs.appendFileSync(__dirname + "/pi-models", provider + "/" + modelId + "\n");
        }
        send({type:"response",id,command:type,success:true,data});
        if (type === "prompt") send({type:"agent_end",messages:[{role:"assistant",stopReason:"stop",content:[]}]});
        return;
    }
    if (process.argv.includes("--approval-mode")) {
        const model = fs.existsSync(__dirname + "/.omp/agent/models.yml") ? "lab/new" : "lab/old";
        const result = method === "initialize" ? {protocolVersion:1} :
            {sessionId:"omp",configOptions:[
                {id:"mode",category:"mode",options:[{value:"default"},{value:"plan"}]},
                {id:"model",category:"model",currentValue:model,options:[{value:model,name:"Demo"}]},
                {id:"thinking",category:"thought_level",currentValue:"high",options:[{value:"low"},{value:"high"}]}
            ]};
        return send({jsonrpc:"2.0",id,result});
    }
    if (fs.existsSync(__dirname + "/dynamic") && method !== "initialize") {
        const mode = fs.readFileSync(__dirname + "/dynamic", "utf8");
        const {params} = JSON.parse(line);
        const value = params.value || "neon";
        if (method === "session/set_config_option") {
            fs.appendFileSync(__dirname + "/calls", params.configId + ":" + value + "\n");
            if (params.configId === "depth") return send({jsonrpc:"2.0",id,result:{}});
            if (value === "stop" && mode === "timeout") return;
            if (value === "stop" || mode === "unsupported")
                return send({jsonrpc:"2.0",id,error:{code:-32601,message:"unsupported"}});
        }
        const options = mode === "many" ? Array.from({length:40}, (_,i)=>"m"+i)
            : ["neon",{value:"known",reasoningEfforts:["low"]},"carbon","stop","tail"];
        const configOptions = [{category:"model",id:"selector",currentValue:value,options}];
        if (value === "neon") configOptions.push({id:"depth",category:"thought_level",currentValue:"low",options:["low"]});
        if (value === "carbon") configOptions.push({id:"depth",category:"thought_level",currentValue:"high",
            options:mode === "live" ? ["high","max","sk-secret123456789"] : ["high","xhigh"]});
        return send({jsonrpc:"2.0",id,result:{sessionId:"session",configOptions}});
    }
    const result = method === "initialize"
        ? {protocolVersion:1,models:{availableModels:[{modelId:"init",name:"Initial"}]}}
        : {sessionId:"session",models:{availableModels:[{modelId:"neon",name:"Gemini Neon"}]},
            configOptions:[
                {category:"model",id:"model",currentValue:"neon",options:["neon",{value:"carbon",name:"Gemini Carbon"}]},
                {category:"thought_level",id:"thought_level",currentValue:"high",options:["low",{value:"high",name:"High"}]}
            ]};
    send({jsonrpc:"2.0",id,result});
});
"#).unwrap();
    let program = dir.path().join(if cfg!(windows) {
        "catalog.cmd"
    } else {
        "catalog"
    });
    #[cfg(windows)]
    fs::write(&program, "@echo off\r\nnode \"%~dp0models.cjs\" %*\r\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(
            &program,
            "#!/bin/sh\nexec node \"$(dirname \"$0\")/models.cjs\" \"$@\"\n",
        )
        .unwrap();
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let slot = match adapter {
        AdapterKind::Codex => &mut config.agents.codex,
        AdapterKind::Antigravity => &mut config.agents.antigravity,
        AdapterKind::SystemPi => &mut config.agents.system_pi,
        AdapterKind::Omp => &mut config.agents.omp,
        AdapterKind::Claude => &mut config.agents.claude,
        AdapterKind::BuiltinPi => &mut config.agents.builtin_pi,
        _ => unreachable!(),
    };
    slot.enabled = true;
    slot.binary_path = Some(program.display().to_string());
    for name in ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR"] {
        slot.extra_env
            .insert(name.into(), dir.path().display().to_string());
    }
    config.save_atomic(&home).unwrap();
    (dir, home)
}

#[tokio::test]
async fn codex_without_cache_or_bridge_reads_isolated_cli_catalog() {
    let (dir, home) = fixture(AdapterKind::Codex);
    let mut config = NodeLocalConfig::load_or_default(&home).unwrap();
    let slot = &mut config.agents.codex;
    let program = slot.binary_path.take().unwrap();
    fs::write(dir.path().join("offline"), "").unwrap();
    for name in ["codex", "codex-acp"] {
        let target = dir.path().join(if cfg!(windows) {
            format!("{name}.cmd")
        } else {
            name.into()
        });
        fs::copy(&program, target).unwrap();
    }
    let path = std::env::var_os("PATH").unwrap();
    let paths = std::iter::once(dir.path().to_owned()).chain(std::env::split_paths(&path));
    slot.extra_env.insert(
        "PATH".into(),
        std::env::join_paths(paths).unwrap().into_string().unwrap(),
    );
    config.save_atomic(&home).unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let r = call(
        &mut server.connect().await,
        "agent.capabilities_refresh",
        json!({"adapter_slot":"codex","force":true}),
    )
    .await;
    let entry = &r["result"]["entries"][0];
    assert_eq!(entry["models"], json!(["bundled"]), "{entry}");
    assert_eq!(entry["model_info"][0]["source"], "codex_app_server");
    assert_eq!(entry["reasoning_efforts"], json!(["high"]));
    assert_eq!(r["result"]["degraded_slots"], json!(["codex"]));
}

#[tokio::test]
async fn codex_cache_defaults_visibility_and_redaction() {
    let (dir, home) = fixture(AdapterKind::Codex);
    fs::write(dir.path().join("models_cache.json"), json!({"models":[
        {"slug":"hidden","visibility":"hide"},
        {"slug":"real","display_name":"Real model","description":"Hello sk-secret123456789",
         "context_window":123456,"supported_reasoning_levels":[{"effort":"low"},{"effort":"high"}],
         "default_reasoning_level":"low"}
    ]}).to_string()).unwrap();
    fs::write(
        dir.path().join("config.toml"),
        "model = 'real'\nmodel_reasoning_effort = 'high'",
    )
    .unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let r = call(
        &mut server.connect().await,
        "agent.capabilities_refresh",
        json!({"adapter_slot":"codex","force":true}),
    )
    .await;
    let entry = &r["result"]["entries"][0];
    assert_eq!(entry["default_model"], "real", "{entry}");
    assert_eq!(entry["default_effort"], "high");
    assert_eq!(entry["modes"], json!(["ask", "auto", "full_access"]));
    let info = entry["model_info"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == "real")
        .unwrap();
    assert_eq!(info["label"], "Real model");
    assert_eq!(info["reasoning_efforts"], json!(["low", "high"]));
    assert_eq!(info["context_window"], 123456);
    assert_eq!(info["default_effort"], "low");
    assert_eq!(info["description"], "Hello [REDACTED]");
    assert!(!r.to_string().contains("hidden"));
    assert!(!r.to_string().contains("secret123456789"));
    let saved = fs::read_to_string(server.dir.path().join("model-catalog.json")).unwrap();
    assert!(!saved.contains("secret123456789"));
    fs::write(server.dir.path().join("offline"), "").unwrap();
    fs::remove_file(server.dir.path().join("models_cache.json")).unwrap();
    let server = restart_dogfood_server(server).await;
    let retry = call(
        &mut server.connect().await,
        "agent.capabilities_refresh",
        json!({"adapter_slot":"codex","force":true}),
    )
    .await;
    assert_eq!(
        retry["result"]["entries"][0]["model_info"],
        entry["model_info"]
    );
    assert_eq!(retry["result"]["degraded_slots"], json!(["codex"]));
}

#[tokio::test]
async fn acp_merges_initialize_session_and_config_options() {
    let (dir, home) = fixture(AdapterKind::Antigravity);
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    for force in [true, false] {
        let r = call(
            &mut ws,
            "agent.capabilities_refresh",
            json!({"adapter_slot":"antigravity","force":force}),
        )
        .await;
        let entry = &r["result"]["entries"][0];
        let models = entry["models"].as_array().unwrap();
        for id in ["init", "neon", "carbon"] {
            assert!(models.contains(&json!(id)), "{entry}");
        }
        assert_eq!(entry["reasoning_efforts"], json!(["low", "high"]));
        let neon = entry["model_info"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == "neon")
            .unwrap();
        assert_eq!(neon["label"], "Gemini Neon");
        assert_eq!(neon["default_effort"], "high");
        assert_eq!(neon["reasoning_efforts"], json!(["low", "high"]));
    }
}

#[tokio::test]
async fn seamless_probe_keeps_partial_results_on_timeout_or_method_missing() {
    for mode in ["partial", "timeout", "many"] {
        let (dir, home) = fixture(AdapterKind::Codex);
        fs::write(dir.path().join("dynamic"), mode).unwrap();
        let registry = NodeAgentRegistry::load(home).unwrap();
        let catalog = registry
            .discover_models(&AdapterKind::Codex, Default::default())
            .await;
        assert_eq!(catalog.failure, None, "{mode}");
        let calls = fs::read_to_string(dir.path().join("calls")).unwrap();
        if mode == "many" {
            assert_eq!(calls.lines().last(), Some("selector:m23"));
        } else {
            assert_eq!(calls, "selector:carbon\nselector:stop\n");
            let model = |id| catalog.models.iter().find(|m| m.id == id).unwrap();
            assert_eq!(model("known").reasoning_efforts, ["low"]);
            assert_eq!(model("carbon").reasoning_efforts, ["high", "xhigh"]);
            assert_eq!(model("carbon").default_effort.as_deref(), Some("high"));
            assert!(model("tail").reasoning_efforts.is_empty());
        }
        assert_eq!(registry.active_session_count(), 0);
    }
}

async fn catalog(ws: &mut Client, force: bool) -> Value {
    let mut r = call(
        ws,
        "agent.capabilities_refresh",
        json!({"adapter_slot":"codex","force":force}),
    )
    .await;
    assert!(r["result"]["entries"][0].is_object(), "{r}");
    r["result"]["entries"][0].take()
}

fn damage_sidecar(path: &std::path::Path, missing: bool) {
    if missing {
        fs::remove_file(path).unwrap();
    } else {
        let mut data: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        data["codex"]["probed_at_ms"] = json!(1);
        fs::write(path, data.to_string()).unwrap();
    }
}

#[tokio::test]
async fn seamless_catalog_repairs_missing_and_mismatched_sidecar_inside_ttl() {
    let (dir, home) = fixture(AdapterKind::Codex);
    let path = dir.path().join("model-catalog.json");
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    let initial = catalog(&mut ws, true).await;
    assert_eq!(initial["reasoning_efforts"], json!(["low", "high"]));
    for missing in [true, false] {
        damage_sidecar(&path, missing);
        let refreshed = catalog(&mut ws, false).await;
        assert_eq!(refreshed["model_info"], initial["model_info"]);
        assert_eq!(refreshed["reasoning_efforts"], initial["reasoning_efforts"]);
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["codex"], refreshed);
    }
}

fn carbon(entry: &Value) -> &Value {
    entry["model_info"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == "carbon")
        .unwrap()
}

#[tokio::test]
async fn seamless_pi_pin_keeps_resolved_provider_after_restart() {
    let (dir, home) = fixture(AdapterKind::BuiltinPi);
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    let mut params = server.create_params();
    params["adapter"] = json!({"slot":"builtin_pi"});
    let created = call(&mut ws, "thread.create", params).await;
    let id = &created["result"]["thread_id"];
    for model in ["first", "demo/chosen", "second"] {
        let reply = call(
            &mut ws,
            "thread.set_model",
            json!({"thread_id":id,"adapter":{"slot":"builtin_pi"},"model":model}),
        )
        .await;
        assert!(reply["result"].is_object(), "{reply}");
    }
    drop(ws);
    let server = restart_dogfood_server(server).await;
    let reply = call(
        &mut server.connect().await,
        "thread.prompt",
        json!({"thread_id":id,"text":"resume"}),
    )
    .await;
    assert!(reply["result"].is_string(), "{reply}");
    let log = fs::read_to_string(server.dir.path().join("pi-models")).unwrap();
    assert_eq!(
        log.lines().collect::<Vec<_>>(),
        ["current/first", "demo/chosen", "demo/second", "demo/second"]
    );
    let changes = server
        .hub
        .storage
        .query_events_after(&ThreadId(id.as_str().unwrap().into()), 0, Some(3))
        .unwrap();
    assert_eq!(changes[0].payload["model"], "current/first");
    assert_eq!(changes[2].payload["model"], "demo/second");
}

#[tokio::test]
async fn seamless_session_only_update_reports_degraded_slot() {
    let (dir, home) = fixture(AdapterKind::Codex);
    fs::write(dir.path().join("dynamic"), "live").unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    let mut listener = server.connect().await;
    let created = call(&mut ws, "thread.create", server.create_params()).await;
    let reply = call(&mut ws, "thread.set_model", json!({"thread_id":created["result"]["thread_id"],"adapter":{"slot":"codex"},"model":"carbon"})).await;
    assert!(reply["result"].is_object(), "{reply}");
    let notice = next_notification(&mut listener, "event.capabilities_updated").await;
    assert_eq!(notice["params"]["entries"][0]["authority"], "degraded");
    assert_eq!(notice["params"]["degraded_slots"], json!(["codex"]));
    let refreshed = catalog(&mut ws, false).await;
    assert_eq!(refreshed["authority"], "authoritative");
    assert!(
        refreshed["models"]
            .as_array()
            .unwrap()
            .contains(&json!("neon"))
    );
}

#[tokio::test]
async fn catalog_refresh_drops_previous_cli_efforts_after_upgrade() {
    let (dir, home) = fixture(AdapterKind::Codex);
    let mode = dir.path().join("dynamic");
    fs::write(&mode, "partial").unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    let first = catalog(&mut ws, true).await;
    assert_eq!(carbon(&first)["default_effort"], "high");
    fs::write(server.dir.path().join("upgrade"), "").unwrap();
    fs::write(mode, "unsupported").unwrap();
    let refreshed = catalog(&mut ws, true).await;
    assert_ne!(
        refreshed["capability_source_version"],
        first["capability_source_version"]
    );
    assert_eq!(carbon(&refreshed)["reasoning_efforts"], json!([]));
    assert!(carbon(&refreshed)["default_effort"].is_null());
}

#[tokio::test]
async fn catalog_refresh_drops_previous_launch_efforts_after_settings_change() {
    let (dir, home) = fixture(AdapterKind::Codex);
    let mode = dir.path().join("dynamic");
    fs::write(&mode, "partial").unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    let first = catalog(&mut ws, true).await;
    assert_eq!(carbon(&first)["default_effort"], "high");
    fs::write(mode, "unsupported").unwrap();
    let patch = call(
        &mut ws,
        "node.settings_patch",
        json!({
            "target_node_id":server.node,"expected_revision":1,
            "patch":{"agent_configs":[{"adapter":{"slot":"codex"},"default_model":"neon"}]}
        }),
    )
    .await;
    assert_eq!(patch["result"]["config_revision"], 2, "{patch}");
    let refreshed = catalog(&mut ws, false).await;
    assert_eq!(
        refreshed["capability_source_version"],
        first["capability_source_version"]
    );
    assert_eq!(carbon(&refreshed)["reasoning_efforts"], json!([]));
    assert!(carbon(&refreshed)["default_effort"].is_null());
}

#[tokio::test]
async fn catalog_refresh_respects_levels_and_defaults_removed_by_codex_cache() {
    let (dir, home) = fixture(AdapterKind::Codex);
    let path = dir.path().join("models_cache.json");
    fs::write(&path, json!({"models":[
        {"slug":"local","supported_reasoning_levels":["low","high"],"default_reasoning_level":"high"}
    ]}).to_string()).unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    let first = catalog(&mut ws, true).await;
    assert_eq!(first["model_info"][0]["id"], "local");
    assert_eq!(first["model_info"][0]["default_effort"], "high");
    for levels in [json!(["low", "high"]), json!([])] {
        fs::write(
            &path,
            json!({"models":[
                {"slug":"local","supported_reasoning_levels":levels}
            ]})
            .to_string(),
        )
        .unwrap();
        let refreshed = catalog(&mut ws, true).await;
        let model = &refreshed["model_info"][0];
        assert_eq!(model["id"], "local");
        assert_eq!(model["source"], "codex_cache");
        assert!(model["default_effort"].is_null(), "{model}");
        assert_eq!(model["reasoning_efforts"], levels);
    }
}

#[tokio::test]
async fn catalog_refresh_repairs_sidecar_before_live_publication() {
    let (dir, home) = fixture(AdapterKind::Codex);
    let mode = dir.path().join("dynamic");
    let path = dir.path().join("model-catalog.json");
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    let created = call(&mut ws, "thread.create", server.create_params()).await;
    let select = json!({"thread_id":created["result"]["thread_id"],"adapter":{"slot":"codex"},"model":"carbon"});
    let mut listener = server.connect().await;
    for missing in [true, false] {
        fs::write(&mode, "partial").unwrap();
        let first = catalog(&mut ws, true).await;
        damage_sidecar(&path, missing);
        let before = fs::read_to_string(&path).ok();
        fs::write(&mode, "live").unwrap();
        let reply = call(&mut ws, "thread.set_model", select.clone()).await;
        assert!(reply["result"].is_object(), "{reply}");
        assert_eq!(fs::read_to_string(&path).ok(), before);
        fs::write(&mode, "partial").unwrap();
        let repaired = catalog(&mut ws, false).await;
        assert_eq!(repaired["model_info"], first["model_info"]);
        fs::write(&mode, "live").unwrap();
        let reply = call(&mut ws, "thread.set_model", select.clone()).await;
        assert!(reply["result"].is_object(), "{reply}");
        let notice = next_notification(&mut listener, "event.capabilities_updated").await;
        let published = &notice["params"]["entries"][0];
        assert_eq!(
            published["model_info"].as_array().unwrap().len(),
            first["models"].as_array().unwrap().len()
        );
        assert_eq!(
            carbon(published)["reasoning_efforts"],
            json!(["high", "xhigh", "max"])
        );
        assert_eq!(catalog(&mut ws, false).await, *published);
    }
}

#[tokio::test]
async fn seamless_live_efforts_survive_partial_and_failed_refreshes() {
    let (dir, home) = fixture(AdapterKind::Codex);
    let mode = dir.path().join("dynamic");
    fs::write(&mode, "partial").unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    let first = catalog(&mut ws, true).await;
    assert_eq!(
        carbon(&first)["reasoning_efforts"],
        json!(["high", "xhigh"])
    );
    fs::write(&mode, "unsupported").unwrap();
    assert_eq!(carbon(&catalog(&mut ws, true).await), carbon(&first));
    let mut listener = server.connect().await;
    let created = call(&mut ws, "thread.create", server.create_params()).await;
    let id = &created["result"]["thread_id"];
    fs::write(&mode, "live").unwrap();
    let initial = call(
        &mut ws,
        "thread.set_model",
        json!({"thread_id":id,"adapter":{"slot":"codex"},"model":"neon"}),
    )
    .await;
    assert_eq!(initial["result"]["last_seq"], 1, "{initial}");
    let reply = call(
        &mut ws,
        "thread.set_model",
        json!({"thread_id":id,"adapter":{"slot":"codex"},"model":"carbon","effort":"medium"}),
    )
    .await;
    assert!(reply["result"].is_object(), "{reply}");
    let events = server
        .hub
        .storage
        .query_events_after(&ThreadId(id.as_str().unwrap().into()), 1, None)
        .unwrap();
    assert_eq!(events[0].payload["effort"], "high");
    let notice = next_notification(&mut listener, "event.capabilities_updated").await;
    let updated = &notice["params"]["entries"][0];
    assert_eq!(
        carbon(updated)["reasoning_efforts"],
        json!(["high", "xhigh", "max"])
    );
    assert_eq!(
        updated["reasoning_efforts"],
        json!(["low", "high", "xhigh", "max"])
    );
    assert!(
        !fs::read_to_string(server.dir.path().join("model-catalog.json"))
            .unwrap()
            .contains("sk-secret")
    );
    assert_eq!(catalog(&mut ws, false).await, *updated);
    fs::write(&mode, "unsupported").unwrap();
    assert_eq!(carbon(&catalog(&mut ws, true).await), carbon(updated));
    fs::write(server.dir.path().join("offline"), "").unwrap();
    assert_eq!(carbon(&catalog(&mut ws, true).await), carbon(updated));
}

#[tokio::test]
async fn failed_new_version_keeps_persisted_models() {
    let (dir, home) = fixture(AdapterKind::Codex);
    let state = GatewayState::open(home).unwrap();
    let old = hitchd_acp::build_cached_capability(
        "codex",
        "1",
        vec!["working".into()],
        vec![],
        true,
        now_ms(),
    );
    state.hub.storage.upsert_acp_capability_cache(&old).unwrap();
    let mut failed =
        hitchd_acp::build_cached_capability("codex", "2", vec![], vec![], true, now_ms());
    failed.stale_reason = Some("timeout sk-secret123456789".into());
    state.set_capability_probe_provider(Arc::new(MockCapabilityProbe::new(failed)));
    let server = Server::bind(dir, state).await;
    let r = call(
        &mut server.connect().await,
        "agent.capabilities_refresh",
        json!({"adapter_slot":"codex","force":true}),
    )
    .await;
    assert_eq!(r["result"]["entries"][0]["models"], json!(["working"]));
    assert_eq!(
        r["result"]["entries"][0]["stale_reason"],
        "timeout [REDACTED]"
    );
    assert_eq!(r["result"]["degraded_slots"], json!(["codex"]));
    assert_eq!(
        server
            .hub
            .storage
            .get_acp_capability_cache("codex")
            .unwrap()
            .unwrap(),
        old
    );
}

#[tokio::test]
async fn system_pi_catalog_uses_isolated_auth_and_redacts_credentials() {
    let (dir, home) = fixture(AdapterKind::SystemPi);
    fs::write(dir.path().join("require-auth"), "").unwrap();
    let host = dir.path().join(".pi/agent");
    fs::create_dir_all(&host).unwrap();
    let auth = r#"{"lab":{"type":"api_key","key":"sk-fixtureAuth12345"}}"#;
    fs::write(host.join("auth.json"), auth).unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let response = call(
        &mut server.connect().await,
        "agent.capabilities_refresh",
        json!({"adapter_slot":"system_pi","force":true}),
    )
    .await;
    let entry = &response["result"]["entries"][0];
    assert_eq!(entry["models"], json!(["lab/private"]));
    assert_eq!(entry["model_info"][0]["label"], "[REDACTED]");
    assert!(!response.to_string().contains("fixtureAuth12345"));
    let saved = fs::read_to_string(server.dir.path().join("model-catalog.json")).unwrap();
    assert!(saved.contains("lab/private"));
    assert!(!saved.contains("fixtureAuth12345"));
    assert_eq!(fs::read_to_string(host.join("auth.json")).unwrap(), auth);
    assert_eq!(host.read_dir().unwrap().count(), 1);
    let mirrors = server.dir.path().join("runtimes/pi/system-mirror");
    assert_eq!(mirrors.read_dir().unwrap().count(), 0);
}

#[tokio::test]
async fn shutdown_during_warmup_releases_probe_and_allows_immediate_restart() {
    use hitchd_bin::gateway::GatewayServer;
    use tokio::io::AsyncReadExt;

    let (dir, home) = fixture(AdapterKind::SystemPi);
    let probes = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    fs::write(
        dir.path().join("probe-port"),
        probes.local_addr().unwrap().port().to_string(),
    )
    .unwrap();
    let mut state = GatewayState::open(home.clone()).unwrap();
    for _ in 0..10 {
        let server = GatewayServer::bind("127.0.0.1:0".parse().unwrap(), state)
            .await
            .unwrap();
        server.state().warm_capabilities();
        let task = tokio::spawn(server.serve());
        // The Pi fixture connects only after receiving the request and never replies.
        let (mut probe, _) = timeout(Duration::from_secs(5), probes.accept())
            .await
            .expect("warmup did not reach Pi")
            .unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        state = GatewayState::open(home.clone()).unwrap();
        let closed = timeout(Duration::from_secs(2), probe.read(&mut [0]))
            .await
            .expect("Pi survived gateway shutdown");
        match closed {
            Ok(0) => {}
            Err(err) if err.kind() == std::io::ErrorKind::ConnectionReset => {}
            other => panic!("expected probe socket to close, got {other:?}"),
        }
    }
}

#[tokio::test]
async fn daemon_warms_pi_before_manual_refresh_without_host_writes() {
    use hitchd_acp::process_cage::{ManagedChild, ManagedCommandSpec};
    use tokio::io::{AsyncBufReadExt, BufReader};
    let (dir, _) = fixture(AdapterKind::SystemPi);
    fs::write(dir.path().join("hold"), "").unwrap();
    let host = dir.path().join(".pi/agent");
    fs::create_dir_all(&host).unwrap();
    let models = r#"{"providers":{"custom":{"apiKey":"sk-secret123456789","models":[{"id":"local","reasoning":true}]}}}"#;
    fs::write(host.join("models.json"), models).unwrap();
    let mut child = ManagedChild::spawn(
        ManagedCommandSpec::new(env!("CARGO_BIN_EXE_hitchd"))
            .cwd(dir.path())
            .env("HITCH_HOME", dir.path())
            .env("HOME", dir.path())
            .env("USERPROFILE", dir.path())
            .env("HITCH_DISABLE_PATH_HYDRATION", "1")
            .args(["daemon", "--listen", "127.0.0.1:0"]),
    )
    .unwrap();
    let mut stdout = BufReader::new(child.take_stdout().unwrap()).lines();
    let line = timeout(Duration::from_secs(5), stdout.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let addr = line
        .strip_prefix("hitchd listening on ")
        .unwrap()
        .parse()
        .unwrap();
    assert!(
        super::super::get(addr, "/health")
            .await
            .starts_with("HTTP/1.1 200")
    );
    let (mut ws, _) = tokio_tungstenite::connect_async(super::super::web_request(addr))
        .await
        .unwrap();
    let early = call(
        &mut ws,
        "agent.capabilities_refresh",
        json!({"adapter_slot":"system_pi","force":false}),
    )
    .await;
    assert_eq!(
        early["result"]["entries"][0]["models"],
        json!(["custom/local"])
    );
    fs::remove_file(dir.path().join("hold")).unwrap();
    let event = next(&mut ws).await;
    assert_eq!(event["method"], "event.capabilities_updated");
    assert!(
        event["params"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["adapter_slot"] == "system_pi"
                && entry["models"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("lab/live")))
    );
    let r = call(&mut ws, "agent.capabilities_refresh", json!({"force":true})).await;
    let pi = r["result"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["adapter_slot"] == "system_pi")
        .unwrap();
    let info = pi["model_info"].as_array().unwrap();
    assert!(info.iter().any(|m| m["id"] == "custom/local"));
    assert!(info.iter().any(|m| m["id"] == "lab/live"
        && m["reasoning_efforts"] == json!(["off", "low", "medium", "high", "xhigh"])));
    assert!(
        info.iter()
            .any(|m| m["id"] == "lab/quick" && m["reasoning_efforts"] == json!([]))
    );
    assert!(!r.to_string().contains("secret123456789"));
    assert_eq!(
        fs::read_to_string(host.join("models.json")).unwrap(),
        models
    );
    assert_eq!(host.read_dir().unwrap().count(), 1);
    child.terminate().await.unwrap();
}

#[tokio::test]
async fn claude_allowlist_and_agy_cli_survive_acp_failure() {
    for (adapter, key) in [
        (AdapterKind::Claude, "claude"),
        (AdapterKind::Antigravity, "antigravity"),
    ] {
        let (dir, home) = fixture(adapter);
        fs::write(dir.path().join("offline"), "").unwrap();
        fs::write(dir.path().join("settings.json"),r#"{"model":"opus","availableModels":["opus"],"env":{"ANTHROPIC_API_KEY":"private-fixture"}}"#).unwrap();
        let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
        let r = call(
            &mut server.connect().await,
            "agent.capabilities_refresh",
            json!({"adapter_slot":key,"force":true}),
        )
        .await;
        let entry = &r["result"]["entries"][0];
        if key == "claude" {
            assert_eq!(entry["models"], json!(["opus"]));
            assert_eq!(
                entry["reasoning_efforts"],
                json!(["low", "medium", "high", "max"])
            );
            assert!(!r.to_string().contains("private-fixture"));
        } else {
            assert_eq!(entry["models"], json!(["fallback", "unlabelled"]));
            assert_eq!(entry["model_info"][0]["source"], "agy_models");
            assert_eq!(entry["model_info"][0]["label"], "Fallback");
            assert_eq!(entry["model_info"][1]["label"], "unlabelled");
        }
    }
}

#[tokio::test]
async fn hitch_agent_uses_managed_provider_directory() {
    let (dir, home) = fixture(AdapterKind::BuiltinPi);
    let agent = home.builtin_pi_agent_dir();
    fs::create_dir_all(&agent).unwrap();
    fs::write(
        agent.join("models.json"),
        r#"{"providers":{"custom":{"models":[{"id":"org/model","reasoning":true}]}}}"#,
    )
    .unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let r = call(
        &mut server.connect().await,
        "agent.capabilities_refresh",
        json!({"adapter_slot":"builtin_pi","force":true}),
    )
    .await;
    let models = r["result"]["entries"][0]["models"].as_array().unwrap();
    assert!(models.contains(&json!("custom/org/model")));
    assert!(models.contains(&json!("lab/live")));
    assert!(agent.join("probe-marker").exists());
}

#[tokio::test]
async fn omp_model_metadata_refreshes_after_local_change_and_disable_removes_worker() {
    let (dir, home) = fixture(AdapterKind::Omp);
    let agent = dir.path().join(".omp/agent");
    fs::create_dir_all(&agent).unwrap();
    let server = Server::bind(dir, GatewayState::open(home).unwrap()).await;
    let mut ws = server.connect().await;
    for (force, id) in [(true, "lab/old"), (false, "lab/new")] {
        if !force {
            fs::write(agent.join("models.yml"), "fixture").unwrap();
        }
        let r = call(
            &mut ws,
            "agent.capabilities_refresh",
            json!({"adapter_slot":"omp", "force":force}),
        )
        .await;
        let entry = &r["result"]["entries"][0];
        assert_eq!(entry["adapter_slot"], "omp", "{r}");
        assert_eq!(entry["models"], json!([id]));
        assert_eq!(entry["default_model"], id);
        assert_eq!(entry["default_effort"], "high");
        assert_eq!(entry["reasoning_efforts"], json!(["low", "high"]));
        assert_eq!(entry["modes"], json!(["ask", "auto", "full_access"]));
    }
    let workers = server.state.orchestrator();
    let scope = Default::default();
    assert!(
        workers
            .worker_catalog(&scope)
            .await
            .unwrap()
            .iter()
            .any(|e| e.adapter == AdapterKind::Omp)
    );
    let r = call(&mut ws, "node.settings_patch", json!({"target_node_id":server.node,"expected_revision":1,
        "patch":{"agent_configs":[{"adapter":{"slot":"omp"},"enabled":false,"default_model":"lab/new","default_effort":"high","opens_as":"terminal"}]}})).await;
    assert_eq!(r["result"]["config_revision"], 2, "{r}");
    let slot = r["result"]["agent_configs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["adapter"]["slot"] == "omp")
        .unwrap();
    assert_eq!(slot["label"], "OMP");
    assert_eq!(slot["default_model"], "lab/new");
    assert_eq!(slot["default_effort"], "high");
    assert_eq!(slot["opens_as"], "terminal");
    assert!(
        workers
            .worker_catalog(&scope)
            .await
            .unwrap()
            .iter()
            .all(|e| e.adapter != AdapterKind::Omp)
    );
}
