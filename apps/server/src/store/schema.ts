export const MIGRATIONS: Array<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE source_events (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        event_json TEXT NOT NULL,
        received_at TEXT NOT NULL,
        task_id TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        source_event_id TEXT NOT NULL UNIQUE REFERENCES source_events(id),
        project_id TEXT NOT NULL,
        request_text TEXT NOT NULL,
        state TEXT NOT NULL,
        proposal_json TEXT,
        contract_hash TEXT,
        approval_hash TEXT,
        base_commit TEXT,
        workspace_path TEXT,
        active_assignment_id TEXT,
        failure_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX tasks_state_idx ON tasks(state);
      CREATE TABLE task_contracts (
        ticket_id TEXT PRIMARY KEY REFERENCES tasks(id),
        contract_hash TEXT NOT NULL,
        contract_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE mandates (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        contract_hash TEXT NOT NULL,
        approval_hash TEXT NOT NULL UNIQUE,
        mandate_json TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE assignments (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        mandate_id TEXT NOT NULL REFERENCES mandates(id),
        lease_generation INTEGER NOT NULL,
        state TEXT NOT NULL,
        session_path TEXT,
        session_cursor TEXT,
        workspace_digest TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX one_active_assignment_per_ticket ON assignments(ticket_id)
        WHERE state IN ('PREPARING','RUNNING','WAITING_USER','VERIFYING');
      CREATE UNIQUE INDEX one_worker_slot ON assignments((1))
        WHERE state IN ('PREPARING','RUNNING','WAITING_USER','VERIFYING');
      CREATE TABLE task_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        type TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        data_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX task_events_ticket_idx ON task_events(ticket_id, seq);
      CREATE TABLE pending_actions (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        assignment_id TEXT NOT NULL REFERENCES assignments(id),
        lease_generation INTEGER NOT NULL,
        approval_hash TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        reason TEXT NOT NULL,
        summary TEXT NOT NULL,
        state TEXT NOT NULL,
        decided_by TEXT,
        decided_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE budget_segments (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        assignment_id TEXT NOT NULL REFERENCES assignments(id),
        started_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL,
        ended_at TEXT,
        end_reason TEXT
      );
      CREATE INDEX budget_open_idx ON budget_segments(ticket_id, ended_at);
      CREATE TABLE usage_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT NOT NULL,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        mandate_id TEXT REFERENCES mandates(id),
        assignment_id TEXT,
        request_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        input INTEGER NOT NULL,
        output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL,
        cache_write INTEGER NOT NULL,
        total INTEGER NOT NULL,
        simulated INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(role, ticket_id, request_id, attempt)
      );
      CREATE TABLE usage_reservations (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        mandate_id TEXT REFERENCES mandates(id),
        role TEXT NOT NULL,
        amount INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE evidence (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        final_head TEXT,
        final_tree TEXT,
        check_run_id TEXT,
        valid INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE review_reports (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        final_head TEXT NOT NULL,
        final_tree TEXT NOT NULL,
        report_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE leases (
        name TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE settings_versions (
        id TEXT PRIMARY KEY,
        policy_version TEXT NOT NULL,
        settings_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      DROP INDEX one_worker_slot;
      CREATE UNIQUE INDEX one_worker_slot ON assignments((1))
        WHERE state IN ('PREPARING','RUNNING','WAITING_USER','VERIFYING','REVIEWING');
      CREATE TABLE control_operations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        assignment_id TEXT,
        lease_generation INTEGER,
        state TEXT NOT NULL,
        response_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX control_operations_ticket_idx ON control_operations(ticket_id, created_at);
      CREATE TABLE check_runs (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        assignment_id TEXT NOT NULL REFERENCES assignments(id),
        final_head TEXT NOT NULL,
        final_tree TEXT NOT NULL,
        command_id TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        log_path TEXT NOT NULL,
        log_sha256 TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT NOT NULL
      );
      CREATE INDEX check_runs_ticket_idx ON check_runs(ticket_id, final_head);
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE repair_attempts (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        assignment_id TEXT NOT NULL REFERENCES assignments(id),
        round INTEGER NOT NULL,
        final_head TEXT NOT NULL,
        failure_signature TEXT NOT NULL,
        progress_digest TEXT NOT NULL,
        failure_summary TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(ticket_id, round)
      );
      CREATE INDEX repair_attempts_ticket_idx ON repair_attempts(ticket_id, round);
      ALTER TABLE review_reports ADD COLUMN valid INTEGER NOT NULL DEFAULT 1;
    `,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE control_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO control_meta(key, value, updated_at) VALUES
        ('protocol_version', '0.2', datetime('now')),
        ('schema_version', '0.2', datetime('now')),
        ('system_budget_configured', '1', datetime('now'));

      CREATE TABLE feature_flags (
        name TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO feature_flags(name, enabled, updated_at) VALUES
        ('persistentRouter', 1, datetime('now')),
        ('mailbox', 1, datetime('now')),
        ('outboxSkeleton', 1, datetime('now')),
        ('dynamicSubagents', 0, datetime('now')),
        ('multiWorker', 0, datetime('now')),
        ('externalSources', 0, datetime('now')),
        ('hindsight', 0, datetime('now')),
        ('watchdog', 0, datetime('now')),
        ('remoteDaemon', 0, datetime('now'));

      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        external_key TEXT NOT NULL,
        project_id TEXT NOT NULL,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        title TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source_kind, source_instance_id, external_key)
      );
      CREATE INDEX threads_ticket_idx ON threads(ticket_id);

      CREATE TABLE triggers (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        source_event_id TEXT NOT NULL UNIQUE REFERENCES source_events(id),
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        dedup_key TEXT NOT NULL UNIQUE,
        priority INTEGER NOT NULL,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX triggers_queue_idx ON triggers(state, priority DESC, created_at);
      CREATE INDEX triggers_thread_idx ON triggers(thread_id, created_at);

      CREATE TABLE subscriptions (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        active INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(thread_id)
      );

      CREATE TABLE inputs (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        thread_id TEXT NOT NULL REFERENCES threads(id),
        trigger_id TEXT NOT NULL UNIQUE REFERENCES triggers(id),
        dedup_key TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL,
        priority INTEGER NOT NULL,
        state TEXT NOT NULL,
        delivery_attempt INTEGER NOT NULL DEFAULT 0,
        delivery_operation_id TEXT,
        delivery_assignment_id TEXT,
        delivered_at TEXT,
        observed_at TEXT,
        acted_at TEXT,
        disposition_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX inputs_ticket_idx ON inputs(ticket_id, state, priority DESC, created_at);

      CREATE TABLE router_sessions (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        cursor INTEGER NOT NULL,
        summary_version INTEGER NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO router_sessions(id, state, cursor, summary_version, summary, created_at, updated_at)
        VALUES ('router-main', 'ACTIVE', 0, 0, '', datetime('now'), datetime('now'));

      CREATE TABLE router_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES router_sessions(id),
        sequence INTEGER NOT NULL,
        role TEXT NOT NULL,
        content_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(session_id, sequence)
      );

      CREATE TABLE router_checkpoints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES router_sessions(id),
        sequence INTEGER NOT NULL,
        cursor INTEGER NOT NULL,
        summary TEXT NOT NULL,
        summary_version INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(session_id, sequence)
      );

      CREATE TABLE outbox_messages (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        input_id TEXT REFERENCES inputs(id),
        action_kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL,
        approval_hash TEXT,
        approved_by TEXT,
        approved_at TEXT,
        expires_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        receipt_json TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX outbox_state_idx ON outbox_messages(state, created_at);

      CREATE TABLE system_usage_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL,
        request_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        input INTEGER NOT NULL,
        output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL,
        cache_write INTEGER NOT NULL,
        total INTEGER NOT NULL,
        simulated INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(category, request_id, attempt)
      );
      CREATE INDEX system_usage_created_idx ON system_usage_records(created_at);

      CREATE TABLE system_usage_reservations (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        amount INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE system_budget_settings (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        settings_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO system_budget_settings(singleton, settings_json, updated_at)
        VALUES (1, '{"dailyLimit":100000,"weeklyLimit":500000,"backpressureLimit":10000,"batchSize":20}', datetime('now'));

      ALTER TABLE review_reports ADD COLUMN schema_version TEXT NOT NULL DEFAULT '0.1';
      ALTER TABLE evidence ADD COLUMN schema_version TEXT NOT NULL DEFAULT '0.1';

      INSERT INTO threads(id, source_kind, source_instance_id, external_key, project_id, ticket_id, title, state, created_at, updated_at)
      SELECT
        'TH-' || e.id,
        COALESCE(json_extract(e.event_json, '$.sourceKind'), 'local_panel'),
        COALESCE(json_extract(e.event_json, '$.sourceInstanceId'), t.project_id),
        e.id,
        t.project_id,
        t.id,
        substr(t.request_text, 1, 200),
        CASE WHEN t.state IN ('DELIVERED','FAILED','CANCELLED') THEN 'CLOSED' ELSE 'ACTIVE' END,
        t.created_at,
        t.updated_at
      FROM source_events e
      JOIN tasks t ON t.source_event_id = e.id;

      INSERT INTO triggers(id, thread_id, source_event_id, ticket_id, dedup_key, priority, state, attempts, error, created_at, updated_at)
      SELECT
        'TR-' || e.id,
        'TH-' || e.id,
        e.id,
        t.id,
        COALESCE(json_extract(e.event_json, '$.sourceKind'), 'local_panel') || ':' ||
          COALESCE(json_extract(e.event_json, '$.sourceInstanceId'), t.project_id) || ':' || e.id,
        CASE WHEN t.state = 'DRAFT' AND t.proposal_json IS NULL THEN 100 ELSE 50 END,
        CASE WHEN t.state = 'DRAFT' AND t.proposal_json IS NULL THEN 'QUEUED' ELSE 'ROUTED' END,
        0,
        NULL,
        e.received_at,
        t.updated_at
      FROM source_events e
      JOIN tasks t ON t.source_event_id = e.id;

      INSERT INTO subscriptions(id, thread_id, ticket_id, active, created_at)
      SELECT
        'SUB-' || e.id,
        'TH-' || e.id,
        t.id,
        CASE WHEN t.state IN ('DELIVERED','FAILED','CANCELLED') THEN 0 ELSE 1 END,
        t.created_at
      FROM source_events e
      JOIN tasks t ON t.source_event_id = e.id;

      INSERT INTO inputs(id, ticket_id, thread_id, trigger_id, dedup_key, body, priority, state,
        delivery_attempt, delivery_operation_id, delivery_assignment_id, delivered_at, observed_at, acted_at, disposition_reason, created_at, updated_at)
      SELECT
        'IN-' || e.id,
        t.id,
        'TH-' || e.id,
        'TR-' || e.id,
        'input:' || COALESCE(json_extract(e.event_json, '$.sourceKind'), 'local_panel') || ':' ||
          COALESCE(json_extract(e.event_json, '$.sourceInstanceId'), t.project_id) || ':' || e.id,
        t.request_text,
        CASE WHEN t.state = 'DRAFT' AND t.proposal_json IS NULL THEN 100 ELSE 50 END,
        CASE WHEN t.state = 'DRAFT' AND t.proposal_json IS NULL THEN 'ASSIGNED' ELSE 'ACTED' END,
        0,
        NULL,
        NULL,
        CASE WHEN t.state = 'DRAFT' AND t.proposal_json IS NULL THEN NULL ELSE t.updated_at END,
        CASE WHEN t.state = 'DRAFT' AND t.proposal_json IS NULL THEN NULL ELSE t.updated_at END,
        CASE WHEN t.state = 'DRAFT' AND t.proposal_json IS NULL THEN NULL ELSE t.updated_at END,
        CASE WHEN t.state = 'DRAFT' AND t.proposal_json IS NULL THEN NULL ELSE 'migration_backfill' END,
        e.received_at,
        t.updated_at
      FROM source_events e
      JOIN tasks t ON t.source_event_id = e.id;
    `,
  },
  {
    version: 5,
    sql: `
      DROP INDEX IF EXISTS one_worker_slot;
      ALTER TABLE assignments ADD COLUMN worker_slot TEXT;
      ALTER TABLE usage_records ADD COLUMN agent_node_id TEXT;

      CREATE UNIQUE INDEX one_active_assignment_per_worker_slot
        ON assignments(worker_slot)
        WHERE worker_slot IS NOT NULL
          AND state IN ('PREPARING','RUNNING','WAITING_USER','VERIFYING','REVIEWING');

      CREATE TABLE agent_nodes (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        parent_agent_id TEXT REFERENCES agent_nodes(id),
        parent_assignment_id TEXT NOT NULL REFERENCES assignments(id),
        worker_slot TEXT NOT NULL,
        agent_mode TEXT NOT NULL,
        depth INTEGER NOT NULL,
        lease_generation INTEGER NOT NULL,
        goal TEXT NOT NULL,
        state TEXT NOT NULL,
        allowed_roots_json TEXT NOT NULL,
        session_path TEXT,
        session_cursor TEXT,
        workspace_path TEXT,
        workspace_digest TEXT,
        baseline_head TEXT,
        report_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (depth >= 0 AND depth <= 2),
        CHECK (agent_mode IN ('read_only','write'))
      );
      CREATE INDEX agent_nodes_ticket_idx ON agent_nodes(ticket_id, created_at);
      CREATE INDEX agent_nodes_parent_idx ON agent_nodes(parent_agent_id, state);
      CREATE UNIQUE INDEX one_active_agent_per_worker_slot
        ON agent_nodes(worker_slot)
        WHERE state IN ('STARTING','RUNNING','WAITING_CHILD','INTERRUPTED');

      CREATE TABLE background_jobs (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        agent_node_id TEXT NOT NULL REFERENCES agent_nodes(id),
        assignment_id TEXT NOT NULL REFERENCES assignments(id),
        worker_slot TEXT NOT NULL,
        command_id TEXT NOT NULL,
        command_digest TEXT NOT NULL,
        state TEXT NOT NULL,
        pid INTEGER,
        log_path TEXT NOT NULL,
        log_sha256 TEXT,
        timeout_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        exit_code INTEGER,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX background_jobs_ticket_idx ON background_jobs(ticket_id, state, created_at);
      CREATE INDEX background_jobs_agent_idx ON background_jobs(agent_node_id, created_at);
      CREATE UNIQUE INDEX one_active_job_per_worker_slot
        ON background_jobs(worker_slot)
        WHERE state IN ('QUEUED','RUNNING');
    `,
  },
  {
    version: 6,
    sql: `
      DROP INDEX IF EXISTS one_active_agent_per_worker_slot;
      CREATE UNIQUE INDEX one_active_agent_per_worker_slot
        ON agent_nodes(worker_slot)
        WHERE state IN ('STARTING','RUNNING','WAITING_CHILD','INTERRUPTED');
    `,
  },
  {
    version: 7,
    sql: `
      DROP INDEX IF EXISTS one_active_agent_per_worker_slot;
      CREATE UNIQUE INDEX one_active_agent_per_worker_slot
        ON agent_nodes(worker_slot)
        WHERE state IN ('STARTING','RUNNING','WAITING_CHILD','INTERRUPTED');
    `,
  },
  {
    version: 8,
    sql: `
      ALTER TABLE agent_nodes ADD COLUMN executor TEXT NOT NULL DEFAULT 'pi';
      ALTER TABLE agent_nodes ADD COLUMN profile_id TEXT;
      ALTER TABLE agent_nodes ADD COLUMN profile_json TEXT;

      INSERT OR IGNORE INTO feature_flags(name, enabled, updated_at) VALUES
        ('heterogeneousExecutors', 0, datetime('now')),
        ('codexExecutor', 0, datetime('now')),
        ('claudeExecutor', 0, datetime('now')),
        ('opencodeExecutor', 0, datetime('now')),
        ('teamOrchestrator', 0, datetime('now'));

      CREATE INDEX agent_nodes_executor_idx ON agent_nodes(executor, profile_id, created_at);
    `,
  },
  {
    version: 9,
    sql: `
      ALTER TABLE agent_nodes ADD COLUMN agent_role TEXT NOT NULL DEFAULT 'standard';
      ALTER TABLE agent_nodes ADD COLUMN self_capabilities_json TEXT;
      ALTER TABLE agent_nodes ADD COLUMN delegation_capabilities_json TEXT;
      ALTER TABLE agent_nodes ADD COLUMN capability_hash TEXT;

      CREATE TABLE team_plans (
        id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        assignment_id TEXT NOT NULL REFERENCES assignments(id),
        root_agent_id TEXT NOT NULL REFERENCES agent_nodes(id),
        mandate_id TEXT NOT NULL REFERENCES mandates(id),
        version INTEGER NOT NULL,
        goal TEXT NOT NULL,
        state TEXT NOT NULL,
        repair_round INTEGER NOT NULL DEFAULT 0,
        max_repair_rounds INTEGER NOT NULL,
        plan_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(assignment_id, version)
      );
      CREATE UNIQUE INDEX one_active_team_plan_per_assignment
        ON team_plans(assignment_id)
        WHERE state='ACTIVE';
      CREATE INDEX team_plans_ticket_idx ON team_plans(ticket_id, created_at);

      CREATE TABLE team_steps (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES team_plans(id),
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        ordinal INTEGER NOT NULL,
        step_key TEXT NOT NULL,
        name TEXT NOT NULL,
        goal TEXT NOT NULL,
        executor TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        profile_json TEXT NOT NULL,
        step_mode TEXT NOT NULL,
        purpose TEXT NOT NULL,
        required INTEGER NOT NULL,
        dependencies_json TEXT NOT NULL,
        acceptance_json TEXT NOT NULL,
        state TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL,
        candidate_digest TEXT,
        agent_node_id TEXT REFERENCES agent_nodes(id),
        result_digest TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(plan_id, step_key)
      );
      CREATE INDEX team_steps_plan_idx ON team_steps(plan_id, ordinal);
      CREATE INDEX team_steps_state_idx ON team_steps(state, updated_at);

      CREATE TABLE executor_runs (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES team_plans(id),
        step_id TEXT NOT NULL REFERENCES team_steps(id),
        attempt INTEGER NOT NULL,
        agent_node_id TEXT NOT NULL REFERENCES agent_nodes(id),
        executor TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        profile_json TEXT NOT NULL,
        state TEXT NOT NULL,
        input_candidate_digest TEXT,
        output_candidate_digest TEXT,
        result_digest TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(step_id, attempt)
      );
      CREATE INDEX executor_runs_plan_idx ON executor_runs(plan_id, created_at);
      CREATE INDEX executor_runs_agent_idx ON executor_runs(agent_node_id);
    `,
  },
  {
    version: 10,
    sql: `
      ALTER TABLE pending_actions ADD COLUMN agent_node_id TEXT REFERENCES agent_nodes(id);
      ALTER TABLE pending_actions ADD COLUMN worker_slot TEXT;
      CREATE INDEX pending_actions_agent_idx ON pending_actions(agent_node_id, created_at);
    `,
  },
  {
    version: 11,
    sql: `
      CREATE TABLE source_inbox_events (
        id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        external_event_id TEXT NOT NULL,
        external_thread_key TEXT NOT NULL,
        event_type TEXT NOT NULL,
        dedup_key TEXT NOT NULL,
        received_at TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_display_name TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        repository_hint TEXT,
        metadata_json TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(source_kind, source_instance_id, dedup_key)
      );
      CREATE INDEX source_inbox_received_idx
        ON source_inbox_events(source_kind, source_instance_id, received_at);
      CREATE INDEX source_inbox_thread_idx
        ON source_inbox_events(source_kind, source_instance_id, external_thread_key, received_at);

      CREATE TABLE source_cursors (
        source_kind TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        cursor_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(source_kind, source_instance_id, stream)
      );

      CREATE TABLE source_runtime_settings (
        source_kind TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        mode TEXT NOT NULL,
        filter_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(source_kind, source_instance_id),
        CHECK (mode IN ('off','observe','auto'))
      );

      CREATE TABLE source_observations (
        id TEXT PRIMARY KEY,
        source_event_id TEXT NOT NULL REFERENCES source_inbox_events(id),
        source_kind TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        event_type TEXT NOT NULL,
        would_accept INTEGER NOT NULL,
        would_create_ticket INTEGER NOT NULL,
        proposed_action TEXT NOT NULL,
        rationale TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(source_event_id),
        CHECK (mode IN ('off','observe'))
      );
      CREATE INDEX source_observations_source_idx
        ON source_observations(source_kind, source_instance_id, created_at);

      CREATE TABLE follow_up_links (
        id TEXT PRIMARY KEY,
        parent_ticket_id TEXT NOT NULL REFERENCES tasks(id),
        follow_up_ticket_id TEXT NOT NULL REFERENCES tasks(id),
        source_kind TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        external_thread_key TEXT NOT NULL,
        external_event_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(source_kind, source_instance_id, external_thread_key),
        UNIQUE(follow_up_ticket_id)
      );
      CREATE INDEX follow_up_links_parent_idx
        ON follow_up_links(parent_ticket_id, created_at);
    `,
  },
  {
    version: 12,
    sql: `
      ALTER TABLE source_observations ADD COLUMN program_decision_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE source_observations ADD COLUMN semantic_decision_json TEXT;
      ALTER TABLE source_observations ADD COLUMN target_project_id TEXT;
      ALTER TABLE source_observations ADD COLUMN target_thread_id TEXT;
      ALTER TABLE source_observations ADD COLUMN target_ticket_id TEXT;

      CREATE TABLE source_evaluation_failures (
        id TEXT PRIMARY KEY,
        source_event_id TEXT NOT NULL REFERENCES source_inbox_events(id),
        source_kind TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        error TEXT NOT NULL,
        created_at TEXT NOT NULL,
        CHECK (stage IN ('program','semantic','persistence'))
      );
      CREATE INDEX source_evaluation_failures_event_idx
        ON source_evaluation_failures(source_event_id, created_at);
      CREATE INDEX source_evaluation_failures_source_idx
        ON source_evaluation_failures(source_kind, source_instance_id, created_at);

    `,
  },
  {
    version: 13,
    sql: `
      ALTER TABLE outbox_messages ADD COLUMN mandate_id TEXT REFERENCES mandates(id);
      ALTER TABLE outbox_messages ADD COLUMN target_kind TEXT;
      ALTER TABLE outbox_messages ADD COLUMN source_kind TEXT;
      ALTER TABLE outbox_messages ADD COLUMN source_instance_id TEXT;
      ALTER TABLE outbox_messages ADD COLUMN external_thread_key TEXT;
      ALTER TABLE outbox_messages ADD COLUMN target_json TEXT;
      ALTER TABLE outbox_messages ADD COLUMN target_digest TEXT;
      ALTER TABLE outbox_messages ADD COLUMN session_key TEXT;
      ALTER TABLE outbox_messages ADD COLUMN sequence INTEGER;
      ALTER TABLE outbox_messages ADD COLUMN reconciliation_key TEXT;
      ALTER TABLE outbox_messages ADD COLUMN exact_approval_hash TEXT;
      ALTER TABLE outbox_messages ADD COLUMN cancelled_by TEXT;
      ALTER TABLE outbox_messages ADD COLUMN cancelled_at TEXT;
      ALTER TABLE outbox_messages ADD COLUMN cancelled_reason TEXT;

      CREATE UNIQUE INDEX outbox_session_sequence_idx
        ON outbox_messages(session_key, sequence)
        WHERE session_key IS NOT NULL AND sequence IS NOT NULL;
      CREATE INDEX outbox_session_state_idx
        ON outbox_messages(session_key, state, sequence);
    `,
  },
  {
    version: 14,
    sql: `
      ALTER TABLE threads ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';

      CREATE TABLE subscriptions_v14 (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id),
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        active INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(thread_id, ticket_id)
      );
      INSERT INTO subscriptions_v14(id, thread_id, ticket_id, active, created_at)
      SELECT id, thread_id, ticket_id, active, created_at FROM subscriptions;
      DROP TABLE subscriptions;
      ALTER TABLE subscriptions_v14 RENAME TO subscriptions;

      CREATE TABLE follow_up_links_v14 (
        id TEXT PRIMARY KEY,
        parent_ticket_id TEXT NOT NULL REFERENCES tasks(id),
        follow_up_ticket_id TEXT NOT NULL REFERENCES tasks(id),
        parent_mandate_id TEXT,
        parent_final_head TEXT,
        parent_final_tree TEXT,
        source_kind TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        external_thread_key TEXT NOT NULL,
        external_event_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(source_kind, source_instance_id, external_event_id),
        UNIQUE(follow_up_ticket_id)
      );
      INSERT INTO follow_up_links_v14(
        id, parent_ticket_id, follow_up_ticket_id, parent_mandate_id,
        parent_final_head, parent_final_tree, source_kind, source_instance_id,
        external_thread_key, external_event_id, created_at
      )
      SELECT
        old.id, old.parent_ticket_id, old.follow_up_ticket_id,
        (SELECT m.id FROM mandates m
          WHERE m.ticket_id=old.parent_ticket_id AND m.revoked_at IS NULL
          ORDER BY m.created_at DESC LIMIT 1),
        (SELECT r.final_head FROM review_reports r
          WHERE r.ticket_id=old.parent_ticket_id AND r.valid=1
          ORDER BY r.created_at DESC LIMIT 1),
        (SELECT r.final_tree FROM review_reports r
          WHERE r.ticket_id=old.parent_ticket_id AND r.valid=1
          ORDER BY r.created_at DESC LIMIT 1),
        old.source_kind, old.source_instance_id, old.external_thread_key,
        old.external_event_id, old.created_at
      FROM follow_up_links old;
      DROP TABLE follow_up_links;
      ALTER TABLE follow_up_links_v14 RENAME TO follow_up_links;
      CREATE INDEX follow_up_links_parent_idx
        ON follow_up_links(parent_ticket_id, created_at);
      CREATE INDEX follow_up_links_thread_idx
        ON follow_up_links(source_kind, source_instance_id, external_thread_key, created_at);

      CREATE TABLE source_actions (
        id TEXT PRIMARY KEY,
        source_event_id TEXT NOT NULL REFERENCES source_inbox_events(id),
        source_kind TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        action TEXT NOT NULL,
        rationale TEXT NOT NULL,
        program_decision_json TEXT NOT NULL,
        semantic_decision_json TEXT,
        target_project_id TEXT,
        target_thread_id TEXT,
        target_ticket_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(source_event_id),
        CHECK (mode IN ('auto')),
        CHECK (action IN ('CREATE_TICKET','CREATE_FOLLOW_UP','DELIVER_FOLLOW_UP','IGNORE','CLARIFY','HOLD'))
      );
      CREATE INDEX source_actions_source_idx
        ON source_actions(source_kind, source_instance_id, created_at);
    `,
  },
  {
    version: 15,
    sql: `
      CREATE TABLE release_approvals (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        required_gate_ids_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        approver TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_by TEXT,
        revoked_at TEXT,
        revoke_reason TEXT,
        approval_digest TEXT NOT NULL UNIQUE,
        CHECK (json_valid(required_gate_ids_json)),
        CHECK (json_valid(evidence_json)),
        CHECK (expires_at IS NULL OR datetime(expires_at) IS NOT NULL),
        CHECK (revoked_at IS NULL OR datetime(revoked_at) IS NOT NULL)
      );
      CREATE INDEX release_approvals_scope_active_idx
        ON release_approvals(scope, revoked_at, expires_at, approved_at DESC);

      CREATE TABLE source_evaluation_failures_v15 (
        id TEXT PRIMARY KEY,
        source_event_id TEXT NOT NULL REFERENCES source_inbox_events(id),
        source_kind TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        error TEXT NOT NULL,
        created_at TEXT NOT NULL,
        CHECK (stage IN ('program', 'semantic', 'persistence', 'release', 'routing'))
      );
      INSERT INTO source_evaluation_failures_v15(
        id, source_event_id, source_kind, source_instance_id, stage, error, created_at
      )
      SELECT id, source_event_id, source_kind, source_instance_id, stage, error, created_at
      FROM source_evaluation_failures;
      DROP TABLE source_evaluation_failures;
      ALTER TABLE source_evaluation_failures_v15 RENAME TO source_evaluation_failures;
      CREATE INDEX source_evaluation_failures_event_idx
        ON source_evaluation_failures(source_event_id, created_at);
      CREATE INDEX source_evaluation_failures_source_idx
        ON source_evaluation_failures(source_kind, source_instance_id, created_at);

      CREATE TABLE follow_up_links_v15 (
        id TEXT PRIMARY KEY,
        parent_ticket_id TEXT NOT NULL REFERENCES tasks(id),
        follow_up_ticket_id TEXT NOT NULL REFERENCES tasks(id),
        parent_mandate_id TEXT,
        parent_final_head TEXT,
        parent_final_tree TEXT,
        source_kind TEXT NOT NULL,
        source_instance_id TEXT NOT NULL,
        external_thread_key TEXT NOT NULL,
        external_event_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(source_kind, source_instance_id, external_event_id)
      );
      INSERT INTO follow_up_links_v15(
        id, parent_ticket_id, follow_up_ticket_id, parent_mandate_id,
        parent_final_head, parent_final_tree, source_kind, source_instance_id,
        external_thread_key, external_event_id, created_at
      )
      SELECT
        id, parent_ticket_id, follow_up_ticket_id, parent_mandate_id,
        parent_final_head, parent_final_tree, source_kind, source_instance_id,
        external_thread_key, external_event_id, created_at
      FROM follow_up_links;
      DROP TABLE follow_up_links;
      ALTER TABLE follow_up_links_v15 RENAME TO follow_up_links;
      CREATE INDEX follow_up_links_parent_idx
        ON follow_up_links(parent_ticket_id, created_at);
      CREATE INDEX follow_up_links_thread_idx
        ON follow_up_links(source_kind, source_instance_id, external_thread_key, created_at);
    `,
  },
  {
    version: 16,
    sql: `
      CREATE TABLE memory_refs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        ticket_id TEXT REFERENCES tasks(id),
        thread_id TEXT REFERENCES threads(id),
        actor TEXT NOT NULL,
        data_category TEXT NOT NULL,
        summary TEXT NOT NULL,
        chain_json TEXT NOT NULL,
        object_digest TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        CHECK (actor IN ('Administrator','Router','Worker','Reviewer','Watchdog')),
        CHECK (data_category IN ('task','evidence','review','incident')),
        CHECK (json_valid(chain_json))
      );
      CREATE INDEX memory_refs_project_idx ON memory_refs(project_id, data_category, created_at DESC);
      CREATE INDEX memory_refs_ticket_idx ON memory_refs(ticket_id, created_at DESC);
      CREATE INDEX memory_refs_thread_idx ON memory_refs(thread_id, created_at DESC);

      CREATE TABLE incidents (
        id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL DEFAULT '0.1',
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        summary TEXT NOT NULL,
        evidence_ref_id TEXT REFERENCES memory_refs(id),
        status TEXT NOT NULL,
        safe_paused INTEGER NOT NULL,
        snapshot_digest TEXT NOT NULL,
        created_at TEXT NOT NULL,
        acknowledged_at TEXT,
        acknowledged_by TEXT,
        UNIQUE(kind, ticket_id, snapshot_digest),
        CHECK (kind IN ('LOOP','STALL','DRIFT','EXCESSIVE_WAIT','ANOMALY')),
        CHECK (severity IN ('low','medium','high')),
        CHECK (status IN ('OPEN','ACKNOWLEDGED','CLOSED')),
        CHECK (safe_paused IN (0,1)),
        CHECK (acknowledged_at IS NULL OR datetime(acknowledged_at) IS NOT NULL)
      );
      CREATE INDEX incidents_ticket_idx ON incidents(ticket_id, created_at DESC);
      CREATE INDEX incidents_open_idx ON incidents(status, severity, created_at DESC);
    `,
  },
  {
    // M4-B (S31): compaction of working memory. Forward-only, version 17. A compaction row is an
    // immutable statement that events up to through_seq were summarised, and next_cursor is where an
    // unsummarised read must resume; the token cost of producing the summary is bound to the same
    // usage request so a retry cannot be counted twice.
    version: 17,
    sql: `
      CREATE TABLE memory_compactions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        ticket_id TEXT NOT NULL REFERENCES tasks(id),
        from_cursor INTEGER NOT NULL,
        through_seq INTEGER NOT NULL,
        next_cursor INTEGER NOT NULL,
        summary TEXT NOT NULL,
        summary_sha256 TEXT NOT NULL,
        source_ref_id TEXT REFERENCES memory_refs(id),
        usage_request_id TEXT NOT NULL,
        usage_attempt INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        model TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        revoked_by TEXT,
        CHECK (from_cursor >= 0 AND through_seq >= from_cursor),
        CHECK (next_cursor = through_seq + 1),
        CHECK (input_tokens >= 0 AND output_tokens >= 0 AND total_tokens = input_tokens + output_tokens),
        CHECK (usage_attempt >= 1),
        CHECK (length(summary_sha256) = 64),
        CHECK (revoked_at IS NULL OR revoked_by IS NOT NULL),
        UNIQUE(ticket_id, through_seq)
      );
      CREATE INDEX memory_compactions_ticket_idx ON memory_compactions(ticket_id, through_seq DESC);
      CREATE INDEX memory_compactions_request_idx ON memory_compactions(usage_request_id, usage_attempt);
    `,
  },
  {
    // Gate S24, one adjudication per AgentNode.
    // Before this, "terminal" was a value in a column and nothing recorded who decided it or on what basis,
    // so two modules could each be right that the node was finished and the record could not say which
    // decision actually stood. The columns make a second attempt observable instead of merely redundant.
    // A non-null basis is enforced in Store.adjudicate(), not by a CHECK constraint: SQLite cannot attach a
    // CHECK to a table by ALTER, and inventing one here would have been a comment that the database does not
    // keep. Rows written before this migration stay NULL rather than being back-filled with an invented basis.
    // Forward-only and additive.
    version: 18,
    sql: `
      ALTER TABLE agent_nodes ADD COLUMN adjudicated_at TEXT;
      ALTER TABLE agent_nodes ADD COLUMN adjudication_basis TEXT;
      CREATE INDEX agent_nodes_ticket_state_idx ON agent_nodes(ticket_id, state);
    `,
  },
  {
    // Cross-Ticket follow-up depth.
    //
    // depth <= 2 on agent_nodes bounds the Agent tree *inside* one Ticket, and says nothing about a chain of
    // Tickets spawning Tickets. Nothing else did either: a Follow-up could be raised from a Follow-up without
    // bound, so a source that kept disagreeing with a human could grow the ledger indefinitely. This column
    // makes the generation count part of the row, so the limit is enforced from stored state rather than from a
    // walk that has to succeed every time.
    //
    // Existing rows default to 0, i.e. treated as roots, which is the only truthful reading: their chain depth
    // was never recorded, and inventing a number would fabricate history. Forward-only and additive.
    version: 19,
    sql: `
      ALTER TABLE tasks ADD COLUMN chain_hops INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    // Durable decision identity must exist before v21's assistant schema.
    version: 20,
    sql: `
      ALTER TABLE pending_actions ADD COLUMN decision_operation_id TEXT;
      ALTER TABLE pending_actions ADD COLUMN decision_remember INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    // Assistant sessions and messages (docs/assistant-entrypoints-proposal.md, section 3.2).
    //
    // Version 21 rather than 20: the Issue #2 fix adds a migration numbered 20.
    // migrate() runs each entry of MIGRATIONS whose version is not yet recorded, so a gap in the numbering is
    // harmless whichever of the two lands first. A session with scope='global' has no project (project_id is
    // NULL); a session with scope='project' names one. Which projects exist is held in the settings file, not
    // in this database, so the session table cannot reference it: the store method that opens a session checks
    // it instead.
    //
    // (assistant_messages.idempotency_key) is nullable and UNIQUE treats NULLs as distinct, so a message without
    // a key never collides with another; two messages that carry the same key in the same session cannot both be
    // inserted, which is what makes re-sending a message safe. Forward-only and additive.
    version: 21,
    sql: `
      CREATE TABLE assistant_sessions (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK (scope IN ('global','project')),
        project_id TEXT,
        actor TEXT NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('ACTIVE','CLOSED')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK ((scope = 'global' AND project_id IS NULL) OR (scope = 'project' AND project_id IS NOT NULL))
      );
      CREATE INDEX assistant_sessions_actor_idx ON assistant_sessions(actor, updated_at);

      CREATE TABLE assistant_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES assistant_sessions(id),
        sequence INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
        kind TEXT NOT NULL CHECK (kind IN ('text','task_created','follow_up','brief','error')),
        content TEXT NOT NULL,
        ticket_id TEXT,
        context_digest TEXT NOT NULL,
        idempotency_key TEXT,
        usage_json TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (session_id, idempotency_key)
      );
      CREATE INDEX assistant_messages_session_idx ON assistant_messages(session_id, sequence);

      INSERT OR IGNORE INTO feature_flags(name, enabled, updated_at) VALUES
        ('assistant', 0, datetime('now'));
    `,
  },
  {
    // Per-project full-access grants and their append-only audit trail. Default closed; the epoch changes on
    // every enable so only assistant Tickets created after that activation can ever be auto-started.
    version: 22,
    sql: `
      CREATE TABLE full_access_grants (
        project_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
        epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
        auto_start_count INTEGER NOT NULL DEFAULT 0 CHECK (auto_start_count >= 0 AND auto_start_count <= 3),
        enabled_by TEXT,
        enabled_at TEXT,
        disabled_by TEXT,
        disabled_at TEXT,
        updated_at TEXT NOT NULL,
        CHECK ((enabled = 1 AND enabled_by IS NOT NULL AND enabled_at IS NOT NULL)
          OR (enabled = 0 AND enabled_by IS NULL AND enabled_at IS NULL))
      );
      CREATE TABLE full_access_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        ticket_id TEXT,
        action TEXT NOT NULL CHECK (action IN ('ENABLED','DISABLED','AUTO_START','AUTO_START_REFUSED')),
        actor TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX full_access_audit_project_idx ON full_access_audit(project_id, seq DESC);
    `,
  },
  {
    // Assistant plans, dependency-ordered steps and their append-only event trail. The orchestrator is off by
    // default (assistantOrchestrator flag) and dispatches each step through the normal Ticket pipeline. A
    // partial unique index keeps one Ticket bound to at most one step, even though ticket_id is nullable.
    version: 23,
    sql: `
      CREATE TABLE assistant_plans (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES assistant_sessions(id),
        project_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ACTIVE','COMPLETED','FAILED','CANCELLED')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX assistant_plans_actor_idx ON assistant_plans(actor, created_at);
      CREATE INDEX assistant_plans_project_idx ON assistant_plans(project_id, status);

      CREATE TABLE assistant_plan_steps (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL REFERENCES assistant_plans(id),
        seq INTEGER NOT NULL,
        step_key TEXT NOT NULL,
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK (purpose IN ('implementation','analysis','verification')),
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK (status IN ('PENDING','READY','AWAITING_APPROVAL','WAITING_CLARIFICATION','RUNNING','SUCCEEDED','FAILED','SKIPPED')),
        ticket_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (plan_id, step_key),
        UNIQUE (plan_id, seq)
      );
      CREATE UNIQUE INDEX assistant_plan_steps_ticket_idx ON assistant_plan_steps(ticket_id) WHERE ticket_id IS NOT NULL;
      CREATE INDEX assistant_plan_steps_plan_idx ON assistant_plan_steps(plan_id, seq);

      CREATE TABLE assistant_plan_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_id TEXT NOT NULL REFERENCES assistant_plans(id),
        step_id TEXT,
        ticket_id TEXT,
        type TEXT NOT NULL,
        actor TEXT NOT NULL,
        detail TEXT NOT NULL,
        data_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX assistant_plan_events_plan_idx ON assistant_plan_events(plan_id, seq);

      INSERT OR IGNORE INTO feature_flags(name, enabled, updated_at) VALUES
        ('assistantOrchestrator', 0, datetime('now'));
    `,
  },
  {
    // The assistant is the Panel's permanent landing report, so both assistant flags default on for every
    // database. The migration runs once: an operator who turns a flag off in Settings keeps it off across
    // restarts. Every route still reads the flag on each request, so turning it off still fails closed.
    version: 24,
    sql: `
      UPDATE feature_flags SET enabled = 1, updated_at = datetime('now')
        WHERE name IN ('assistant', 'assistantOrchestrator');
      INSERT OR IGNORE INTO feature_flags(name, enabled, updated_at) VALUES
        ('assistant', 1, datetime('now')),
        ('assistantOrchestrator', 1, datetime('now'));
    `,
  },
  {
    // P0-012: the work-item ledger (01-ARCHITECTURE.md section 4). Five logical tables added after
    // v24 without touching any earlier migration: one user goal per statistics unit, confirmed
    // revisions, ticket mapping, a unified append-only event sequence, and per-actor read cursors.
    // Times are UTC ISO; IDs and foreign keys are TEXT. No sample data, no cross-project foreign keys.
    version: 25,
    sql: `
      CREATE TABLE work_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        owner_actor TEXT,
        origin_kind TEXT NOT NULL CHECK (origin_kind IN ('assistant_plan','source_event','task','manual')),
        origin_key TEXT NOT NULL,
        title TEXT NOT NULL,
        original_request TEXT,
        source_message_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (project_id, origin_kind, origin_key)
      );
      CREATE INDEX work_items_owner_idx ON work_items(owner_actor, project_id, created_at, id);

      CREATE TABLE work_item_revisions (
        item_id TEXT NOT NULL REFERENCES work_items(id),
        revision INTEGER NOT NULL,
        plan_id TEXT UNIQUE REFERENCES assistant_plans(id),
        goal TEXT NOT NULL,
        acceptance_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        change_reason TEXT,
        PRIMARY KEY (item_id, revision)
      );

      CREATE TABLE work_item_tickets (
        ticket_id TEXT PRIMARY KEY REFERENCES tasks(id),
        item_id TEXT NOT NULL REFERENCES work_items(id),
        revision INTEGER NOT NULL,
        step_id TEXT,
        role TEXT NOT NULL CHECK (role IN ('standalone','step','integration')),
        attempt INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        UNIQUE (item_id, revision, step_id, attempt)
      );
      CREATE INDEX work_item_tickets_item_idx ON work_item_tickets(item_id, revision, step_id, attempt);

      CREATE TABLE work_item_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id TEXT NOT NULL REFERENCES work_items(id),
        revision INTEGER NOT NULL,
        actor TEXT,
        kind TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        payload_json TEXT,
        UNIQUE (source_kind, source_id, kind)
      );
      CREATE INDEX work_item_events_item_idx ON work_item_events(item_id, seq);
      CREATE INDEX work_item_events_actor_idx ON work_item_events(actor, kind, occurred_at, item_id);

      CREATE TABLE work_item_reads (
        actor TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        last_seen_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (actor, scope_key)
      );
    `,
  },
  {
    // P1-003: a recoverable draft for an ambiguous goal plus one unresolved clarification action.
    // The authoritative confirmed revision and step progress stay untouched; a draft is never counted
    // as a new goal, confirmed version or progress. One open draft per session; repeats reuse it.
    version: 26,
    sql: `
      CREATE TABLE goal_drafts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES assistant_sessions(id),
        project_id TEXT,
        actor TEXT NOT NULL,
        original_request TEXT NOT NULL,
        question TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('OPEN','ANSWERED','CANCELLED')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX goal_drafts_open_idx ON goal_drafts(actor, project_id, status);
    `,
  },
  {
    // P1-007: the server-persisted stop confirmation binding a revision, mode and ticket ID set.
    // A client cannot self-report the current set; a changed set requires re-confirmation.
    version: 27,
    sql: `
      CREATE TABLE stop_confirmations (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES work_items(id),
        revision INTEGER NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('stopFurtherDispatch','stopIncludingInFlight')),
        ticket_ids_json TEXT NOT NULL,
        confirm_token TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX stop_confirmations_item_idx ON stop_confirmations(item_id, revision);
    `,
  },
  {
    // P1-010: append-only per-ticket stop receipts. History is never overwritten by a later
    // state; the latest receipt per ticket is derived by ordering, and only still-retryable
    // Tickets (unknown/failed and still in flight) may be retried.
    version: 28,
    sql: `
      CREATE TABLE ticket_stop_receipts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id TEXT NOT NULL,
        item_id TEXT NOT NULL REFERENCES work_items(id),
        revision INTEGER NOT NULL,
        confirmation_id TEXT NOT NULL REFERENCES stop_confirmations(id),
        result TEXT NOT NULL CHECK (result IN ('stopped','processing','failed','unknown')),
        note TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX ticket_stop_receipts_ticket_idx ON ticket_stop_receipts(ticket_id, seq);
      CREATE INDEX ticket_stop_receipts_confirmation_idx ON ticket_stop_receipts(confirmation_id, ticket_id);
    `,
  },
  {
    // P1-013: the frozen candidate set at the start of an overall acceptance. Re-verification
    // reads the same frozen version; the frozen version is never mutated afterwards.
    version: 29,
    sql: `
      CREATE TABLE overall_acceptance_freezes (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES work_items(id),
        revision INTEGER NOT NULL,
        candidate_json TEXT NOT NULL,
        frozen_at TEXT NOT NULL
      );
      CREATE INDEX overall_acceptance_freezes_item_idx ON overall_acceptance_freezes(item_id, revision);
    `,
  },
  {
    // P1-018: a transactional notification outbox. The message is written in the same transaction
    // as the business fact; a rollback removes it with the fact. The unique dedup key makes a
    // repeated fact produce one message. No secret enters the message body.
    version: 30,
    sql: `
      CREATE TABLE notification_outbox (
        id TEXT PRIMARY KEY,
        dedup_key TEXT NOT NULL UNIQUE,
        recipient TEXT NOT NULL,
        channel TEXT NOT NULL CHECK (channel IN ('panel','email','webhook')),
        target_item_id TEXT,
        target_ticket_id TEXT,
        fact_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('QUEUED','SENT','FAILED','UNKNOWN')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX notification_outbox_state_idx ON notification_outbox(state, created_at);
    `,
  },
  {
    // P2-003: one review session per ticket candidate commit. Replaying the same candidate returns
    // the same session; a new finalHead/tree creates a new version and marks the old one stale.
    // No admin cookie or key is stored; the host path is never the cross-system primary key.
    version: 31,
    sql: `
      CREATE TABLE review_sessions (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES work_items(id),
        ticket_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        host_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        final_head TEXT NOT NULL,
        final_tree TEXT,
        candidate_kind TEXT NOT NULL CHECK (candidate_kind IN ('committed','uncommitted')),
        description_version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('current','stale','closed')),
        created_at TEXT NOT NULL,
        UNIQUE (ticket_id, final_head)
      );
      CREATE INDEX review_sessions_item_idx ON review_sessions(item_id, status);
    `,
  },
  {
    // P2-008: idempotent annotation import. The unique dedup key makes a replayed note add no row;
    // an edited body under the same note id is a new version and never overwrites a confirmed one.
    version: 32,
    sql: `
      CREATE TABLE annotation_imports (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        ticket_id TEXT NOT NULL,
        item_id TEXT NOT NULL REFERENCES work_items(id),
        project_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        candidate TEXT NOT NULL,
        file TEXT NOT NULL,
        line_start INTEGER NOT NULL,
        line_end INTEGER NOT NULL,
        body TEXT NOT NULL,
        source TEXT NOT NULL,
        dedup_key TEXT NOT NULL UNIQUE,
        confirmed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX annotation_imports_note_idx ON annotation_imports(note_id, candidate);
    `,
  },
  {
    // P2-010: a feedback draft held for the user's confirmation. The system stores it but never
    // auto-sends it to a Worker; edits preserve the annotation source and version.
    version: 33,
    sql: `
      CREATE TABLE feedback_drafts (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES work_items(id),
        project_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        candidate TEXT NOT NULL,
        entries_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX feedback_drafts_item_idx ON feedback_drafts(item_id, actor);
    `,
  },
  {
    // P2-013: the paired local connector and its short-term, revocable review-description grants.
    // Pi never hands the admin cookie to the connector; a grant binds host/ticket/revision/expiry
    // and the action set, and expires or revokes immediately on change.
    version: 34,
    sql: `
      CREATE TABLE connector_pairs (
        id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        label TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE review_grants (
        id TEXT PRIMARY KEY,
        pair_id TEXT NOT NULL REFERENCES connector_pairs(id),
        project_id TEXT NOT NULL,
        item_id TEXT NOT NULL REFERENCES work_items(id),
        ticket_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        host_id TEXT NOT NULL,
        actions_json TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX review_grants_item_idx ON review_grants(item_id, ticket_id);
    `,
  },
  {
    // The first connector implementation exposed the grant row id as its bearer credential and
    // did not check whether the parent pair had been revoked. Keep the additive migration
    // forward-only: old grants are explicitly revoked, and all new grants carry a hash of a
    // random bearer token rather than a look-up identifier.
    version: 35,
    sql: `
      ALTER TABLE review_grants ADD COLUMN token_hash TEXT;
      UPDATE review_grants SET revoked=1 WHERE token_hash IS NULL;
      CREATE UNIQUE INDEX review_grants_token_hash_idx ON review_grants(token_hash)
        WHERE token_hash IS NOT NULL;
    `,
  },
  {
    // P1-019: dispatch claims are durable leases. A dispatcher can claim a queued message once;
    // an expired lease becomes UNKNOWN instead of being resent after a possible external side
    // effect. FAILED messages can be re-queued explicitly and then claimed by a later pass.
    version: 36,
    sql: `
      ALTER TABLE notification_outbox ADD COLUMN lease_owner TEXT;
      ALTER TABLE notification_outbox ADD COLUMN lease_expires_at TEXT;
      ALTER TABLE notification_outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX notification_outbox_lease_idx ON notification_outbox(state, lease_expires_at, created_at);
    `,
  },
  {
    // P2-008 hardening: keep every imported annotation bound to the exact review session that
    // authorised its candidate, rather than re-deriving provenance from mutable ticket state.
    version: 37,
    sql: `
      ALTER TABLE annotation_imports ADD COLUMN review_session_id TEXT REFERENCES review_sessions(id);
      CREATE INDEX annotation_imports_session_idx ON annotation_imports(review_session_id, ticket_id, candidate);
    `,
  },
  {
    // P2-003/P2-005: an uncommitted candidate has no immutable commit to identify it. Its review
    // session therefore keeps the current HEAD for display in head_commit, while the existing
    // unique final_head key carries the persisted workspace fingerprint. The base tree, fingerprint
    // and complete changed-file list are stored with the session so re-opening it does not depend
    // on re-reading mutable working-tree state.
    version: 38,
    sql: `
      ALTER TABLE review_sessions ADD COLUMN head_commit TEXT;
      ALTER TABLE review_sessions ADD COLUMN base_tree TEXT;
      ALTER TABLE review_sessions ADD COLUMN workspace_fingerprint TEXT;
      ALTER TABLE review_sessions ADD COLUMN files_json TEXT;
      UPDATE review_sessions SET head_commit = final_head WHERE head_commit IS NULL;
    `,
  },
];
