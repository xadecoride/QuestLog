CREATE TABLE habits (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    project_id TEXT, title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 300),
    description_md TEXT NOT NULL DEFAULT '' CHECK(length(description_md) <= 20000),
    stat_id TEXT, difficulty TEXT NOT NULL CHECK(difficulty IN ('trivial','easy','medium','hard','epic')),
    recurrence TEXT NOT NULL CHECK(json_valid(recurrence) AND json_type(recurrence) = 'object'),
    active_from TEXT NOT NULL CHECK(length(active_from) = 10), archived_at TEXT,
    shield_enabled INTEGER NOT NULL DEFAULT 0 CHECK(shield_enabled IN (0,1)),
    PRIMARY KEY(workspace_id,id),
    FOREIGN KEY(workspace_id,project_id) REFERENCES projects(workspace_id,id),
    FOREIGN KEY(workspace_id,stat_id) REFERENCES character_stats(workspace_id,id)
) STRICT;
CREATE INDEX habits_project ON habits(workspace_id,project_id);
CREATE INDEX habits_archive ON habits(workspace_id,archived_at);
CREATE INDEX habits_updated ON habits(workspace_id,updated_at);

CREATE TABLE habit_tags (
    workspace_id TEXT NOT NULL, habit_id TEXT NOT NULL, tag_id TEXT NOT NULL,
    PRIMARY KEY(workspace_id,habit_id,tag_id),
    FOREIGN KEY(workspace_id,habit_id) REFERENCES habits(workspace_id,id),
    FOREIGN KEY(workspace_id,tag_id) REFERENCES tags(workspace_id,id)
) STRICT;
CREATE INDEX habit_tags_tag ON habit_tags(workspace_id,tag_id);

CREATE TABLE schedule_revisions (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    owner_type TEXT NOT NULL CHECK(owner_type IN ('task','habit')), owner_id TEXT NOT NULL,
    dtstart_local TEXT NOT NULL CHECK(length(dtstart_local) = 19),
    tzid TEXT NOT NULL CHECK(length(tzid) > 0),
    rrule TEXT NOT NULL CHECK(length(rrule) BETWEEN 1 AND 512 AND rrule NOT GLOB '*[^ -~]*'),
    effective_from TEXT NOT NULL CHECK(length(effective_from) = 19 AND effective_from >= dtstart_local),
    created_at TEXT NOT NULL, sync_version INTEGER NOT NULL CHECK(sync_version > 0),
    PRIMARY KEY(workspace_id,id)
) STRICT;
CREATE INDEX schedule_revisions_owner ON schedule_revisions(workspace_id,owner_type,owner_id,effective_from,id);
CREATE TRIGGER schedule_revisions_no_update BEFORE UPDATE ON schedule_revisions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_SCHEDULE'); END;
CREATE TRIGGER schedule_revisions_no_delete BEFORE DELETE ON schedule_revisions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_SCHEDULE'); END;

-- Recurrence syntax and owner/revision consistency are semantic command checks.
CREATE TABLE _questlog_v5_tasks (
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
    recurrence TEXT CHECK(recurrence IS NULL OR (json_valid(recurrence) AND json_type(recurrence) = 'object')),
    reward_mode TEXT NOT NULL CHECK(reward_mode IN ('normal','none')),
    PRIMARY KEY(workspace_id,id),
    CHECK(section_id IS NULL OR project_id IS NOT NULL), CHECK(parent_task_id IS NULL OR parent_task_id != id),
    CHECK(due_date IS NULL OR due_at IS NULL), CHECK((status = 'completed') = (completed_at IS NOT NULL)),
    FOREIGN KEY(workspace_id,project_id) REFERENCES projects(workspace_id,id),
    FOREIGN KEY(workspace_id,project_id,section_id) REFERENCES sections(workspace_id,project_id,id),
    FOREIGN KEY(workspace_id,parent_task_id) REFERENCES tasks(workspace_id,id),
    FOREIGN KEY(workspace_id,stat_id) REFERENCES character_stats(workspace_id,id)
) STRICT;
INSERT INTO _questlog_v5_tasks SELECT * FROM tasks;
DROP TABLE tasks;
ALTER TABLE _questlog_v5_tasks RENAME TO tasks;
CREATE INDEX tasks_project ON tasks(workspace_id,project_id,status);
CREATE INDEX tasks_section ON tasks(workspace_id,section_id);
CREATE INDEX tasks_parent_order ON tasks(workspace_id,parent_task_id,sort_key,id);
CREATE INDEX tasks_scheduled ON tasks(workspace_id,status,scheduled_date);
CREATE INDEX tasks_deadline ON tasks(workspace_id,due_date,due_at);
CREATE INDEX tasks_updated ON tasks(workspace_id,updated_at);

