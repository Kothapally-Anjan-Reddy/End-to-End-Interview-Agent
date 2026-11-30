-- =============================================================================
-- PostgreSQL Schema for Institute AI Interview & Placement Platform (v7)
-- Designed for < 1 GB storage efficiency (160x160 compressed photos & Opus audio)
-- Run: psql -U postgres -c "CREATE DATABASE institute_ai_interview;"
--      psql -U postgres -d institute_ai_interview -f schema.sql
-- (Note: server.py also creates these tables automatically on startup!)
-- =============================================================================

CREATE TABLE IF NOT EXISTS admin_accounts (
    id SERIAL PRIMARY KEY,
    email VARCHAR(255) UNIQUE NOT NULL,
    salt_hex VARCHAR(128) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    password_changed BOOLEAN DEFAULT FALSE,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS candidates (
    email VARCHAR(255) PRIMARY KEY,
    full_name VARCHAR(255) NOT NULL,
    avatar_color VARCHAR(32) DEFAULT '#2563eb',
    initials VARCHAR(8) DEFAULT 'CA',
    photo_data_url TEXT,
    mobile VARCHAR(64) DEFAULT '',
    city_state VARCHAR(255) DEFAULT '',
    address TEXT DEFAULT '',
    college VARCHAR(255) DEFAULT '',
    branch VARCHAR(255) DEFAULT '',
    cgpa VARCHAR(32) DEFAULT '',
    grad_year VARCHAR(16) DEFAULT '2026',
    skills TEXT DEFAULT '',
    resume_projects TEXT DEFAULT '',
    oauth_token_hash VARCHAR(255) NOT NULL,
    last_login_iso TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS roles (
    id VARCHAR(128) PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    category VARCHAR(255) NOT NULL,
    level VARCHAR(64) NOT NULL, -- 'Beginner' | 'Medium' | 'Advanced'
    resume_ratio_pct INTEGER NOT NULL DEFAULT 50,
    unknown_ratio_pct INTEGER NOT NULL DEFAULT 50,
    question_count INTEGER NOT NULL DEFAULT 5,
    include_coding BOOLEAN NOT NULL DEFAULT FALSE,
    description TEXT NOT NULL,
    skills_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    questions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    coding_problem_json JSONB,
    status VARCHAR(64) NOT NULL DEFAULT 'OPEN_FOR_APPLICATIONS',
    deadline_iso VARCHAR(64),
    completed_at_iso VARCHAR(64),
    created_at VARCHAR(64) NOT NULL
);

CREATE TABLE IF NOT EXISTS applications (
    id VARCHAR(128) PRIMARY KEY,
    role_id VARCHAR(128) NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    candidate_email VARCHAR(255) NOT NULL,
    owner_email VARCHAR(255) DEFAULT '',
    owner_session_hash VARCHAR(255) NOT NULL,
    full_name VARCHAR(255) NOT NULL,
    mobile VARCHAR(64) NOT NULL,
    city_state VARCHAR(255) NOT NULL,
    address TEXT NOT NULL,
    college VARCHAR(255) NOT NULL,
    branch VARCHAR(255) NOT NULL,
    cgpa VARCHAR(32) NOT NULL,
    grad_year VARCHAR(16) NOT NULL,
    skills TEXT NOT NULL,
    resume_projects TEXT NOT NULL,
    photo_data_url TEXT NOT NULL,
    status VARCHAR(64) NOT NULL DEFAULT 'PENDING_ADMIN_VERIFICATION',
    flagged BOOLEAN DEFAULT FALSE,
    violation_reason TEXT,
    total_score INTEGER,
    selection_decision VARCHAR(128),
    generated_questions_json JSONB DEFAULT '[]'::jsonb,
    answers_json JSONB DEFAULT '[]'::jsonb,
    coding_submission_json JSONB,
    proctor_summary_json JSONB,
    submitted_at_iso VARCHAR(64) NOT NULL,
    verified_at_iso VARCHAR(64),
    completed_at_iso VARCHAR(64)
);

CREATE TABLE IF NOT EXISTS interview_videos (
    video_id VARCHAR(128) PRIMARY KEY,
    application_id VARCHAR(128) NOT NULL,
    role_id VARCHAR(128) NOT NULL,
    candidate_email VARCHAR(255) DEFAULT '',
    mime_type VARCHAR(128) DEFAULT 'video/webm',
    duration_sec INTEGER DEFAULT 0,
    byte_size BIGINT NOT NULL DEFAULT 0,
    video_bytes BYTEA,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_applications_role ON applications(role_id);
CREATE INDEX IF NOT EXISTS idx_applications_candidate ON applications(candidate_email);
CREATE INDEX IF NOT EXISTS idx_interview_videos_role ON interview_videos(role_id);
CREATE INDEX IF NOT EXISTS idx_interview_videos_app ON interview_videos(application_id);
