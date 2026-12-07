#!/bin/bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

if [[ $# != 0 ]]; then
  echo 'Usage: deploy-timai-playback-db.sh (uses libpq connection settings, database bbb_graphql)' >&2
  exit 2
fi

# Keep the status view definition shared between fresh installs and upgrades.
# Fail before connecting if either SQL block is missing or empty.
extract_ddl() {
  awk -v start="-- ========== $1" '
    $0 == start { starts++; inside = 1; next }
    $0 == "-- ========== User triggers and views" { ends++; closed += inside; inside = 0; next }
    inside { print; if (NF && $1 != "--") body++ }
    END { if (starts != 1 || ends != 1 || closed != 1 || inside || !body) exit 1 }
  ' bbb_schema.sql
}
if ! ddl=$(extract_ddl 'TimAI playback and translation work') ||
   ! status_ddl=$(extract_ddl 'TimAI translation status view'); then
  echo 'Could not extract the TIM-AI playback DDL from bbb_schema.sql' >&2
  exit 1
fi

{
  cat <<'SQL'
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = public;
SELECT pg_catalog.pg_advisory_xact_lock(190302, 1);

-- Inventory all feature objects (including the primary-key indexes). Refuse
-- a partial or incompatible install rather than rebuilding it over live data.
WITH expected(name, kind, persistence, on_table) AS (VALUES
  ('timai_playback_preference', 'r', 'u', NULL),
  ('timai_translation_work', 'r', 'u', NULL),
  ('timai_playback_preference_pkey', 'i', 'u', 'timai_playback_preference'),
  ('idx_timai_preference_expiry', 'i', 'u', 'timai_playback_preference'),
  ('timai_translation_work_pkey', 'i', 'u', 'timai_translation_work'),
  ('idx_timai_work_speaker', 'i', 'u', 'timai_translation_work'),
  ('idx_timai_work_expiry', 'i', 'u', 'timai_translation_work'),
  ('idx_timai_work_status_order', 'i', 'u', 'timai_translation_work'),
  ('idx_timai_work_playback_order', 'i', 'u', 'timai_translation_work'),
  ('v_timai_playback', 'v', 'p', NULL),
  ('v_timai_translation_status', 'v', 'p', NULL)
)
SELECT count(c.oid) = 0 AS install,
       count(*) FILTER (WHERE c.relkind::text = e.kind
                          AND c.relpersistence::text = e.persistence
                          AND (e.on_table IS NULL OR
                               (i.indisvalid AND i.indrelid = to_regclass('public.' || e.on_table))))
           = count(*) AS installed
FROM expected e
LEFT JOIN pg_class c ON c.relname = e.name AND c.relnamespace = 'public'::regnamespace
LEFT JOIN pg_index i ON i.indexrelid = c.oid
\gset

\if :install
SQL
  printf '%s\n' "$ddl"
  cat <<'SQL'
\elif :installed
-- Existing preferences have no caption lease, and existing work has no
-- caption acknowledgment outstanding. Neither needs a data backfill.
ALTER TABLE public.timai_playback_preference
    ADD COLUMN IF NOT EXISTS "captionLocale" text,
    ADD COLUMN IF NOT EXISTS "captionExpiresAt" timestamptz;
ALTER TABLE public.timai_translation_work
    ADD COLUMN IF NOT EXISTS "captionPending" bool NOT NULL DEFAULT false;

-- IF NOT EXISTS must not silently accept an incompatible custom column.
DO $$ BEGIN
  IF EXISTS (
    SELECT FROM (VALUES
      ('public.timai_playback_preference'::regclass, 'captionLocale', 'text'::regtype, false, NULL),
      ('public.timai_playback_preference'::regclass, 'captionExpiresAt', 'timestamptz'::regtype, false, NULL),
      ('public.timai_translation_work'::regclass, 'captionPending', 'bool'::regtype, true, 'false')
    ) AS expected(relation, name, type, required, default_value)
    LEFT JOIN pg_attribute a ON a.attrelid = expected.relation AND a.attname = expected.name
                               AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.atttypid IS DISTINCT FROM expected.type
       OR a.attnotnull IS DISTINCT FROM expected.required
       OR pg_get_expr(d.adbin, d.adrelid) IS DISTINCT FROM expected.default_value
  ) THEN
    RAISE EXCEPTION 'Incompatible TIM-AI caption columns; inspect before retrying';
  END IF;
END $$;

-- Replace in place to preserve the view identity, ACLs and dependencies.
SQL
  printf '%s\n' "$status_ddl"
  cat <<'SQL'
\else
DO $$ BEGIN
  RAISE EXCEPTION 'Partial or incompatible TIM-AI playback schema; inspect before retrying';
END $$;
\endif

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_roles WHERE rolname = 'bbb_timai_actions' AND rolcanlogin
      AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = pg_roles.oid)
  ) THEN
    RAISE EXCEPTION 'Provision the dedicated, unprivileged bbb_timai_actions login first';
  END IF;
END $$;

GRANT CONNECT ON DATABASE bbb_graphql TO bbb_timai_actions;
GRANT USAGE ON SCHEMA public TO bbb_timai_actions;
GRANT SELECT ON public.v_user TO bbb_timai_actions;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.timai_playback_preference,
    public.timai_translation_work TO bbb_timai_actions;
GRANT SELECT ON public.v_timai_playback, public.v_timai_translation_status TO bbb_hasura;
SQL
} | psql --no-psqlrc --no-password --dbname=bbb_graphql --set=ON_ERROR_STOP=1 \
         --single-transaction --file=-
