use crate::{AdapterKind, IssueId, MountId, NodeId, ProjectId, PtySessionId};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Worker 会话的两种交互打开形态
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, Default)]
#[serde(rename_all = "snake_case")]
pub enum WorkerSurfaceMode {
    /// 结构化聊天视图（走 `hitchd-acp` JSON-RPC / `pi --mode rpc`）
    #[default]
    Chat,
    /// 原生交互式终端 TUI 视图（走 `hitchd-pty` + 前端 `@xterm/xterm`）
    Terminal,
}

/// 单设备单个 Agent 槽位的「默认打开方式 (Opens as)」覆盖选项
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, Default)]
#[serde(rename_all = "snake_case")]
pub enum AgentOpensAs {
    /// 跟随全局设置中的 `default_worker_surface`
    #[default]
    FollowDefault,
    /// 默认以结构化聊天形式打开
    Chat,
    /// 默认以原生 TUI 终端形式打开
    Terminal,
}

impl AgentOpensAs {
    /// 三级优先级决策求值：单次启动指定 > 当前设备 Agent `opens_as` 覆盖 > 全局默认设置
    pub fn resolve(
        self,
        per_launch_override: Option<WorkerSurfaceMode>,
        global_default: WorkerSurfaceMode,
    ) -> WorkerSurfaceMode {
        if let Some(explicit) = per_launch_override {
            return explicit;
        }
        match self {
            AgentOpensAs::FollowDefault => global_default,
            AgentOpensAs::Chat => WorkerSurfaceMode::Chat,
            AgentOpensAs::Terminal => WorkerSurfaceMode::Terminal,
        }
    }
}

/// 全局「设置 -> 工作台与终端」偏好配置
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct UiSurfacePreferences {
    pub default_worker_surface: WorkerSurfaceMode,
    // 进入工程时自动打开原生 Shell。
    pub auto_open_project_shell: bool,
    // 按工程记住上次手动选择的打开方式。
    pub remember_last_launch_choice_per_project: bool,
    pub terminal_font_family: String,
    pub terminal_font_size: u16,
    pub terminal_line_height: f32,
    pub terminal_copy_on_select: bool,
}

impl Default for UiSurfacePreferences {
    fn default() -> Self {
        Self {
            default_worker_surface: WorkerSurfaceMode::Chat,
            auto_open_project_shell: false,
            remember_last_launch_choice_per_project: true,
            terminal_font_family: "'JetBrains Mono', 'Cascadia Code', monospace".into(),
            terminal_font_size: 13,
            terminal_line_height: 1.25,
            terminal_copy_on_select: false,
        }
    }
}

/// PTY 会话的两种具体载荷类型
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PtySessionKind {
    /// 纯原生交互式 Shell（工程挂载目录终端 / Worktree 终端 / 远程主机系统终端）
    PlainShell { shell_override: Option<String> },
    /// 以「终端形式 (Terminal Mode)」打开的编码 Agent TUI Worker
    AgentTuiWorker {
        adapter: AdapterKind,
        model: Option<String>,
        effort: Option<String>,
        extra_args: Vec<String>,
    },
}

/// `pty.spawn` 请求参数（支持本机及跨网格任意远程节点路由）
/// 可指定绝对路径、工程挂载点，或要求先创建 Git Worktree。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtySpawnRequest {
    pub target_node_id: NodeId,
    pub session_kind: PtySessionKind,
    pub title: Option<String>,
    pub project_id: Option<ProjectId>,
    pub mount_id: Option<MountId>,
    pub issue_id: Option<IssueId>,
    pub cwd: Option<String>,
    pub create_new_worktree: bool,
    pub initial_cols: u16,
    pub initial_rows: u16,
}

/// `pty.list` / `pty.spawn` 返回的终端会话摘要
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtySessionSummary {
    pub pty_id: PtySessionId,
    pub origin_node_id: NodeId,
    pub session_kind: PtySessionKind,
    pub title: String,
    pub project_id: Option<ProjectId>,
    pub mount_id: Option<MountId>,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub current_byte_offset: u64,
    pub running: bool,
    pub exit_code: Option<i32>,
}

pub const PTY_BINARY_FRAME_TAG: u8 = 0x01;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyListParams {
    pub target_node_id: NodeId,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project_id: Option<ProjectId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub running_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyAttachParams {
    pub target_node_id: NodeId,
    pub pty_id: PtySessionId,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub last_byte_offset: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyAttachResult {
    pub pty_id: PtySessionId,
    pub snapshot_base64: String,
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub current_byte_offset: u64,
    pub cols: u16,
    pub rows: u16,
    pub running: bool,
    pub exit_code: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyDetachParams {
    pub target_node_id: NodeId,
    pub pty_id: PtySessionId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyWriteInputParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub pty_id: PtySessionId,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyWriteInputResult {
    #[serde(with = "crate::safe_int")]
    #[ts(type = "number")]
    pub written_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyResizeParams {
    pub target_node_id: NodeId,
    pub pty_id: PtySessionId,
    pub cols: u16,
    pub rows: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub take_control: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyResizeResult {
    pub cols: u16,
    pub rows: u16,
    pub is_controller: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyKillParams {
    pub target_node_id: NodeId,
    pub pty_id: PtySessionId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyKillResult {
    pub pty_id: PtySessionId,
    pub exit_code: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct UiSurfacePrefsPutParams {
    pub prefs: UiSurfacePreferences,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyRemoveParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub pty_id: PtySessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub force: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyRemoveResult {
    pub pty_id: PtySessionId,
    pub removed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyRemovedNotification {
    pub origin_node_id: NodeId,
    pub pty_id: PtySessionId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PtyExitReason {
    Exited,
    Disconnected,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyExitedNotification {
    pub origin_node_id: NodeId,
    pub pty_id: PtySessionId,
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<PtyExitReason>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct PtyExportExcerptParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_node_id: Option<NodeId>,
    pub pty_id: PtySessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_chars: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PtyExportExcerptResult {
    pub origin_node_id: NodeId,
    pub pty_id: PtySessionId,
    pub excerpt: String,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub git_status_summary: Option<String>,
    pub touched_files: Vec<String>,
}
