CREATE TABLE rewards (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 300),
    description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 2000),
    price_gold INTEGER NOT NULL CHECK(price_gold BETWEEN 1 AND 9007199254740991),
    kind TEXT NOT NULL CHECK(kind IN ('real_world','shield')),
    icon TEXT NOT NULL DEFAULT '' CHECK(length(icon) <= 64),
    sort_key TEXT NOT NULL CHECK(length(sort_key) BETWEEN 1 AND 128),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    PRIMARY KEY(workspace_id,id)
) STRICT;
CREATE INDEX rewards_kind ON rewards(workspace_id,kind,enabled,sort_key);
CREATE INDEX rewards_updated ON rewards(workspace_id,updated_at);

CREATE TABLE inventory_purchases (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    reward_id TEXT NOT NULL,
    reward_title_snapshot TEXT NOT NULL CHECK(length(trim(reward_title_snapshot)) BETWEEN 1 AND 300),
    reward_kind_snapshot TEXT NOT NULL CHECK(reward_kind_snapshot IN ('real_world','shield')),
    unit_price_gold INTEGER NOT NULL CHECK(unit_price_gold BETWEEN 1 AND 9007199254740991),
    quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 100),
    total_price_gold INTEGER NOT NULL CHECK(total_price_gold BETWEEN 1 AND 9007199254740991),
    remaining_quantity INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('completed','rejected')),
    purchased_at TEXT NOT NULL,
    redeemed_at TEXT,
    command_id TEXT NOT NULL,
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,command_id),
    CHECK(remaining_quantity BETWEEN 0 AND quantity),
    CHECK(total_price_gold = unit_price_gold * quantity),
    FOREIGN KEY(workspace_id,reward_id) REFERENCES rewards(workspace_id,id)
) STRICT;
CREATE INDEX purchases_reward ON inventory_purchases(workspace_id,reward_id);
CREATE INDEX purchases_status ON inventory_purchases(workspace_id,status,purchased_at);
CREATE INDEX purchases_time ON inventory_purchases(workspace_id,purchased_at,id);
CREATE TRIGGER purchases_no_delete BEFORE DELETE ON inventory_purchases BEGIN SELECT RAISE(ABORT,'IMMUTABLE_PURCHASE'); END;
-- Confirmed purchase rows are immutable except for one-way shield consumption and
-- a one-time real-world redeem. Both keep every snapshot/pricing field unchanged.
CREATE TRIGGER purchases_guard_update BEFORE UPDATE ON inventory_purchases
WHEN NOT (
    NEW.workspace_id = OLD.workspace_id AND NEW.id = OLD.id AND NEW.created_at = OLD.created_at
    AND NEW.reward_id = OLD.reward_id AND NEW.reward_title_snapshot = OLD.reward_title_snapshot
    AND NEW.reward_kind_snapshot = OLD.reward_kind_snapshot AND NEW.unit_price_gold = OLD.unit_price_gold
    AND NEW.quantity = OLD.quantity AND NEW.total_price_gold = OLD.total_price_gold
    AND NEW.status = OLD.status AND NEW.purchased_at = OLD.purchased_at
    AND NEW.command_id = OLD.command_id AND NEW.deleted_at = OLD.deleted_at
    AND NEW.remaining_quantity BETWEEN 0 AND OLD.remaining_quantity
    AND (NEW.redeemed_at IS OLD.redeemed_at OR (OLD.redeemed_at IS NULL AND NEW.redeemed_at IS NOT NULL))
    AND NEW.sync_version > OLD.sync_version
)
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_PURCHASE'); END;

