-- =============================================================================
-- Aaroh — PostgreSQL Initialization Schema
-- Automatically executed by postgres:16-alpine on first container startup
-- =============================================================================

CREATE TABLE IF NOT EXISTS approved_cases (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'Pending',
  verified_by TEXT,
  verified_at TIMESTAMPTZ,
  payload JSONB NOT NULL,
  checklist JSONB NOT NULL DEFAULT '{"checked":{},"updatedAt":null}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_approved_cases_status ON approved_cases(status);
CREATE INDEX IF NOT EXISTS idx_approved_cases_verified_at ON approved_cases(verified_at DESC);

CREATE TABLE IF NOT EXISTS extraction_logs (
  id SERIAL PRIMARY KEY,
  file_name TEXT,
  case_number TEXT,
  court_name TEXT,
  urgency TEXT,
  total_directions INTEGER,
  used_fallback BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
