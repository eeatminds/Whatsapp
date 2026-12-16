/**
 * Schema migrations, applied in order and tracked with PRAGMA user_version.
 * Never edit a migration that has shipped; append a new one instead.
 *
 * Conventions: timestamps are ISO-8601 UTC strings (lexically sortable), JSON lives in TEXT columns,
 * phone numbers are stored as E.164 digits without the leading '+'.
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE contacts (
    id INTEGER PRIMARY KEY,
    phone TEXT NOT NULL UNIQUE,
    name TEXT,
    email TEXT,
    attributes TEXT NOT NULL DEFAULT '{}',
    consent TEXT NOT NULL DEFAULT 'unknown' CHECK (consent IN ('opted_in', 'unknown', 'opted_out')),
    consent_source TEXT,
    consent_at TEXT,
    wa_status TEXT NOT NULL DEFAULT 'unknown' CHECK (wa_status IN ('unknown', 'valid', 'invalid')),
    wa_chat_id TEXT,
    wa_checked_at TEXT,
    wa_check_requested_at TEXT,
    source TEXT,
    last_inbound_at TEXT,
    last_outbound_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX contacts_consent ON contacts (consent);
  CREATE INDEX contacts_wa_chat_id ON contacts (wa_chat_id);
  CREATE INDEX contacts_check_queue ON contacts (wa_check_requested_at) WHERE wa_check_requested_at IS NOT NULL;
  CREATE INDEX contacts_created ON contacts (created_at);

  CREATE TABLE tags (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    color TEXT NOT NULL DEFAULT '#128C7E',
    created_at TEXT NOT NULL
  );

  CREATE TABLE contact_tags (
    contact_id INTEGER NOT NULL REFERENCES contacts (id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (contact_id, tag_id)
  );
  CREATE INDEX contact_tags_tag ON contact_tags (tag_id);

  CREATE TABLE segments (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    rules TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE media (
    id INTEGER PRIMARY KEY,
    filename TEXT NOT NULL,
    mimetype TEXT NOT NULL,
    size INTEGER NOT NULL,
    storage_name TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );

  CREATE TABLE templates (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    media_id INTEGER REFERENCES media (id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE campaigns (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft'
      CHECK (status IN ('draft', 'scheduled', 'running', 'paused', 'completed', 'cancelled')),
    session_id TEXT,
    audience TEXT NOT NULL DEFAULT '{"type":"all"}',
    variants TEXT NOT NULL DEFAULT '[]',
    options TEXT NOT NULL DEFAULT '{}',
    scheduled_at TEXT,
    started_at TEXT,
    completed_at TEXT,
    paused_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX campaigns_status ON campaigns (status);

  CREATE TABLE campaign_recipients (
    id INTEGER PRIMARY KEY,
    campaign_id INTEGER NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
    contact_id INTEGER NOT NULL REFERENCES contacts (id) ON DELETE CASCADE,
    variant TEXT NOT NULL DEFAULT 'A',
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped', 'unknown')),
    token TEXT NOT NULL UNIQUE,
    wa_message_id TEXT,
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    sent_at TEXT,
    delivered_at TEXT,
    read_at TEXT,
    replied_at TEXT,
    clicked_at TEXT,
    opted_out_at TEXT,
    failed_at TEXT,
    UNIQUE (campaign_id, contact_id)
  );
  CREATE INDEX campaign_recipients_status ON campaign_recipients (campaign_id, status);
  CREATE INDEX campaign_recipients_contact ON campaign_recipients (contact_id, sent_at);

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    contact_id INTEGER REFERENCES contacts (id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    wa_message_id TEXT,
    type TEXT NOT NULL DEFAULT 'text',
    body TEXT,
    media_id INTEGER REFERENCES media (id) ON DELETE SET NULL,
    status TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_id INTEGER,
    recipient_id INTEGER REFERENCES campaign_recipients (id) ON DELETE SET NULL,
    seen INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX messages_wa_id ON messages (session_id, wa_message_id) WHERE wa_message_id IS NOT NULL;
  CREATE INDEX messages_contact ON messages (contact_id, created_at);
  CREATE INDEX messages_session_day ON messages (session_id, direction, created_at);
  CREATE INDEX messages_created ON messages (created_at);

  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    contact_id INTEGER REFERENCES contacts (id) ON DELETE CASCADE,
    chat_id TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    media_id INTEGER REFERENCES media (id) ON DELETE SET NULL,
    source_type TEXT NOT NULL,
    source_id INTEGER,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'unknown', 'cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0,
    not_before TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT
  );
  CREATE INDEX outbox_due ON outbox (session_id, status, not_before);

  CREATE TABLE links (
    id INTEGER PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    url TEXT NOT NULL,
    campaign_id INTEGER REFERENCES campaigns (id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  );
  CREATE INDEX links_campaign ON links (campaign_id);

  CREATE TABLE link_clicks (
    id INTEGER PRIMARY KEY,
    link_id INTEGER NOT NULL REFERENCES links (id) ON DELETE CASCADE,
    recipient_id INTEGER REFERENCES campaign_recipients (id) ON DELETE SET NULL,
    user_agent TEXT,
    clicked_at TEXT NOT NULL
  );
  CREATE INDEX link_clicks_link ON link_clicks (link_id);

  CREATE TABLE auto_replies (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    priority INTEGER NOT NULL DEFAULT 100,
    match_type TEXT NOT NULL CHECK (match_type IN ('exact', 'contains', 'starts_with', 'regex', 'any')),
    keywords TEXT NOT NULL DEFAULT '[]',
    reply_body TEXT NOT NULL DEFAULT '',
    reply_media_id INTEGER REFERENCES media (id) ON DELETE SET NULL,
    actions TEXT NOT NULL DEFAULT '{}',
    session_id TEXT,
    cooldown_minutes INTEGER NOT NULL DEFAULT 60,
    hit_count INTEGER NOT NULL DEFAULT 0,
    last_hit_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE auto_reply_hits (
    rule_id INTEGER NOT NULL REFERENCES auto_replies (id) ON DELETE CASCADE,
    contact_id INTEGER NOT NULL REFERENCES contacts (id) ON DELETE CASCADE,
    hit_at TEXT NOT NULL
  );
  CREATE INDEX auto_reply_hits_lookup ON auto_reply_hits (rule_id, contact_id, hit_at);

  CREATE TABLE sequences (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    session_id TEXT,
    trigger TEXT NOT NULL DEFAULT '{"type":"manual"}',
    steps TEXT NOT NULL DEFAULT '[]',
    options TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE sequence_enrollments (
    id INTEGER PRIMARY KEY,
    sequence_id INTEGER NOT NULL REFERENCES sequences (id) ON DELETE CASCADE,
    contact_id INTEGER NOT NULL REFERENCES contacts (id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'sending', 'completed', 'stopped')),
    current_step INTEGER NOT NULL DEFAULT 0,
    next_run_at TEXT,
    stop_reason TEXT,
    enrolled_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (sequence_id, contact_id)
  );
  CREATE INDEX sequence_enrollments_due ON sequence_enrollments (status, next_run_at);
  CREATE INDEX sequence_enrollments_contact ON sequence_enrollments (contact_id);

  CREATE TABLE webhook_receipts (
    idempotency_key TEXT PRIMARY KEY,
    received_at TEXT NOT NULL
  );
  CREATE INDEX webhook_receipts_age ON webhook_receipts (received_at);
  `,
  `
  CREATE TABLE owned_sessions (
    session_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );
  `,
  `
  -- Opt-outs outlive deletion: a deleted contact who had unsubscribed is remembered only as a keyed
  -- hash of the number, so a later import or API call can't quietly re-subscribe them.
  CREATE TABLE suppressed_phones (
    phone_hash TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );
  `,
  `
  -- Numbers connected through Meta's official WhatsApp Cloud API. The id doubles as the session id
  -- used everywhere else (campaigns, messages, outbox). Credentials are encrypted (lib/secret-box).
  CREATE TABLE official_numbers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone_number_id TEXT NOT NULL UNIQUE,
    waba_id TEXT NOT NULL,
    display_phone TEXT,
    verified_name TEXT,
    quality_rating TEXT,
    access_token TEXT NOT NULL,
    app_secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'failed')),
    last_error TEXT,
    webhook_seen_at TEXT,
    checked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- Approved (and pending/rejected) templates, synced from Meta per WhatsApp Business Account.
  CREATE TABLE official_templates (
    id INTEGER PRIMARY KEY,
    waba_id TEXT NOT NULL,
    meta_id TEXT,
    name TEXT NOT NULL,
    language TEXT NOT NULL,
    status TEXT NOT NULL,
    category TEXT,
    components TEXT NOT NULL DEFAULT '[]',
    synced_at TEXT NOT NULL,
    UNIQUE (waba_id, name, language)
  );

  -- Media uploaded to Meta is reusable for 30 days; remember the id instead of re-uploading per message.
  CREATE TABLE official_media (
    number_id TEXT NOT NULL REFERENCES official_numbers (id) ON DELETE CASCADE,
    media_id INTEGER NOT NULL REFERENCES media (id) ON DELETE CASCADE,
    meta_media_id TEXT NOT NULL,
    uploaded_at TEXT NOT NULL,
    PRIMARY KEY (number_id, media_id)
  );
  CREATE INDEX messages_window ON messages (session_id, chat_id, direction, created_at);
  `,
  `
  -- Clean up after WhatsApp system notices (encryption banners, security-code changes, call logs)
  -- were recorded as empty "unknown" messages, and contacts were created from them.
  DELETE FROM messages
   WHERE direction = 'in' AND type IN ('unknown', 'revoked', 'call', 'masked') AND TRIM(COALESCE(body, '')) = '';
  DELETE FROM contacts
   WHERE source = 'inbound' AND consent <> 'opted_out'
     AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = contacts.id)
     AND NOT EXISTS (SELECT 1 FROM contact_tags t WHERE t.contact_id = contacts.id)
     AND NOT EXISTS (SELECT 1 FROM campaign_recipients r WHERE r.contact_id = contacts.id)
     AND NOT EXISTS (SELECT 1 FROM sequence_enrollments e WHERE e.contact_id = contacts.id);
  UPDATE contacts
     SET last_inbound_at = (SELECT MAX(m.created_at) FROM messages m WHERE m.contact_id = contacts.id AND m.direction = 'in');
  `,
  `
  -- Lead sources: private links that Google Sheets, website forms, Wix or Zapier post new leads to.
  CREATE TABLE lead_sources (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'other',
    token TEXT NOT NULL UNIQUE,
    active INTEGER NOT NULL DEFAULT 1,
    actions TEXT NOT NULL DEFAULT '{}',
    thank_you_url TEXT,
    received INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    last_received_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  -- What happened to each submission. Only the resulting contact and an error text are kept, never the raw form data.
  CREATE TABLE lead_events (
    id INTEGER PRIMARY KEY,
    source_id INTEGER NOT NULL REFERENCES lead_sources (id) ON DELETE CASCADE,
    contact_id INTEGER REFERENCES contacts (id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK (status IN ('added', 'updated', 'failed')),
    detail TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX lead_events_source ON lead_events (source_id, id);
  `,
  // 7: lead tracking. One stage and one shared remark per lead, and the lead source that brought it
  // in (for the channel report). Repeat submissions of a known number are logged as 'duplicate'.
  `
  ALTER TABLE contacts ADD COLUMN lead_stage TEXT NOT NULL DEFAULT 'untouched' CHECK (lead_stage IN ('untouched', 'warm', 'cold', 'closed'));
  ALTER TABLE contacts ADD COLUMN lead_stage_at TEXT;
  ALTER TABLE contacts ADD COLUMN lead_remark TEXT;
  ALTER TABLE contacts ADD COLUMN lead_remark_by TEXT;
  ALTER TABLE contacts ADD COLUMN lead_remark_at TEXT;
  ALTER TABLE contacts ADD COLUMN lead_source_id INTEGER REFERENCES lead_sources (id) ON DELETE SET NULL;
  CREATE INDEX contacts_lead_stage ON contacts (lead_stage);
  CREATE INDEX contacts_lead_source ON contacts (lead_source_id);

  UPDATE contacts SET lead_source_id = (
    SELECT e.source_id FROM lead_events e WHERE e.contact_id = contacts.id AND e.status = 'added' ORDER BY e.id LIMIT 1
  ) WHERE source = 'lead-form';

  CREATE TABLE lead_events_new (
    id INTEGER PRIMARY KEY,
    source_id INTEGER NOT NULL REFERENCES lead_sources (id) ON DELETE CASCADE,
    contact_id INTEGER REFERENCES contacts (id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK (status IN ('added', 'updated', 'duplicate', 'failed')),
    detail TEXT,
    created_at TEXT NOT NULL
  );
  INSERT INTO lead_events_new SELECT id, source_id, contact_id, status, detail, created_at FROM lead_events;
  DROP TABLE lead_events;
  ALTER TABLE lead_events_new RENAME TO lead_events;
  CREATE INDEX lead_events_source ON lead_events (source_id, id);
  `,
  // 8: per-source column choices (what each sheet/form column is) and the columns seen so far.
  `
  ALTER TABLE lead_sources ADD COLUMN field_map TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE lead_sources ADD COLUMN fields_seen TEXT NOT NULL DEFAULT '[]';
  `,
  // 9: business-wide rules for custom fields: a renamed field (old key -> new key), or a field that
  // goes into the name/email, or is not saved. Applied to new leads and imports.
  `
  CREATE TABLE field_rules (
    key TEXT PRIMARY KEY,
    target TEXT NOT NULL CHECK (target IN ('rename', 'name', 'email', 'ignore')),
    rename_to TEXT,
    updated_at TEXT NOT NULL
  );
  `,
  // 10: people who message in but are not (yet) contacts: kept for the Inbox only. They stay out
  // of Contacts, segments, campaigns and reports until the business adds them.
  `
  ALTER TABLE contacts ADD COLUMN saved INTEGER NOT NULL DEFAULT 1;
  CREATE INDEX contacts_saved ON contacts (saved);
  `,
  // 11: Google Sheets with several tabs: the tabs the sheet reported, which ones to read, and what to
  // do with rows that were already in a tab when it was first read.
  `
  ALTER TABLE lead_sources ADD COLUMN sheet_tabs TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE lead_sources ADD COLUMN sheet_config TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE lead_sources ADD COLUMN sheet_synced_at TEXT;
  `,
  // 12: the Inbox as a full copy of WhatsApp: chat history read from the phone once per number,
  // what kind of file a message carries, and the country of each number (for Indian/International).
  `
  CREATE TABLE history_syncs (
    session_id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    chats_total INTEGER NOT NULL DEFAULT 0,
    chats_done INTEGER NOT NULL DEFAULT 0,
    messages INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  ALTER TABLE messages ADD COLUMN media_mime TEXT;
  ALTER TABLE messages ADD COLUMN media_name TEXT;
  ALTER TABLE contacts ADD COLUMN country TEXT;
  CREATE INDEX contacts_country ON contacts (country);
  `,
  // 13: photos and documents of WhatsApp chats, kept on this server once downloaded: the file's
  // size, its name in the business's chat-media folder, and whether WhatsApp no longer has it.
  `
  ALTER TABLE messages ADD COLUMN media_size INTEGER;
  ALTER TABLE messages ADD COLUMN media_file TEXT;
  ALTER TABLE messages ADD COLUMN media_missing INTEGER NOT NULL DEFAULT 0;
  `,
  // 14: Meta templates made in WA Reach: the form they were made from (drafts too), the name of
  // each blank, why Meta rejected or paused one, and its quality rating.
  `
  ALTER TABLE official_templates ADD COLUMN draft TEXT;
  ALTER TABLE official_templates ADD COLUMN labels TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE official_templates ADD COLUMN rejected_reason TEXT;
  ALTER TABLE official_templates ADD COLUMN status_note TEXT;
  ALTER TABLE official_templates ADD COLUMN quality TEXT;
  ALTER TABLE official_templates ADD COLUMN updated_at TEXT;
  `,
  // 15: leads given to a team member (a caller, usually) to follow up, and the turn a lead source
  // that shares new leads between several people is on.
  `
  ALTER TABLE contacts ADD COLUMN assigned_to INTEGER;
  ALTER TABLE contacts ADD COLUMN assigned_at TEXT;
  CREATE INDEX contacts_assigned ON contacts (assigned_to);
  ALTER TABLE lead_sources ADD COLUMN assign_next INTEGER NOT NULL DEFAULT 0;
  `,
  // 16: calls made from team members' phones, sent by the WA Reach Calls app. Only calls with
  // a lead's number are kept; the phone's other calls are never stored. Recordings, when the
  // phone's own dialer makes them, live in the business's call-recordings folder.
  `
  CREATE TABLE call_devices (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    session_version INTEGER NOT NULL,
    app_version TEXT,
    recordings TEXT,
    since TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT
  );
  CREATE INDEX call_devices_user ON call_devices (user_id);

  CREATE TABLE calls (
    id INTEGER PRIMARY KEY,
    device_id INTEGER NOT NULL REFERENCES call_devices (id),
    user_id INTEGER NOT NULL,
    contact_id INTEGER REFERENCES contacts (id) ON DELETE SET NULL,
    phone TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('outgoing', 'incoming', 'missed', 'rejected')),
    started_at TEXT NOT NULL,
    duration INTEGER NOT NULL DEFAULT 0,
    recording_status TEXT NOT NULL DEFAULT 'pending' CHECK (recording_status IN ('pending', 'saved', 'none', 'deleted')),
    recording_file TEXT,
    recording_mime TEXT,
    recording_size INTEGER,
    created_at TEXT NOT NULL,
    UNIQUE (user_id, phone, started_at)
  );
  CREATE INDEX calls_contact ON calls (contact_id, started_at);
  CREATE INDEX calls_user ON calls (user_id, started_at);
  CREATE INDEX calls_started ON calls (started_at);
  `,
  // 17: the round-robin pointer for auto-assigning new leads among callers (one row, scope 'auto').
  `
  CREATE TABLE lead_assign_state (
    scope TEXT PRIMARY KEY,
    next_index INTEGER NOT NULL DEFAULT 0
  );
  `,
  // 18: what each phone last said about itself, so the admin can tell a working phone from one that
  // stopped: call history access, whether Android may stop the app in the background, and the
  // reason the app last closed unexpectedly.
  `
  ALTER TABLE call_devices ADD COLUMN call_log TEXT;
  ALTER TABLE call_devices ADD COLUMN background TEXT;
  ALTER TABLE call_devices ADD COLUMN problem TEXT;
  ALTER TABLE call_devices ADD COLUMN problem_at TEXT;
  `,
  // 19: where the phone's dialer saves call recordings ('' = none found in the last week) and when
  // it last made one, so the admin can tell "recording is off on this phone" from "still waiting".
  `
  ALTER TABLE call_devices ADD COLUMN recording_folder TEXT;
  ALTER TABLE call_devices ADD COLUMN last_recording_at TEXT;
  `,
  // 20: what the phone found when it last looked for a call's recording, in words ("no audio file
  // was saved around it", "found it in Record/Call/ but couldn't open it"), for the admin.
  `
  ALTER TABLE call_devices ADD COLUMN recording_check TEXT;
  ALTER TABLE call_devices ADD COLUMN recording_check_at TEXT;
  `,
  // 21: a person who signed in again on the same phone (after reinstalling the app) showed up as two
  // phones, and calls the earlier sign-in made waited for a recording forever. Keep the sign-in seen
  // most recently, move the other's waiting calls to it, and retire it. Also: which Phone app the
  // phone uses (Google's keeps its recordings to itself).
  `
  CREATE TEMP TABLE repeat_sign_in AS
    SELECT d.id AS old_id,
      (SELECT k.id FROM call_devices k WHERE k.user_id = d.user_id AND k.name = d.name AND k.revoked_at IS NULL
        ORDER BY k.last_seen_at DESC, k.id DESC LIMIT 1) AS new_id
    FROM call_devices d WHERE d.revoked_at IS NULL;
  DELETE FROM repeat_sign_in WHERE old_id = new_id;
  UPDATE calls SET device_id = (SELECT new_id FROM repeat_sign_in WHERE old_id = calls.device_id)
    WHERE recording_status = 'pending' AND device_id IN (SELECT old_id FROM repeat_sign_in);
  UPDATE call_devices SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id IN (SELECT old_id FROM repeat_sign_in);
  DROP TABLE repeat_sign_in;
  ALTER TABLE call_devices ADD COLUMN dialer TEXT;
  `,
  // 22: templates made in Meta's own tools: the media library ids of the photo, video or PDF they were
  // approved with (header and each card, as JSON), downloaded once so they are sent by default.
  `
  ALTER TABLE official_templates ADD COLUMN example_media TEXT;
  `,
  // 23: calls from a calling service (virtual numbers such as Superfone), sent by the service itself
  // to a private link. They sit beside the phone app's calls: a service call has no phone (device),
  // names the service it came from, and keeps the service's own call id so a delivery sent twice is
  // stored once. As with the phone app, only calls with a lead's number are kept. Each service's
  // staff are matched to team members once ("who is who"); calls from staff not matched yet wait.
  `
  CREATE TABLE call_services (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL CHECK (provider IN ('superfone', 'generic')),
    name TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    secret TEXT NOT NULL,
    require_header INTEGER NOT NULL DEFAULT 1,
    mapping TEXT,
    sample TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_event_at TEXT,
    last_call_at TEXT,
    removed_at TEXT
  );

  CREATE TABLE call_service_staff (
    id INTEGER PRIMARY KEY,
    service_id INTEGER NOT NULL REFERENCES call_services (id) ON DELETE CASCADE,
    staff_key TEXT NOT NULL,
    staff_name TEXT,
    staff_phone TEXT,
    user_id INTEGER,
    ignored INTEGER NOT NULL DEFAULT 0,
    calls_seen INTEGER NOT NULL DEFAULT 0,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    UNIQUE (service_id, staff_key)
  );

  CREATE TABLE call_service_events (
    id INTEGER PRIMARY KEY,
    service_id INTEGER NOT NULL REFERENCES call_services (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    external_id TEXT,
    staff_key TEXT,
    contact_id INTEGER REFERENCES contacts (id) ON DELETE SET NULL,
    status TEXT NOT NULL,
    detail TEXT,
    payload TEXT,
    call_id INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    received_at TEXT NOT NULL
  );
  CREATE INDEX call_service_events_service ON call_service_events (service_id, received_at);
  CREATE INDEX call_service_events_status ON call_service_events (status, service_id);

  CREATE TABLE calls_new (
    id INTEGER PRIMARY KEY,
    device_id INTEGER REFERENCES call_devices (id),
    user_id INTEGER NOT NULL,
    contact_id INTEGER REFERENCES contacts (id) ON DELETE SET NULL,
    phone TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('outgoing', 'incoming', 'missed', 'rejected')),
    started_at TEXT NOT NULL,
    duration INTEGER NOT NULL DEFAULT 0,
    recording_status TEXT NOT NULL DEFAULT 'pending' CHECK (recording_status IN ('pending', 'saved', 'none', 'deleted')),
    recording_file TEXT,
    recording_mime TEXT,
    recording_size INTEGER,
    created_at TEXT NOT NULL,
    service_id INTEGER REFERENCES call_services (id),
    external_id TEXT,
    staff_key TEXT,
    UNIQUE (user_id, phone, started_at)
  );
  INSERT INTO calls_new (id, device_id, user_id, contact_id, phone, direction, started_at, duration, recording_status, recording_file, recording_mime, recording_size, created_at)
    SELECT id, device_id, user_id, contact_id, phone, direction, started_at, duration, recording_status, recording_file, recording_mime, recording_size, created_at FROM calls;
  DROP TABLE calls;
  ALTER TABLE calls_new RENAME TO calls;
  CREATE INDEX calls_contact ON calls (contact_id, started_at);
  CREATE INDEX calls_user ON calls (user_id, started_at);
  CREATE INDEX calls_started ON calls (started_at);
  CREATE UNIQUE INDEX calls_external ON calls (service_id, external_id) WHERE external_id IS NOT NULL;
  `,
];
