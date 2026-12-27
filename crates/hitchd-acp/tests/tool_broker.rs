use async_trait::async_trait;
use hitchd_acp::{
    AcpSessionConfig, AdapterKind,
    config::{HitchHomePaths, NodeLocalConfig},
    endpoint::{AcpPermissionHandler, AcpPermissionRequest, AcpPermissionResolution},
    registry::NodeAgentRegistry,
    spawn_endpoint_with_tools,
    tool_broker::{BotToolBroker, BotToolHandler},
};
use hitchd_protocol::PermissionMode;
use serde_json::{Value, json};
use std::{fs, sync::Arc};

struct Host;
#[async_trait]
impl AcpPermissionHandler for Host {
    async fn resolve(&self, _: AcpPermissionRequest) -> AcpPermissionResolution {
        panic!("unexpected permission request")
    }
}

#[async_trait]
impl BotToolHandler for Host {
    async fn call(&self, name: &str, args: Value) -> Value {
        assert_eq!(name, "mind_read");
        assert_eq!(args, json!({"target":"soul"}));
        json!({"content":"from host"})
    }
}

const PI: &str = r#"
import fs from 'node:fs';
import readline from 'node:readline';
import {pathToFileURL} from 'node:url';
const extensions = process.argv.filter(s=>s.endsWith('.ts'));
const tools = [];
const result = {extensions,keys:Object.keys(process.env).filter(k=>/^HITCH_TOOL_BROKER_/i.test(k)),
    dir:process.env.PI_CODING_AGENT_DIR};
for (const ext of extensions.filter(s=>s.endsWith('hitchd-agent-tools.ts'))) {
    await (await import(pathToFileURL(ext).href)).default({registerTool:t=>tools.push(t)});
    result.names=tools.map(t=>t.name);
    result.reply=await tools[0].execute('call',{target:'soul'});
}
fs.writeFileSync('observed.json', JSON.stringify(result));
for await (const line of readline.createInterface({input:process.stdin})) {
    const {id,type}=JSON.parse(line);
    console.log(JSON.stringify({id,type:'response',command:type,success:true,data:{sessionId:'test'}}));
}
"#;

#[tokio::test]
async fn only_root_builtin_pi_registers_and_invokes_agent_tools() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let home = HitchHomePaths::new(root.join("hitch"));
    fs::write(root.join("pi.mjs"), PI).unwrap();
    #[cfg(windows)]
    let program = {
        let path = root.join("pi.cmd");
        fs::write(&path, "@node \"%~dp0pi.mjs\" %*\r\n").unwrap();
        path
    };
    #[cfg(unix)]
    let program = {
        use std::os::unix::fs::PermissionsExt;
        let path = root.join("pi");
        fs::write(&path, "#!/bin/sh\nexec node \"$HOME/pi.mjs\" \"$@\"\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        path
    };
    let mut cfg = NodeLocalConfig::load_or_default(&home).unwrap();
    for slot in [&mut cfg.agents.system_pi, &mut cfg.agents.builtin_pi] {
        slot.enabled = true;
        slot.binary_path = Some(program.display().to_string());
        for key in ["HOME", "USERPROFILE"] {
            slot.extra_env
                .insert(key.into(), root.display().to_string());
        }
        slot.extra_env
            .insert("HITCH_TOOL_BROKER_TOKEN".into(), "forged".into());
    }
    let registry = NodeAgentRegistry::new(home.clone(), cfg);
    assert!(BotToolBroker::start(1, Arc::new(Host)).await.is_err());
    let broker = BotToolBroker::start(0, Arc::new(Host)).await.unwrap();
    assert_eq!(broker.token().strip_prefix("sk-").unwrap().len(), 64);
    for (adapter, tools) in [
        (AdapterKind::SystemPi, Some(&broker)),
        (AdapterKind::BuiltinPi, None),
        (AdapterKind::BuiltinPi, Some(&broker)),
    ] {
        let config = AcpSessionConfig {
            adapter: adapter.clone(),
            workspace_root: root.into(),
            permission_mode: PermissionMode::Ask,
            is_trusted_worktree: false,
            model: None,
            effort: None,
            extra_args: vec![],
            os_sandbox: Default::default(),
            mcp_servers: vec![],
        };
        let endpoint = spawn_endpoint_with_tools(&registry, config, Arc::new(Host), tools)
            .await
            .unwrap();
        let obs: Value =
            serde_json::from_slice(&fs::read(root.join("observed.json")).unwrap()).unwrap();
        let extensions = obs["extensions"].as_array().unwrap();
        assert!(extensions[0].as_str().unwrap().ends_with("hitchd-guard.ts"));
        if adapter == AdapterKind::BuiltinPi && tools.is_some() {
            assert_eq!(extensions.len(), 2);
            assert_eq!(
                std::path::Path::new(extensions[1].as_str().unwrap()),
                home.extensions_dir().join("hitchd-agent-tools.ts")
            );
            assert_eq!(
                obs["names"],
                json!([
                    "mind_read",
                    "mind_write",
                    "msg_send",
                    "worker_dispatch",
                    "needs_you",
                    "capability_load",
                    "hitch_action"
                ])
            );
            assert!(
                obs["reply"]["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains("from host")
            );
        } else {
            assert_eq!(extensions.len(), 1);
            assert_eq!(obs["keys"], json!([]));
            assert!(!home.extensions_dir().join("hitchd-agent-tools.ts").exists());
        }
        if adapter == AdapterKind::SystemPi {
            assert!(obs["dir"].as_str().unwrap().contains("system-mirror"));
        }
        endpoint.shutdown().await.unwrap();
        assert!(!root.join(".pi/agent").exists());
    }
}
