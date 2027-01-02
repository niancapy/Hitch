//! Shared Hitch wire types. Rust owns the JSON representation and TS bindings.
mod bots;
mod ecosystem;
mod groups;
mod planning;
pub use planning::*;
pub mod inspect;
mod lody;
mod node;
mod observability;
mod orchestration;
mod projects;
mod proposals;
mod pty_and_surface;
mod rpc;
mod safe_int;
mod thread;
mod tickets;
mod workspace;

pub use bots::*;
pub use ecosystem::*;
pub use groups::*;
pub use inspect::*;
pub use lody::*;
pub use node::*;
pub use observability::*;
pub use orchestration::*;
pub use projects::*;
pub use proposals::*;
pub use pty_and_surface::*;
pub use rpc::*;
pub use safe_int::MAX_SAFE_INTEGER;
pub use thread::*;
pub use tickets::*;
pub use workspace::*;

pub const DEFAULT_PORT: u16 = 9400;
pub const PAIR_LINK_PREFIX: &str = "hitch://pair";
pub const HOME_ENV: &str = "HITCH_HOME";
pub const DEFAULT_HOME: &str = "~/.hitch";

macro_rules! ids {
    ($($id:ident),+ $(,)?) => {$(
        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, serde::Serialize, serde::Deserialize, ts_rs::TS)]
        pub struct $id(pub String);
    )+};
}

ids!(
    NodeId,
    ProjectId,
    ProposalId,
    MountId,
    IssueId,
    TicketId,
    BotId,
    GroupId,
    GroupMessageId,
    BindingId,
    TakeoverId,
    ThreadId,
    TurnId,
    ItemId,
    ArtifactId,
    RunId,
    TraceId,
    PtySessionId,
    ProfileId,
    WorkerRunId,
);
