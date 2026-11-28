-- ============================================================
-- Migration: 20261123_destination_columns.sql
-- Parallel Drive: Add destination coordinates to sessions table
-- ============================================================

ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS destination_name text;
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS destination_lat double precision;
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS destination_lng double precision;
