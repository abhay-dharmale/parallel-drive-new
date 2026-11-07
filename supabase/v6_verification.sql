-- ============================================================
-- Verification: v6_verification.sql
-- Parallel Drive: Read-Only Verification Query
-- Validates existence, structure, RLS, functions, and grants of:
-- 1. session_music_state
-- 2. session_music_events (Durable Idempotency)
-- 3. session_route_proposals
-- 4. save_music_state
-- 5. decide_route_proposal
-- 6. cleanup_expired_route_proposals
-- ============================================================

-- 0. Check Schema Privileges (CREATE on public revoked from PUBLIC)
SELECT
  nspname,
  has_schema_privilege('public', 'public', 'CREATE') AS public_create_allowed
FROM pg_namespace
WHERE nspname = 'public';

-- 1. Check Table Columns and Types
SELECT
  table_name,
  column_name,
  data_type,
  is_nullable,
  column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('session_music_state', 'session_music_events', 'session_route_proposals', 'sessions')
  AND (table_name != 'sessions' OR column_name IN ('destination_version', 'destination_name'))
ORDER BY table_name, ordinal_position;

-- 2. Check Primary Keys and Foreign Key Constraints
SELECT
  tc.table_name,
  tc.constraint_name,
  tc.constraint_type,
  kcu.column_name
FROM information_schema.table_constraints tc
JOIN information_schema.key_column_usage kcu
  ON tc.constraint_name = kcu.constraint_name
WHERE tc.table_schema = 'public'
  AND tc.table_name IN ('session_music_state', 'session_music_events', 'session_route_proposals')
ORDER BY tc.table_name, tc.constraint_type;

-- 3. Check Indexes
SELECT
  tablename,
  indexname,
  indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename IN ('session_music_state', 'session_music_events', 'session_route_proposals')
ORDER BY tablename, indexname;

-- 4. Check RLS status (All 3 MUST show rls_enabled = true)
SELECT
  relname AS table_name,
  relrowsecurity AS rls_enabled
FROM pg_class
WHERE relname IN ('session_music_state', 'session_music_events', 'session_route_proposals');

-- 5. Check RLS Policies
-- EXPECTED: ONLY SELECT policies on session_music_state and session_route_proposals.
-- All client INSERT, UPDATE, DELETE policies MUST be absent.
-- session_music_events has RLS enabled with NO client policies (backend-only).
SELECT
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('session_music_state', 'session_music_events', 'session_route_proposals')
ORDER BY tablename, policyname;

-- 6. Check Table Privileges
-- EXPECTED:
-- - 'authenticated': SELECT only on session_music_state and session_route_proposals
-- - 'service_role': ALL on session_music_state, session_music_events, session_route_proposals
-- - 'anon' / 'PUBLIC': NO privileges on any of these tables
SELECT
  table_name,
  grantee,
  privilege_type
FROM information_schema.table_privileges
WHERE table_schema = 'public'
  AND table_name IN ('session_music_state', 'session_music_events', 'session_route_proposals')
ORDER BY table_name, grantee, privilege_type;

-- 7. Check RPC Functions
-- EXPECTED: All 3 functions present with SECURITY DEFINER
SELECT
  p.proname AS function_name,
  pg_catalog.pg_get_function_result(p.oid) AS result_data_type,
  pg_catalog.pg_get_function_arguments(p.oid) AS argument_data_types,
  CASE
    WHEN p.prosecdef THEN 'SECURITY DEFINER'
    ELSE 'SECURITY INVOKER'
  END AS security_type
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('save_music_state', 'decide_route_proposal', 'cleanup_expired_route_proposals')
ORDER BY p.proname;

-- 8. Check Function Grants
-- EXPECTED: ONLY grantee 'service_role' with 'EXECUTE'.
-- 'PUBLIC', 'anon', and 'authenticated' MUST NOT have EXECUTE privilege.
SELECT
  routine_name,
  grantee,
  privilege_type
FROM information_schema.routine_privileges
WHERE routine_schema = 'public'
  AND routine_name IN ('save_music_state', 'decide_route_proposal', 'cleanup_expired_route_proposals')
ORDER BY routine_name, grantee;
