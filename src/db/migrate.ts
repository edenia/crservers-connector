import type { Pool } from 'pg';

/** Forward-only migrations, applied in order inside one transaction each. */
const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: '001_oauth_and_sites',
    sql: `
      CREATE TABLE sites (
        id               uuid PRIMARY KEY,
        hb_account_id    integer NOT NULL UNIQUE,
        domain           text NOT NULL,
        ftp_host         text NOT NULL,
        ftp_user         text NOT NULL,
        ftp_password_enc text NOT NULL,
        status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen')),
        created_at       timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE oauth_clients (
        client_id   text PRIMARY KEY,
        info        jsonb NOT NULL,
        source      text NOT NULL CHECK (source IN ('dcr', 'cimd')),
        created_at  timestamptz NOT NULL DEFAULT now(),
        refreshed_at timestamptz NOT NULL DEFAULT now()
      );

      -- One row per /authorize: waits for the client-area round trip.
      CREATE TABLE auth_requests (
        rid            text PRIMARY KEY,
        client_id      text NOT NULL REFERENCES oauth_clients(client_id),
        redirect_uri   text NOT NULL,
        code_challenge text NOT NULL,
        state          text,
        scopes         text[] NOT NULL DEFAULT '{}',
        resource       text,
        binding_hash   text NOT NULL,
        expires_at     timestamptz NOT NULL,
        used_at        timestamptz
      );

      -- A connection: one AI client authorized for one site by one client-area account.
      CREATE TABLE grants (
        id            uuid PRIMARY KEY,
        client_id     text NOT NULL REFERENCES oauth_clients(client_id),
        hb_client_id  integer NOT NULL,
        site_id       uuid NOT NULL REFERENCES sites(id),
        permission    text NOT NULL CHECK (permission IN ('preview', 'publish')),
        scopes        text[] NOT NULL,
        resource      text NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        revoked_at    timestamptz
      );
      CREATE INDEX grants_hb_client ON grants (hb_client_id);

      CREATE TABLE auth_codes (
        code_hash      text PRIMARY KEY,
        grant_id       uuid NOT NULL REFERENCES grants(id),
        client_id      text NOT NULL,
        redirect_uri   text NOT NULL,
        code_challenge text NOT NULL,
        expires_at     timestamptz NOT NULL,
        used_at        timestamptz
      );

      CREATE TABLE tokens (
        token_hash   text PRIMARY KEY,
        kind         text NOT NULL CHECK (kind IN ('access', 'refresh')),
        grant_id     uuid NOT NULL REFERENCES grants(id),
        client_id    text NOT NULL,
        expires_at   timestamptz NOT NULL,
        created_at   timestamptz NOT NULL DEFAULT now(),
        revoked_at   timestamptz,
        replaced_at  timestamptz
      );
      CREATE INDEX tokens_grant ON tokens (grant_id);
    `,
  },
  {
    id: '002_deploy_state',
    sql: `
      CREATE TABLE drafts (
        id                 uuid PRIMARY KEY,
        site_id            uuid NOT NULL REFERENCES sites(id),
        note               text NOT NULL DEFAULT '',
        created_at         timestamptz NOT NULL,
        expires_at         timestamptz NOT NULL,
        version            integer NOT NULL,
        previewed_version  integer,
        base               jsonb NOT NULL,
        start_fingerprints jsonb NOT NULL,
        early_conflicts    jsonb NOT NULL
      );
      CREATE INDEX drafts_expires ON drafts (expires_at);

      CREATE TABLE draft_files (
        draft_id  uuid NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
        path      text NOT NULL,
        deleted   boolean NOT NULL,
        sha256    text,
        content   bytea,
        PRIMARY KEY (draft_id, path)
      );

      CREATE TABLE releases (
        id          uuid PRIMARY KEY,
        site_id     uuid NOT NULL REFERENCES sites(id),
        number      integer NOT NULL,
        created_at  timestamptz NOT NULL,
        cause       text NOT NULL CHECK (cause IN ('publish', 'revert')),
        by_app      text NOT NULL,
        files       jsonb NOT NULL,
        UNIQUE (site_id, number)
      );

      -- Revert-record content (in Postgres for now; an S3-compatible bucket later).
      CREATE TABLE blobs (
        key   text PRIMARY KEY,
        data  bytea NOT NULL
      );

      CREATE TABLE audit_log (
        id         bigserial PRIMARY KEY,
        site_id    uuid NOT NULL REFERENCES sites(id),
        at         timestamptz NOT NULL DEFAULT now(),
        client_id  text NOT NULL,
        action     text NOT NULL,
        detail     jsonb NOT NULL DEFAULT '{}'
      );
      CREATE INDEX audit_site_at ON audit_log (site_id, at DESC);
    `,
  },
  {
    // Neutral names for client-area identifiers (001 is already applied in production; never edit it).
    id: '003_neutral_client_area_columns',
    sql: `
      ALTER TABLE sites RENAME COLUMN hb_account_id TO service_id;
      ALTER TABLE grants RENAME COLUMN hb_client_id TO account_holder_id;
      ALTER INDEX grants_hb_client RENAME TO grants_account_holder;
    `,
  },
  {
    // Private, short-lived links that show a draft as the site would look (src/preview/preview.ts).
    id: '004_preview_links',
    sql: `
      CREATE TABLE preview_links (
        token_hash  text PRIMARY KEY,
        draft_id    uuid NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
        site_id     uuid NOT NULL REFERENCES sites(id),
        created_at  timestamptz NOT NULL DEFAULT now(),
        expires_at  timestamptz NOT NULL
      );
      CREATE INDEX preview_links_draft ON preview_links (draft_id);
    `,
  },
  {
    // Approval link for big changes (src/approvals/approvals.ts). No FK to drafts: the row
    // outlives the draft so the AI can learn the outcome after the owner publishes.
    id: '005_approvals',
    sql: `
      ALTER TABLE sites ADD COLUMN approve_every_publish boolean NOT NULL DEFAULT false;

      CREATE TABLE approvals (
        id                 uuid PRIMARY KEY,
        site_id            uuid NOT NULL REFERENCES sites(id),
        draft_id           uuid NOT NULL,
        draft_version      integer NOT NULL,
        client_id          text NOT NULL,
        reasons            text[] NOT NULL,
        summary            jsonb NOT NULL,
        status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
        release_number     integer,
        session_hash       text,
        session_expires_at timestamptz,
        created_at         timestamptz NOT NULL DEFAULT now(),
        expires_at         timestamptz NOT NULL,
        decided_at         timestamptz
      );
      CREATE INDEX approvals_draft ON approvals (draft_id, draft_version);

      -- One row per client-area round trip to verify the owner.
      CREATE TABLE approval_signins (
        rid          text PRIMARY KEY,
        approval_id  uuid NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
        binding_hash text NOT NULL,
        expires_at   timestamptz NOT NULL,
        used_at      timestamptz
      );
    `,
  },
  {
    // Replay protection for signed client-area lifecycle events (src/auth/events.ts).
    id: '006_client_area_events',
    sql: `
      CREATE TABLE client_area_events (
        nonce        text PRIMARY KEY,
        service_id   integer NOT NULL,
        event        text NOT NULL,
        received_at  timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    // "Asistente de IA" management page (src/manage/manage.ts): owner sign-ins and sessions.
    id: '007_manage',
    sql: `
      CREATE TABLE manage_signins (
        rid          text PRIMARY KEY,
        service_id   integer NOT NULL,
        binding_hash text NOT NULL,
        expires_at   timestamptz NOT NULL,
        used_at      timestamptz
      );
      CREATE TABLE manage_sessions (
        token_hash        text PRIMARY KEY,
        service_id        integer NOT NULL,
        account_holder_id integer NOT NULL,
        created_at        timestamptz NOT NULL DEFAULT now(),
        expires_at        timestamptz NOT NULL
      );
    `,
  },
  {
    // Several sites per hosting service (main, secondary and subdomains) and several sites per
    // connection (docs/ARCHITECTURE.md, "Sites and connections").
    id: '008_multi_site',
    sql: `
      DO $$
      DECLARE c text;
      BEGIN
        FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'sites'::regclass AND contype = 'u' AND array_length(conkey, 1) = 1 LOOP
          EXECUTE format('ALTER TABLE sites DROP CONSTRAINT %I', c);
        END LOOP;
      END $$;
      ALTER TABLE sites ADD CONSTRAINT sites_service_domain UNIQUE (service_id, domain);
      ALTER TABLE sites ADD COLUMN kind text NOT NULL DEFAULT 'main' CHECK (kind IN ('main', 'secondary', 'subdomain'));
      -- Folders of this site that are other sites (subdomains live inside their parent's folder).
      ALTER TABLE sites ADD COLUMN protected_dirs text[] NOT NULL DEFAULT '{}';

      CREATE TABLE grant_sites (
        grant_id uuid NOT NULL REFERENCES grants(id) ON DELETE CASCADE,
        site_id  uuid NOT NULL REFERENCES sites(id),
        PRIMARY KEY (grant_id, site_id)
      );
      CREATE INDEX grant_sites_site ON grant_sites (site_id);
      INSERT INTO grant_sites (grant_id, site_id) SELECT id, site_id FROM grants;
      -- Kept as the connection's first site, for reading old rows; grant_sites is the source of truth.
      ALTER TABLE grants ALTER COLUMN site_id DROP NOT NULL;
    `,
  },
  {
    // When the site's layout (kind, protected_dirs) was last confirmed by the client area. Publishing
    // re-checks it when older than a few minutes, so a subdomain created after connecting is protected.
    id: '009_layout_checked_at',
    sql: `ALTER TABLE sites ADD COLUMN layout_checked_at timestamptz;`,
  },
  {
    // Support records (src/db/support.ts): ids and outcomes of tool calls and session starts, kept 30 days.
    // No foreign keys: a record must outlive nothing and block nothing.
    id: '010_support_events',
    sql: `
      CREATE TABLE support_events (
        id          bigserial PRIMARY KEY,
        at          timestamptz NOT NULL DEFAULT now(),
        kind        text NOT NULL CHECK (kind IN ('tool_call', 'initialize')),
        ref         text,
        tool        text,
        ok          boolean,
        error       text,
        site_ids    uuid[] NOT NULL DEFAULT '{}',
        service_id  integer,
        client_id   text,
        app         text,
        app_version text
      );
      CREATE INDEX support_events_ref ON support_events (ref) WHERE ref IS NOT NULL;
      CREATE INDEX support_events_service_at ON support_events (service_id, at);
      CREATE INDEX support_events_at ON support_events (at);
    `,
  },
  {
    // Hosting placeholder files a draft's preview added to its deletions (src/deploy/skeleton.ts).
    id: '011_draft_skeleton_deletes',
    sql: `ALTER TABLE drafts ADD COLUMN skeleton_deletes jsonb NOT NULL DEFAULT '[]';`,
  },
  {
    // Refused connections (src/auth/provider.ts) are support records too: today's evidence of a
    // refused first connection was only in the logs of a pod that has since restarted.
    id: '012_support_connect_refused',
    sql: `
      ALTER TABLE support_events DROP CONSTRAINT support_events_kind_check;
      ALTER TABLE support_events ADD CONSTRAINT support_events_kind_check CHECK (kind IN ('tool_call', 'initialize', 'connect_refused'));
    `,
  },
  {
    // Refused token refreshes (src/auth/provider.ts): why an app asked its user to sign in again.
    id: '013_support_refresh_refused',
    sql: `
      ALTER TABLE support_events DROP CONSTRAINT support_events_kind_check;
      ALTER TABLE support_events ADD CONSTRAINT support_events_kind_check CHECK (kind IN ('tool_call', 'initialize', 'connect_refused', 'refresh_refused'));
    `,
  },
  {
    // Upload links (src/upload/upload.ts): private, short-lived links that take media files into one draft.
    id: '014_upload_links',
    sql: `
      CREATE TABLE upload_links (
        token_hash  text PRIMARY KEY,
        draft_id    uuid NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
        site_id     uuid NOT NULL REFERENCES sites(id),
        grant_id    uuid NOT NULL REFERENCES grants(id) ON DELETE CASCADE,
        folder      text NOT NULL,
        widths      jsonb NOT NULL DEFAULT '[]',
        files       integer NOT NULL DEFAULT 0,
        created_at  timestamptz NOT NULL DEFAULT now(),
        expires_at  timestamptz NOT NULL
      );
      CREATE INDEX upload_links_draft ON upload_links (draft_id);

      CREATE TABLE upload_files (
        draft_id  uuid NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
        path      text NOT NULL,
        at        timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (draft_id, path)
      );
    `,
  },
  {
    // Last change of each path in a draft (version, time, who): the preview and the publish refusal
    // say what changed since the last preview, and the activity log lists open drafts.
    id: '015_draft_changes',
    sql: `ALTER TABLE drafts ADD COLUMN changes jsonb NOT NULL DEFAULT '{}'::jsonb;`,
  },
  {
    // Feedback sent from the chat (src/feedback/feedback.ts): the user's text with the site and app it
    // came from, kept 365 days. No foreign keys: feedback outlives the connection and the draft it is about.
    id: '016_feedback',
    sql: `
      CREATE TABLE feedback (
        id              bigserial PRIMARY KEY,
        at              timestamptz NOT NULL DEFAULT now(),
        ref             text NOT NULL,
        kind            text NOT NULL CHECK (kind IN ('bug', 'idea', 'problem')),
        message         text NOT NULL,
        site_id         uuid NOT NULL,
        service_id      integer NOT NULL,
        domain          text NOT NULL,
        grant_id        uuid,
        client_id       text NOT NULL,
        app             text,
        last_failed_ref text,
        draft           jsonb,
        ticket          text,
        delivered_at    timestamptz,
        attempts        integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX feedback_at ON feedback (at);
      CREATE INDEX feedback_grant_at ON feedback (grant_id, at);
      CREATE INDEX feedback_undelivered ON feedback (next_attempt_at) WHERE delivered_at IS NULL;
    `,
  },
  {
    // contact_support (was send_feedback before its first release): questions too, and what the message is about.
    id: '017_feedback_about',
    sql: `
      ALTER TABLE feedback DROP CONSTRAINT feedback_kind_check;
      ALTER TABLE feedback ADD CONSTRAINT feedback_kind_check CHECK (kind IN ('bug', 'problem', 'question', 'idea'));
      ALTER TABLE feedback ADD COLUMN about text NOT NULL DEFAULT 'ai_connect';
    `,
  },
  {
    // Starter sites for Presencia Digital (docs/ARCHITECTURE.md, "Starter sites").
    // starter_drafts: one AI draft per service (and one per service for the staff paid setup), with the
    // worst-case cost reserved before the call and the real cost after. starter_sites: what the last starter
    // publish wrote (files and hashes, facts, slot texts), to tell whether the site is still unchanged.
    id: '018_starter_sites',
    sql: `
      CREATE TABLE starter_drafts (
        id              uuid PRIMARY KEY,
        service_id      integer NOT NULL,
        staff           boolean NOT NULL DEFAULT false,
        provider        text NOT NULL,
        model           text NOT NULL,
        reserved_usd    numeric(10, 6) NOT NULL,
        cost_usd        numeric(10, 6),
        input_tokens    integer,
        output_tokens   integer,
        outcome         text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'ai', 'partial', 'failed')),
        slots           jsonb,
        facts           jsonb,
        created_at      timestamptz NOT NULL DEFAULT now(),
        finished_at     timestamptz,
        -- Released: no longer counts as the service's draft (a failure that cost nothing, or an owner change);
        -- its cost still counts toward the month.
        released_at     timestamptz
      );
      CREATE UNIQUE INDEX starter_drafts_one_per_service ON starter_drafts (service_id, staff) WHERE released_at IS NULL;
      CREATE INDEX starter_drafts_created ON starter_drafts (created_at);
      CREATE TABLE starter_sites (
        site_id         uuid PRIMARY KEY REFERENCES sites (id) ON DELETE CASCADE,
        service_id      integer NOT NULL,
        template        text NOT NULL,
        facts           jsonb NOT NULL,
        given           jsonb NOT NULL,
        files           jsonb NOT NULL,
        release_id      uuid NOT NULL,
        release_number  integer NOT NULL,
        updated_at      timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX starter_sites_service ON starter_sites (service_id);
      ALTER TABLE support_events DROP CONSTRAINT support_events_kind_check;
      ALTER TABLE support_events ADD CONSTRAINT support_events_kind_check CHECK (kind IN ('tool_call', 'initialize', 'connect_refused', 'refresh_refused', 'starter_site', 'starter_budget'));
    `,
  },
  {
    // Starter-site chat intake (spec decision 19): the AI helpers (suggest a description, parse free-text hours or
    // address) share the drafts' ledger, so the monthly limit covers both. Only rows of kind 'draft' are the
    // service's one draft; helper rows are counted per service against their own cap.
    id: '019_starter_helpers',
    sql: `
      ALTER TABLE starter_drafts ADD COLUMN kind text NOT NULL DEFAULT 'draft' CHECK (kind IN ('draft', 'suggest', 'parse'));
      ALTER TABLE starter_drafts DROP CONSTRAINT starter_drafts_outcome_check;
      ALTER TABLE starter_drafts ADD CONSTRAINT starter_drafts_outcome_check CHECK (outcome IN ('pending', 'ai', 'partial', 'failed', 'rejected'));
      DROP INDEX starter_drafts_one_per_service;
      CREATE UNIQUE INDEX starter_drafts_one_per_service ON starter_drafts (service_id, staff) WHERE released_at IS NULL AND kind = 'draft';
      CREATE INDEX starter_drafts_helpers ON starter_drafts (service_id) WHERE kind <> 'draft';
    `,
  },
  {
    // When a service's starter data was last forgotten (terminate or owner change). A draft or publish that started
    // before that moment must not write its texts back afterwards (src/starter/site.ts, budget.ts).
    id: '020_starter_forgets',
    sql: `
      CREATE TABLE starter_forgets (
        service_id  integer PRIMARY KEY,
        at          timestamptz NOT NULL
      );
    `,
  },
  {
    // What the FTP listing showed (size and modification time) for each file right after the last starter publish:
    // the client area's frequent `check` compares listings instead of downloading every file.
    id: '021_starter_listing',
    sql: `ALTER TABLE starter_sites ADD COLUMN listing jsonb;`,
  },
  {
    // Drafts of the client area's website form (src/starter/wizard.ts): one row per site with the newest call and the
    // current unpublished draft (draft_id NULL: none). Kept apart from drafts/draft_files, so assistants never reach
    // them. The AI calls that write and change them share the starter_drafts ledger (kinds prepare and revise).
    id: '022_starter_previews',
    sql: `
      CREATE TABLE starter_previews (
        site_id         uuid PRIMARY KEY REFERENCES sites (id) ON DELETE CASCADE,
        service_id      integer NOT NULL,
        call_kind       text NOT NULL CHECK (call_kind IN ('prepare', 'revise')),
        call_state      text NOT NULL CHECK (call_state IN ('working', 'ready', 'failed')),
        -- The newest prepare, whatever became of it.
        last_request    text NOT NULL,
        last_client     integer NOT NULL,
        draft_id        uuid UNIQUE,
        -- The prepare that made the current draft.
        request         text,
        client_id       integer,
        revision        integer NOT NULL DEFAULT 0,
        facts           jsonb,
        given           jsonb,
        draft_kind      text CHECK (draft_kind IN ('ai', 'plain', 'live')),
        design_updated  boolean NOT NULL DEFAULT false,
        -- The starter release the draft was made on ('' = the hosting placeholder).
        base_release    text NOT NULL DEFAULT '',
        changes_used    integer NOT NULL DEFAULT 0,
        proposal        jsonb,
        -- Answer of the last publish_draft, given again when its answer was lost.
        published       jsonb,
        expires_at      timestamptz NOT NULL
      );
      CREATE INDEX starter_previews_service ON starter_previews (service_id);
      CREATE TABLE starter_preview_files (
        site_id  uuid NOT NULL REFERENCES starter_previews (site_id) ON DELETE CASCADE,
        path     text NOT NULL,
        content  bytea NOT NULL,
        PRIMARY KEY (site_id, path)
      );
      ALTER TABLE preview_links ALTER COLUMN draft_id DROP NOT NULL;
      ALTER TABLE preview_links ADD COLUMN starter_draft_id uuid;
      -- The language of the page the link was made for.
      ALTER TABLE preview_links ADD COLUMN lang text;
      ALTER TABLE preview_links ADD CONSTRAINT preview_links_one_draft CHECK (num_nonnulls(draft_id, starter_draft_id) = 1);
      ALTER TABLE starter_drafts DROP CONSTRAINT starter_drafts_kind_check;
      ALTER TABLE starter_drafts ADD CONSTRAINT starter_drafts_kind_check CHECK (kind IN ('draft', 'suggest', 'parse', 'prepare', 'revise'));
      ALTER TABLE starter_drafts ADD COLUMN round integer;
    `,
  },
  {
    // Tells a terminated service from a suspended one (both are 'frozen'): only a terminated one loses its undo copies.
    id: '023_sites_terminated_at',
    sql: `ALTER TABLE sites ADD COLUMN terminated_at timestamptz;`,
  },
];

export async function migrate(pool: Pool): Promise<string[]> {
  const applied: string[] = [];
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await client.query<{ id: string }>('SELECT id FROM schema_migrations')).rows.map((r) => r.id));
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
        await client.query('COMMIT');
        applied.push(m.id);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => undefined);
    client.release();
  }
  return applied;
}
