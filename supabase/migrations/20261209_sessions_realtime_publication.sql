-- 20261209: add public.sessions to the supabase_realtime publication.
--
-- Why: the app subscribes to postgres_changes UPDATE events on
-- public.sessions (partner join flipping status waiting → active is
-- the creator's wake-up to start location sharing). Without the table
-- in the publication, that UPDATE never fires — verified live: a
-- partner join produced no event on the creator's subscription.
-- supabase/schema.sql has carried the ALTER since the beginning, but
-- no migration did, and databases built from supabase/migrations/
-- (including production) therefore never got it.
--
-- The app does NOT depend on this migration: partner_joined
-- broadcasts, the reactive tracking lifecycle, and the heartbeat's
-- session_locations poll converge correctly without it. This simply
-- makes the join wake-up instant on migrated databases.
--
-- Idempotent: safe to run on databases where the table is already a
-- publication member (e.g. built from schema.sql).

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'sessions'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.sessions;
  END IF;
END $$;
