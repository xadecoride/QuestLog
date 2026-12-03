CREATE TABLE character_stats (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 32 AND key NOT GLOB '*[^a-z0-9_]*' AND substr(key,1,1) GLOB '[a-z]'),
    title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 300), icon TEXT NOT NULL, color TEXT NOT NULL,
    xp_total INTEGER NOT NULL DEFAULT 0 CHECK(xp_total BETWEEN 0 AND 9007199254740991),
    sort_key TEXT NOT NULL CHECK(length(sort_key) BETWEEN 1 AND 128),
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,key)
) STRICT;
CREATE INDEX character_stats_order ON character_stats(workspace_id,sort_key,id);
CREATE INDEX character_stats_updated ON character_stats(workspace_id,updated_at);

-- The runner disables FK on its private connection before BEGIN, and checks
-- the complete graph before commit. Never edit a released CHECK in place.
CREATE TABLE _questlog_v4_projects (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 300), description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 20000),
    color TEXT NOT NULL, icon TEXT NOT NULL, sort_key TEXT NOT NULL CHECK(length(sort_key) BETWEEN 1 AND 128),
    default_stat_id TEXT, archived_at TEXT,
    PRIMARY KEY(workspace_id,id), FOREIGN KEY(workspace_id,default_stat_id) REFERENCES character_stats(workspace_id,id)
) STRICT;
INSERT INTO _questlog_v4_projects SELECT * FROM projects;
DROP TABLE projects;
ALTER TABLE _questlog_v4_projects RENAME TO projects;
CREATE INDEX projects_order ON projects(workspace_id,sort_key,id);
CREATE INDEX projects_archive ON projects(workspace_id,archived_at);
CREATE INDEX projects_updated ON projects(workspace_id,updated_at);

CREATE TABLE _questlog_v4_tags (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 300), color TEXT NOT NULL,
    default_stat_id TEXT, PRIMARY KEY(workspace_id,id),
    FOREIGN KEY(workspace_id,default_stat_id) REFERENCES character_stats(workspace_id,id)
) STRICT;
INSERT INTO _questlog_v4_tags SELECT * FROM tags;
DROP TABLE tags;
ALTER TABLE _questlog_v4_tags RENAME TO tags;
CREATE INDEX tags_title ON tags(workspace_id,title);
CREATE INDEX tags_updated ON tags(workspace_id,updated_at);

CREATE TABLE _questlog_v4_tasks (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    project_id TEXT, section_id TEXT, parent_task_id TEXT,
    title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 300), description_md TEXT NOT NULL DEFAULT '' CHECK(length(description_md) <= 20000),
    status TEXT NOT NULL CHECK(status IN ('open','completed','cancelled')),
    priority TEXT NOT NULL CHECK(priority IN ('low','medium','high','critical')),
    difficulty TEXT NOT NULL CHECK(difficulty IN ('trivial','easy','medium','hard','epic')),
    stat_id TEXT, sort_key TEXT NOT NULL CHECK(length(sort_key) BETWEEN 1 AND 128),
    scheduled_date TEXT, due_date TEXT, due_at TEXT, timezone TEXT NOT NULL, completed_at TEXT,
    recurrence TEXT CHECK(recurrence IS NULL), reward_mode TEXT NOT NULL CHECK(reward_mode IN ('normal','none')),
    PRIMARY KEY(workspace_id,id),
    CHECK(section_id IS NULL OR project_id IS NOT NULL), CHECK(parent_task_id IS NULL OR parent_task_id != id),
    CHECK(due_date IS NULL OR due_at IS NULL), CHECK((status = 'completed') = (completed_at IS NOT NULL)),
    FOREIGN KEY(workspace_id,project_id) REFERENCES projects(workspace_id,id),
    FOREIGN KEY(workspace_id,project_id,section_id) REFERENCES sections(workspace_id,project_id,id),
    FOREIGN KEY(workspace_id,parent_task_id) REFERENCES tasks(workspace_id,id),
    FOREIGN KEY(workspace_id,stat_id) REFERENCES character_stats(workspace_id,id)
) STRICT;
INSERT INTO _questlog_v4_tasks SELECT * FROM tasks;
DROP TABLE tasks;
ALTER TABLE _questlog_v4_tasks RENAME TO tasks;
CREATE INDEX tasks_project ON tasks(workspace_id,project_id,status);
CREATE INDEX tasks_section ON tasks(workspace_id,section_id);
CREATE INDEX tasks_parent_order ON tasks(workspace_id,parent_task_id,sort_key,id);
CREATE INDEX tasks_scheduled ON tasks(workspace_id,status,scheduled_date);
CREATE INDEX tasks_deadline ON tasks(workspace_id,due_date,due_at);
CREATE INDEX tasks_updated ON tasks(workspace_id,updated_at);