-- Signed purchase gold requires a ledger rebuild. The completion-source unique
-- index stays; purchases get their own one-ledger-per-purchase partial unique.
CREATE TABLE _questlog_v6_ledger (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL, award_key TEXT NOT NULL,
    event_type TEXT NOT NULL CHECK(event_type IN ('completion','streak_adjustment','purchase','correction')), source_id TEXT NOT NULL,
    xp_delta INTEGER NOT NULL CHECK(xp_delta BETWEEN 0 AND 9007199254740991),
    gold_delta INTEGER NOT NULL CHECK(gold_delta BETWEEN -9007199254740991 AND 9007199254740991),
    stat_id TEXT, stat_xp_delta INTEGER NOT NULL CHECK(stat_xp_delta BETWEEN 0 AND 9007199254740991),
    formula_version TEXT NOT NULL CHECK(formula_version = 'rpg-v1'), calculation_snapshot TEXT NOT NULL CHECK(json_valid(calculation_snapshot)),
    created_at TEXT NOT NULL, sync_version INTEGER NOT NULL CHECK(sync_version > 0),
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,award_key),
    CHECK((stat_id IS NULL AND stat_xp_delta = 0) OR (stat_id IS NOT NULL AND stat_xp_delta = xp_delta)),
    CHECK(event_type IN ('completion','correction') OR (xp_delta = 0 AND stat_id IS NULL AND stat_xp_delta = 0)),
    FOREIGN KEY(workspace_id,stat_id) REFERENCES character_stats(workspace_id,id)
) STRICT;
INSERT INTO _questlog_v6_ledger SELECT * FROM economy_ledger;
DROP TABLE economy_ledger;
ALTER TABLE _questlog_v6_ledger RENAME TO economy_ledger;
CREATE INDEX ledger_history ON economy_ledger(workspace_id,created_at,id);
CREATE INDEX ledger_stat ON economy_ledger(workspace_id,stat_id);
CREATE INDEX ledger_source ON economy_ledger(workspace_id,source_id,event_type,id);
CREATE UNIQUE INDEX ledger_completion_source ON economy_ledger(workspace_id,source_id) WHERE event_type = 'completion';
CREATE UNIQUE INDEX ledger_purchase_source ON economy_ledger(workspace_id,source_id) WHERE event_type = 'purchase';
CREATE TRIGGER ledger_no_update BEFORE UPDATE ON economy_ledger BEGIN SELECT RAISE(ABORT,'IMMUTABLE_LEDGER'); END;
CREATE TRIGGER ledger_no_delete BEFORE DELETE ON economy_ledger BEGIN SELECT RAISE(ABORT,'IMMUTABLE_LEDGER'); END;

-- Frozen habit logs now consume one confirmed shield purchase. Freeze inserts a
-- new immutable log row instead of mutating an accepted completed log.
CREATE TABLE _questlog_v6_habit_logs (
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id), id TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT,
    sync_version INTEGER NOT NULL DEFAULT 0 CHECK(sync_version >= 0), updated_by_device_id TEXT NOT NULL,
    habit_id TEXT NOT NULL, schedule_revision_id TEXT NOT NULL,
    occurrence_key TEXT NOT NULL CHECK(length(occurrence_key) = 19),
    scheduled_local_at TEXT NOT NULL CHECK(scheduled_local_at = occurrence_key),
    status TEXT NOT NULL CHECK(status IN ('completed','frozen')), completed_at TEXT,
    shield_purchase_id TEXT,
    PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,habit_id,schedule_revision_id,occurrence_key),
    CHECK((status = 'completed' AND completed_at IS NOT NULL AND shield_purchase_id IS NULL)
        OR (status = 'frozen' AND completed_at IS NULL AND shield_purchase_id IS NOT NULL)),
    FOREIGN KEY(workspace_id,habit_id) REFERENCES habits(workspace_id,id),
    FOREIGN KEY(workspace_id,schedule_revision_id) REFERENCES schedule_revisions(workspace_id,id),
    FOREIGN KEY(workspace_id,shield_purchase_id) REFERENCES inventory_purchases(workspace_id,id)
) STRICT;
INSERT INTO _questlog_v6_habit_logs SELECT * FROM habit_logs;
DROP TABLE habit_logs;
ALTER TABLE _questlog_v6_habit_logs RENAME TO habit_logs;
CREATE INDEX habit_logs_history ON habit_logs(workspace_id,habit_id,scheduled_local_at,id);
CREATE INDEX habit_logs_shield ON habit_logs(workspace_id,shield_purchase_id);
CREATE TRIGGER habit_logs_no_update BEFORE UPDATE ON habit_logs BEGIN SELECT RAISE(ABORT,'IMMUTABLE_HABIT_LOG'); END;
CREATE TRIGGER habit_logs_no_delete BEFORE DELETE ON habit_logs BEGIN SELECT RAISE(ABORT,'IMMUTABLE_HABIT_LOG'); END;
