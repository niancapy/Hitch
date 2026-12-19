import { openDatabase } from './db.js'
import { TaskRepo } from './repositories/task-repo.js'
import { RunRepo } from './repositories/run-repo.js'
import { ArtifactRepo } from './repositories/artifact-repo.js'
import { ApprovalRepo } from './repositories/approval-repo.js'
import { EventRepo } from './repositories/event-repo.js'
import { ChatSessionRepo } from './repositories/chat-session-repo.js'
import { KanbanRepo } from './repositories/kanban-repo.js'
export { ChatSessionRepo, KanbanRepo }

export { TaskRepo, RunRepo, ArtifactRepo, ApprovalRepo, EventRepo }
export { startBlackboardMcpServer } from './blackboard-mcp.js'

export function createBlackboard(dbPath: string) {
  const db = openDatabase(dbPath)
  return { chatSessions: new ChatSessionRepo(db), tasks: new TaskRepo(db), runs: new RunRepo(db), artifacts: new ArtifactRepo(db),
    approvals: new ApprovalRepo(db), events: new EventRepo(db), kanban: new KanbanRepo(db), close: () => { db.close() } }
}
export type Blackboard = ReturnType<typeof createBlackboard>