CREATE TABLE _questlog_v5_completions (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    subject_type TEXT NOT NULL CHECK(subject_type IN ('task','task_occurrence','habit_occurrence')), subject_key TEXT NOT NULL,
    completed_at TEXT NOT NULL, difficulty_snapshot TEXT NOT NULL CHECK(difficulty_snapshot IN ('trivial','easy','medium','hard','epic')),
    priority_snapshot TEXT NOT NULL CHECK(priority_snapshot IN ('low','medium','high','critical')),
    effective_deadline_snapshot TEXT NOT NULL CHECK(json_valid(effective_deadline_snapshot)),
    stat_id_snapshot TEXT, formula_version TEXT NOT NULL CHECK(formula_version = 'rpg-v1'),
    command_id TEXT NOT NULL, created_at TEXT NOT NULL, sync_version INTEGER NOT NULL CHECK(sync_version > 0),
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,subject_type,subject_key),
    FOREIGN KEY(workspace_id,stat_id_snapshot) REFERENCES character_stats(workspace_id,id)
) STRICT;
INSERT INTO _questlog_v5_completions SELECT * FROM activity_completions;
DROP TABLE activity_completions;
ALTER TABLE _questlog_v5_completions RENAME TO activity_completions;
CREATE INDEX completions_history ON activity_completions(workspace_id,completed_at,id);
CREATE TRIGGER completions_no_update BEFORE UPDATE ON activity_completions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_HISTORY'); END;
CREATE TRIGGER completions_no_delete BEFORE DELETE ON activity_completions BEGIN SELECT RAISE(ABORT,'IMMUTABLE_HISTORY'); END;

CREATE TABLE _questlog_v5_ledger (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL, award_key TEXT NOT NULL,
    event_type TEXT NOT NULL CHECK(event_type IN ('completion','streak_adjustment')), source_id TEXT NOT NULL,
    xp_delta INTEGER NOT NULL CHECK(xp_delta BETWEEN 0 AND 9007199254740991),
    gold_delta INTEGER NOT NULL CHECK(gold_delta BETWEEN 0 AND 9007199254740991),
    stat_id TEXT, stat_xp_delta INTEGER NOT NULL CHECK(stat_xp_delta BETWEEN 0 AND 9007199254740991),
    formula_version TEXT NOT NULL CHECK(formula_version = 'rpg-v1'), calculation_snapshot TEXT NOT NULL CHECK(json_valid(calculation_snapshot)),
    created_at TEXT NOT NULL, sync_version INTEGER NOT NULL CHECK(sync_version > 0),
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,award_key),
    CHECK((stat_id IS NULL AND stat_xp_delta = 0) OR (stat_id IS NOT NULL AND stat_xp_delta = xp_delta)),
    CHECK(event_type = 'completion' OR (xp_delta = 0 AND stat_id IS NULL AND stat_xp_delta = 0)),
    FOREIGN KEY(workspace_id,source_id) REFERENCES activity_completions(workspace_id,id),
    FOREIGN KEY(workspace_id,stat_id) REFERENCES character_stats(workspace_id,id)
) STRICT;
INSERT INTO _questlog_v5_ledger SELECT * FROM economy_ledger;
DROP TABLE economy_ledger;
ALTER TABLE _questlog_v5_ledger RENAME TO economy_ledger;
CREATE INDEX ledger_history ON economy_ledger(workspace_id,created_at,id);
CREATE INDEX ledger_stat ON economy_ledger(workspace_id,stat_id);
CREATE INDEX ledger_source ON economy_ledger(workspace_id,source_id,event_type,id);
CREATE UNIQUE INDEX ledger_completion_source ON economy_ledger(workspace_id,source_id) WHERE event_type = 'completion';
CREATE TRIGGER ledger_no_update BEFORE UPDATE ON economy_ledger BEGIN SELECT RAISE(ABORT,'IMMUTABLE_LEDGER'); END;
CREATE TRIGGER ledger_no_delete BEFORE DELETE ON economy_ledger BEGIN SELECT RAISE(ABORT,'IMMUTABLE_LEDGER'); END;

