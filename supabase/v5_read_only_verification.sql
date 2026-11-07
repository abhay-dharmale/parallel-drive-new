-- ============================================================
-- Parallel Drive V5.2 — 100% Read-Only Production Verification
-- Run in Supabase SQL Editor AFTER applying v5_lifecycle_migration.sql:
-- https://supabase.com/dashboard/project/igrcvzqazmxmdgabgirz/sql/new
-- ============================================================

-- 1. Check all 9 required lifecycle columns on public.sessions
SELECT 
  column_name, 
  data_type, 
  is_nullable, 
  column_default
FROM information_schema.columns
WHERE table_schema = 'public' 
  AND table_name = 'sessions'
  AND column_name IN (
    'activated_at',
    'lease_expires_at',
    'max_expires_at',
    'scheduled_end_at',
    'checkin_id',
    'creator_last_seen_at',
    'partner_last_seen_at',
    'ended_at',
    'termination_reason'
  )
ORDER BY column_name;

-- 2. Verify all required indexes exist on public.sessions
SELECT 
  indexname, 
  indexdef
FROM pg_indexes
WHERE schemaname = 'public' 
  AND tablename = 'sessions'
  AND indexname IN (
    'idx_sessions_status_lease',
    'idx_sessions_created_status',
    'idx_sessions_status_max',
    'idx_sessions_status_ended'
  )
ORDER BY indexname;

-- 3. Verify public.cleanup_expired_sessions() definition, owner, and search_path
SELECT 
  p.proname,
  pg_get_userbyid(p.proowner) AS owner,
  p.prosecdef AS is_security_definer,
  p.proconfig AS config_settings
FROM pg_proc p
JOIN pg_namespace n ON p.pronamespace = n.oid
WHERE n.nspname = 'public' 
  AND p.proname = 'cleanup_expired_sessions';

-- 4. Verify function execution grants (should be granted to service_role, postgres; NOT public/anon/authenticated)
SELECT 
  grantee, 
  privilege_type
FROM information_schema.routine_privileges
WHERE routine_schema = 'public' 
  AND routine_name = 'cleanup_expired_sessions';

-- 5. Verify pg_cron extension & exactly one cleanup job registered
SELECT 
  jobid, 
  jobname, 
  schedule, 
  command, 
  database, 
  username, 
  active
FROM cron.job
WHERE jobname = 'parallel-drive-session-cleanup-1m';

-- 6. Check recent cron execution history (if any runs have completed)
SELECT 
  jobid, 
  runid, 
  status, 
  return_message, 
  start_time, 
  end_time
FROM cron.job_run_details
WHERE command LIKE '%cleanup_expired_sessions%'
ORDER BY start_time DESC
LIMIT 10;

-- 7. Audit existing sessions by status
SELECT 
  status, 
  count(*),
  min(created_at) AS oldest_session,
  max(created_at) AS newest_session
FROM public.sessions
GROUP BY status;

-- 8. Verify zero location records remain for ended sessions
SELECT count(*) AS orphan_locations_count
FROM public.session_locations sl
JOIN public.sessions s ON sl.session_id = s.id
WHERE s.status = 'ended';

-- 9. Verify users table is completely intact (no users deleted)
SELECT count(*) AS total_users FROM public.users;
