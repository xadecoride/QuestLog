CREATE TABLE workspaces (
    workspace_id TEXT PRIMARY KEY CHECK(length(workspace_id) = 64 AND workspace_id NOT GLOB '*[^0-9a-f]*'),
    auth_hash BLOB NOT NULL CHECK(length(auth_hash) = 32),
    created_at TEXT NOT NULL
) STRICT;

CREATE TABLE projects (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
    id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 300), description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 20000),
    color TEXT NOT NULL, icon TEXT NOT NULL, sort_key TEXT NOT NULL CHECK(length(sort_key) BETWEEN 1 AND 128),
    default_stat_id TEXT CHECK(default_stat_id IS NULL), archived_at TEXT,
    PRIMARY KEY(workspace_id, id)
) STRICT;
CREATE INDEX projects_order ON projects(workspace_id, sort_key, id);
CREATE INDEX projects_archive ON projects(workspace_id, archived_at);
CREATE INDEX projects_updated ON projects(workspace_id, updated_at);

CREATE TABLE sections (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    project_id TEXT NOT NULL, title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 300),
    sort_key TEXT NOT NULL CHECK(length(sort_key) BETWEEN 1 AND 128),
    PRIMARY KEY(workspace_id, id), UNIQUE(workspace_id, project_id, id),
    FOREIGN KEY(workspace_id, project_id) REFERENCES projects(workspace_id, id)
) STRICT;
CREATE INDEX sections_order ON sections(workspace_id, project_id, sort_key, id);
CREATE INDEX sections_updated ON sections(workspace_id, updated_at);

CREATE TABLE tags (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 300), color TEXT NOT NULL,
    default_stat_id TEXT CHECK(default_stat_id IS NULL), PRIMARY KEY(workspace_id, id)
) STRICT;
CREATE INDEX tags_title ON tags(workspace_id, title);
CREATE INDEX tags_updated ON tags(workspace_id, updated_at);

CREATE TABLE tasks (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    project_id TEXT, section_id TEXT, parent_task_id TEXT,
    title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 300), description_md TEXT NOT NULL DEFAULT '' CHECK(length(description_md) <= 20000),
    status TEXT NOT NULL CHECK(status IN ('open','completed','cancelled')),
    priority TEXT NOT NULL CHECK(priority IN ('low','medium','high','critical')),
    difficulty TEXT NOT NULL CHECK(difficulty IN ('trivial','easy','medium','hard','epic')),
    stat_id TEXT CHECK(stat_id IS NULL), sort_key TEXT NOT NULL CHECK(length(sort_key) BETWEEN 1 AND 128),
    scheduled_date TEXT, due_date TEXT, due_at TEXT, timezone TEXT NOT NULL, completed_at TEXT,
    recurrence TEXT CHECK(recurrence IS NULL), reward_mode TEXT NOT NULL CHECK(reward_mode IN ('normal','none')),
    PRIMARY KEY(workspace_id, id),
    CHECK(section_id IS NULL OR project_id IS NOT NULL), CHECK(parent_task_id IS NULL OR parent_task_id != id),
    CHECK(due_date IS NULL OR due_at IS NULL), CHECK((status = 'completed') = (completed_at IS NOT NULL)),
    FOREIGN KEY(workspace_id, project_id) REFERENCES projects(workspace_id, id),
    FOREIGN KEY(workspace_id, project_id, section_id) REFERENCES sections(workspace_id, project_id, id),
    FOREIGN KEY(workspace_id, parent_task_id) REFERENCES tasks(workspace_id, id)
) STRICT;
CREATE INDEX tasks_project ON tasks(workspace_id, project_id, status);
CREATE INDEX tasks_section ON tasks(workspace_id, section_id);
CREATE INDEX tasks_parent_order ON tasks(workspace_id, parent_task_id, sort_key, id);
CREATE INDEX tasks_scheduled ON tasks(workspace_id, status, scheduled_date);
CREATE INDEX tasks_deadline ON tasks(workspace_id, due_date, due_at);
CREATE INDEX tasks_updated ON tasks(workspace_id, updated_at);

-- IS handles Inbox NULL equality; FK alone cannot compare nullable placement.
CREATE TRIGGER tasks_parent_insert BEFORE INSERT ON tasks
WHEN NEW.parent_task_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM tasks WHERE workspace_id = NEW.workspace_id AND id = NEW.parent_task_id AND project_id IS NEW.project_id
) BEGIN SELECT RAISE(ABORT, 'INVALID_PLACEMENT'); END;
CREATE TRIGGER tasks_parent_update BEFORE UPDATE OF workspace_id, project_id, parent_task_id ON tasks
WHEN (NEW.parent_task_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM tasks WHERE workspace_id = NEW.workspace_id AND id = NEW.parent_task_id AND project_id IS NEW.project_id
)) OR EXISTS (
    SELECT 1 FROM tasks WHERE workspace_id = OLD.workspace_id AND parent_task_id = OLD.id AND project_id IS NOT NEW.project_id
) BEGIN SELECT RAISE(ABORT, 'INVALID_PLACEMENT'); END;

CREATE TABLE task_tags (
    workspace_id TEXT NOT NULL, task_id TEXT NOT NULL, tag_id TEXT NOT NULL,
    PRIMARY KEY(workspace_id, task_id, tag_id),
    FOREIGN KEY(workspace_id, task_id) REFERENCES tasks(workspace_id, id),
    FOREIGN KEY(workspace_id, tag_id) REFERENCES tags(workspace_id, id)
) STRICT;
CREATE INDEX task_tags_tag ON task_tags(workspace_id, tag_id);