CREATE TABLE task_occurrences (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    task_id TEXT NOT NULL, schedule_revision_id TEXT NOT NULL,
    occurrence_key TEXT NOT NULL CHECK(length(occurrence_key) = 19),
    scheduled_local_at TEXT NOT NULL CHECK(scheduled_local_at = occurrence_key), completed_at TEXT NOT NULL,
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,task_id,schedule_revision_id,occurrence_key),
    FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id),
    FOREIGN KEY(workspace_id,schedule_revision_id) REFERENCES schedule_revisions(workspace_id,id)
) STRICT;
CREATE INDEX task_occurrences_history ON task_occurrences(workspace_id,completed_at,id);
CREATE TRIGGER task_occurrences_no_update BEFORE UPDATE ON task_occurrences BEGIN SELECT RAISE(ABORT,'IMMUTABLE_OCCURRENCE'); END;
CREATE TRIGGER task_occurrences_no_delete BEFORE DELETE ON task_occurrences BEGIN SELECT RAISE(ABORT,'IMMUTABLE_OCCURRENCE'); END;

CREATE TABLE habit_logs (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    habit_id TEXT NOT NULL, schedule_revision_id TEXT NOT NULL,
    occurrence_key TEXT NOT NULL CHECK(length(occurrence_key) = 19),
    scheduled_local_at TEXT NOT NULL CHECK(scheduled_local_at = occurrence_key),
    status TEXT NOT NULL CHECK(status IN ('completed','frozen')), completed_at TEXT,
    shield_purchase_id TEXT CHECK(shield_purchase_id IS NULL),
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,habit_id,schedule_revision_id,occurrence_key),
    CHECK((status = 'completed' AND completed_at IS NOT NULL) OR (status = 'frozen' AND completed_at IS NULL)),
    FOREIGN KEY(workspace_id,habit_id) REFERENCES habits(workspace_id,id),
    FOREIGN KEY(workspace_id,schedule_revision_id) REFERENCES schedule_revisions(workspace_id,id)
) STRICT;
CREATE INDEX habit_logs_history ON habit_logs(workspace_id,habit_id,scheduled_local_at,id);
CREATE TRIGGER habit_logs_no_update BEFORE UPDATE ON habit_logs BEGIN SELECT RAISE(ABORT,'IMMUTABLE_HABIT_LOG'); END;
CREATE TRIGGER habit_logs_no_delete BEFORE DELETE ON habit_logs BEGIN SELECT RAISE(ABORT,'IMMUTABLE_HABIT_LOG'); END;

CREATE TABLE habit_streaks (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    habit_id TEXT NOT NULL, schedule_revision_id TEXT NOT NULL, occurrence_key TEXT NOT NULL,
    subject_key TEXT NOT NULL, successful_count INTEGER NOT NULL CHECK(successful_count >= 0),
    paid_gold INTEGER NOT NULL CHECK(paid_gold BETWEEN 0 AND 9007199254740991),
    calculation_revision INTEGER NOT NULL CHECK(calculation_revision > 0),
    updated_at TEXT NOT NULL, sync_version INTEGER NOT NULL CHECK(sync_version > 0),
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,habit_id,schedule_revision_id,occurrence_key), UNIQUE(workspace_id,subject_key),
    FOREIGN KEY(workspace_id,habit_id) REFERENCES habits(workspace_id,id),
    FOREIGN KEY(workspace_id,schedule_revision_id) REFERENCES schedule_revisions(workspace_id,id),
    FOREIGN KEY(workspace_id,habit_id,schedule_revision_id,occurrence_key) REFERENCES habit_logs(workspace_id,habit_id,schedule_revision_id,occurrence_key)
) STRICT;