CREATE TABLE _questlog_v4_completions (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    subject_type TEXT NOT NULL CHECK(subject_type = 'task'), subject_key TEXT NOT NULL,
    completed_at TEXT NOT NULL, difficulty_snapshot TEXT NOT NULL CHECK(difficulty_snapshot IN ('trivial','easy','medium','hard','epic')),
    priority_snapshot TEXT NOT NULL CHECK(priority_snapshot IN ('low','medium','high','critical')),
    effective_deadline_snapshot TEXT NOT NULL CHECK(json_valid(effective_deadline_snapshot)),
    stat_id_snapshot TEXT, formula_version TEXT NOT NULL CHECK(formula_version = 'rpg-v1'),
    command_id TEXT NOT NULL, created_at TEXT NOT NULL, sync_version INTEGER NOT NULL CHECK(sync_version > 0),
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,subject_type,subject_key),
    FOREIGN KEY(workspace_id,subject_key) REFERENCES tasks(workspace_id,id),
    FOREIGN KEY(workspace_id,stat_id_snapshot) REFERENCES character_stats(workspace_id,id)
) STRICT;
INSERT INTO _questlog_v4_completions SELECT * FROM activity_completions;
DROP TABLE activity_completions;
ALTER TABLE _questlog_v4_completions RENAME TO activity_completions;
CREATE INDEX completions_history ON activity_completions(workspace_id,completed_at,id);
CREATE TRIGGER completions_no_update BEFORE UPDATE ON activity_completions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_HISTORY'); END;
CREATE TRIGGER completions_no_delete BEFORE DELETE ON activity_completions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_HISTORY'); END;

CREATE TABLE _questlog_v4_ledger (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL, award_key TEXT NOT NULL,
    event_type TEXT NOT NULL CHECK(event_type = 'completion'), source_id TEXT NOT NULL,
    xp_delta INTEGER NOT NULL CHECK(xp_delta BETWEEN 0 AND 9007199254740991),
    gold_delta INTEGER NOT NULL CHECK(gold_delta BETWEEN 0 AND 9007199254740991),
    stat_id TEXT, stat_xp_delta INTEGER NOT NULL CHECK(stat_xp_delta BETWEEN 0 AND 9007199254740991),
    formula_version TEXT NOT NULL CHECK(formula_version = 'rpg-v1'), calculation_snapshot TEXT NOT NULL CHECK(json_valid(calculation_snapshot)),
    created_at TEXT NOT NULL, sync_version INTEGER NOT NULL CHECK(sync_version > 0),
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,award_key), UNIQUE(workspace_id,source_id),
    CHECK((stat_id IS NULL AND stat_xp_delta = 0) OR (stat_id IS NOT NULL AND stat_xp_delta = xp_delta)),
    FOREIGN KEY(workspace_id,source_id) REFERENCES activity_completions(workspace_id,id),
    FOREIGN KEY(workspace_id,stat_id) REFERENCES character_stats(workspace_id,id)
) STRICT;
INSERT INTO _questlog_v4_ledger SELECT * FROM economy_ledger;
DROP TABLE economy_ledger;
ALTER TABLE _questlog_v4_ledger RENAME TO economy_ledger;
CREATE INDEX ledger_history ON economy_ledger(workspace_id,created_at,id);
CREATE INDEX ledger_stat ON economy_ledger(workspace_id,stat_id);
CREATE TRIGGER ledger_no_update BEFORE UPDATE ON economy_ledger BEGIN SELECT RAISE(ABORT,'IMMUTABLE_LEDGER'); END;
CREATE TRIGGER ledger_no_delete BEFORE DELETE ON economy_ledger BEGIN SELECT RAISE(ABORT,'IMMUTABLE_LEDGER'); END;
