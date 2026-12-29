use crate::{Result, Storage, StorageError, threads::label};
use hitchd_protocol::{
    MAX_SAFE_INTEGER, MountId, MountLease, MountStrategyConfig, NodeId, Project, ProjectId,
    ProjectMount, ProjectSummary, RunId,
};
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const PROJECTS: &str =
    "SELECT project_id, name, conventions_path, board_cfg_json, last_hlc_key, deleted
     FROM projects WHERE deleted = 0";

const MOUNTS: &str =
    "SELECT mount_id, project_id, node_id, role, local_path, strategy_kind, strategy_json,
            last_hlc_key, deleted, label
     FROM project_mounts WHERE deleted = 0";

const LEASES: &str =
    "SELECT mount_id, holder_run_id, holder_node_id, lease_epoch, expires_at_ms
     FROM mount_exclusive_leases";

fn default_max_auto_cycles() -> u32 {
    3
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct ProjectConfig {
    #[serde(default = "default_max_auto_cycles")]
    max_auto_cycles: u32,
    #[serde(default)]
    verify_commands: Vec<String>,
}

fn project_row(row: &Row<'_>) -> Result<Project> {
    let cfg: ProjectConfig = serde_json::from_str(&row.get::<_, String>(3)?)?;
    Ok(Project {
        project_id: ProjectId(row.get(0)?),
        name: row.get(1)?,
        conventions_path: row.get(2)?,
        max_auto_cycles: cfg.max_auto_cycles,
        verify_commands: cfg.verify_commands,
        last_hlc_key: row.get(4)?,
        deleted: row.get::<_, i64>(5)? != 0,
    })
}

fn project_summary_row(row: &Row<'_>) -> Result<ProjectSummary> {
    let cfg: ProjectConfig = serde_json::from_str(&row.get::<_, String>(3)?)?;
    Ok(ProjectSummary {
        project_id: ProjectId(row.get(0)?),
        name: row.get(1)?,
        conventions_path: row.get(2)?,
        max_auto_cycles: cfg.max_auto_cycles,
        verify_commands: cfg.verify_commands,
        last_hlc_key: row.get(4)?,
        mount_count: row.get(5)?,
        // Keep the project summary wire field for older clients.
        active_issue_count: 0,
    })
}

fn mount_row(row: &Row<'_>) -> Result<ProjectMount> {
    let strategy: MountStrategyConfig = serde_json::from_str(&row.get::<_, String>(6)?)?;
    Ok(ProjectMount {
        mount_id: MountId(row.get(0)?),
        label: row.get(9)?,
        project_id: ProjectId(row.get(1)?),
        node_id: NodeId(row.get(2)?),
        role: serde_json::from_value(Value::String(row.get(3)?))?,
        local_path: row.get(4)?,
        strategy_kind: serde_json::from_value(Value::String(row.get(5)?))?,
        worktree_include: strategy.worktree_include,
        setup_commands: strategy.setup_commands,
        verify_commands: strategy.verify_commands,
        last_hlc_key: row.get(7)?,
        deleted: row.get::<_, i64>(8)? != 0,
    })
}

fn lease_row(row: &Row<'_>) -> Result<MountLease> {
    let raw_epoch: i64 = row.get(3)?;
    let lease_epoch = u64::try_from(raw_epoch).map_err(|_| StorageError::InvalidLeaseEpoch)?;
    let raw_expiry: i64 = row.get(4)?;
    let limit = MAX_SAFE_INTEGER as i64;
    let expires_at_ms = raw_expiry.clamp(-limit, limit);
    Ok(MountLease {
        mount_id: MountId(row.get(0)?),
        holder_run_id: RunId(row.get(1)?),
        holder_node_id: NodeId(row.get(2)?),
        lease_epoch,
        expires_at_ms,
    })
}

impl Storage {
    pub fn upsert_project(&self, project: &Project) -> Result<()> {
        let cfg = ProjectConfig {
            max_auto_cycles: project.max_auto_cycles,
            verify_commands: project
                .verify_commands
                .iter()
                .map(|cmd| self.redactor.redact_str(cmd))
                .collect(),
        };
        self.db()?.execute(
            "INSERT INTO projects
             (project_id, name, conventions_path, board_cfg_json, last_hlc_key, deleted)
             VALUES (?1, ?2, ?3, ?4, ?5, 0)
             ON CONFLICT (project_id) DO UPDATE SET
                name = excluded.name,
                conventions_path = excluded.conventions_path,
                board_cfg_json = excluded.board_cfg_json,
                last_hlc_key = excluded.last_hlc_key,
                deleted = 0",
            params![
                project.project_id.0,
                self.redactor.redact_str(&project.name),
                project.conventions_path,
                serde_json::to_string(&cfg)?,
                project.last_hlc_key,
            ],
        )?;
        Ok(())
    }

    pub fn get_project(&self, id: &ProjectId) -> Result<Option<Project>> {
        self.db()?
            .prepare(&format!("{PROJECTS} AND project_id = ?1"))?
            .query_and_then([&id.0], project_row)?
            .next()
            .transpose()
    }

    pub fn list_projects(&self) -> Result<Vec<Project>> {
        self.db()?
            .prepare(&format!("{PROJECTS} ORDER BY name ASC, project_id ASC"))?
            .query_and_then([], project_row)?
            .collect()
    }

    pub fn list_project_summaries(&self) -> Result<Vec<ProjectSummary>> {
        self.db()?
            .prepare(
                "SELECT p.project_id, p.name, p.conventions_path, p.board_cfg_json, p.last_hlc_key,
                        (SELECT count(*) FROM project_mounts m
                         WHERE m.project_id = p.project_id AND m.deleted = 0)
                 FROM projects p
                 WHERE p.deleted = 0
                 ORDER BY p.name ASC, p.project_id ASC",
            )?
            .query_and_then([], project_summary_row)?
            .collect()
    }

    pub fn delete_project(&self, id: &ProjectId) -> Result<bool> {
        Ok(self.db()?.execute(
            "UPDATE projects SET deleted = 1 WHERE project_id = ?1 AND deleted = 0",
            [&id.0],
        )? != 0)
    }

    pub fn upsert_mount(&self, mount: &ProjectMount) -> Result<()> {
        self.upsert_mount_in(&*self.db()?, mount)
    }

    pub fn upsert_mount_in(&self, db: &rusqlite::Connection, mount: &ProjectMount) -> Result<()> {
        let strategy = MountStrategyConfig {
            worktree_include: mount.worktree_include.clone(),
            setup_commands: mount
                .setup_commands
                .iter()
                .map(|cmd| self.redactor.redact_str(cmd))
                .collect(),
            verify_commands: mount
                .verify_commands
                .iter()
                .map(|cmd| self.redactor.redact_str(cmd))
                .collect(),
        };
        db.execute(
            "INSERT INTO project_mounts
             (mount_id, project_id, node_id, role, local_path, strategy_kind, strategy_json,
              last_hlc_key, deleted, label)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, NULLIF(?9, ''))
             ON CONFLICT (mount_id) DO UPDATE SET
                label = CASE WHEN ?9 IS NULL AND deleted = 0 THEN label ELSE excluded.label END,
                project_id = excluded.project_id,
                node_id = excluded.node_id,
                role = excluded.role,
                local_path = excluded.local_path,
                strategy_kind = excluded.strategy_kind,
                strategy_json = excluded.strategy_json,
                last_hlc_key = excluded.last_hlc_key,
                deleted = 0",
            params![
                mount.mount_id.0,
                mount.project_id.0,
                mount.node_id.0,
                label(mount.role)?,
                mount.local_path,
                label(mount.strategy_kind)?,
                serde_json::to_string(&strategy)?,
                mount.last_hlc_key,
                mount.label.as_deref().map(str::trim),
            ],
        )?;
        Ok(())
    }

    pub fn get_mount(&self, id: &MountId) -> Result<Option<ProjectMount>> {
        self.db()?
            .prepare(&format!("{MOUNTS} AND mount_id = ?1"))?
            .query_and_then([&id.0], mount_row)?
            .next()
            .transpose()
    }

    pub fn list_mounts(&self, project_id: Option<&ProjectId>) -> Result<Vec<ProjectMount>> {
        let filter = if project_id.is_some() {
            "AND project_id = ?1"
        } else {
            ""
        };
        self.db()?
            .prepare(&format!("{MOUNTS} {filter} ORDER BY mount_id ASC"))?
            .query_and_then(
                rusqlite::params_from_iter(project_id.map(|id| &id.0)),
                mount_row,
            )?
            .collect()
    }

    pub fn delete_mount(&self, id: &MountId) -> Result<bool> {
        Ok(self.db()?.execute(
            "UPDATE project_mounts SET deleted = 1 WHERE mount_id = ?1 AND deleted = 0",
            [&id.0],
        )? != 0)
    }

    pub fn get_mount_lease(&self, mount_id: &MountId) -> Result<Option<MountLease>> {
        self.db()?
            .query_row(
                &format!("{LEASES} WHERE mount_id = ?1"),
                [&mount_id.0],
                |row| Ok(lease_row(row)),
            )
            .optional()?
            .transpose()
    }

    pub fn list_mount_leases(&self) -> Result<Vec<MountLease>> {
        self.db()?
            .prepare(&format!("{LEASES} ORDER BY mount_id ASC"))?
            .query_and_then([], lease_row)?
            .collect()
    }
}
