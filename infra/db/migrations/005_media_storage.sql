-- ROADX Migration 005: Media Storage Foundation

CREATE TABLE IF NOT EXISTS social.media_objects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL
        REFERENCES identity.users(id) ON DELETE CASCADE,

    purpose TEXT NOT NULL,
    storage_path TEXT NOT NULL UNIQUE,

    media_type TEXT NOT NULL,
    mime_type TEXT NOT NULL,

    status TEXT NOT NULL DEFAULT 'pending',

    file_size_bytes BIGINT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,

    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    uploaded_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '24 hours'),

    CONSTRAINT media_purpose_valid
        CHECK (purpose IN ('story', 'post', 'profile', 'journey')),

    CONSTRAINT media_type_valid
        CHECK (media_type IN ('image', 'video')),

    CONSTRAINT media_status_valid
        CHECK (status IN ('pending', 'ready', 'deleted')),

    CONSTRAINT media_file_size_valid
        CHECK (
            file_size_bytes IS NULL
            OR file_size_bytes > 0
        ),

    CONSTRAINT media_metadata_object
        CHECK (jsonb_typeof(metadata) = 'object'),

    CONSTRAINT media_ready_has_upload
        CHECK (
            status <> 'ready'
            OR (
                file_size_bytes IS NOT NULL
                AND uploaded_at IS NOT NULL
            )
        )
);

CREATE INDEX IF NOT EXISTS media_objects_user_created_idx
    ON social.media_objects (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS media_objects_pending_expiry_idx
    ON social.media_objects (expires_at)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS media_objects_ready_path_idx
    ON social.media_objects (storage_path)
    WHERE status = 'ready';
