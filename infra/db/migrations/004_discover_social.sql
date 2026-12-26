
-- ROADX Migration 004: Discover and Social Foundation

-- ============================================
-- 1. POST LIKES
-- ============================================

CREATE TABLE IF NOT EXISTS social.post_likes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    post_id UUID NOT NULL
        REFERENCES social.posts(id) ON DELETE CASCADE,
    user_id UUID NOT NULL
        REFERENCES identity.users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT post_likes_unique_user_post
        UNIQUE (post_id, user_id)
);

CREATE INDEX IF NOT EXISTS post_likes_post_idx
    ON social.post_likes (post_id, created_at DESC);


-- ============================================
-- 2. POST COMMENTS
-- ============================================

CREATE TABLE IF NOT EXISTS social.post_comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    post_id UUID NOT NULL
        REFERENCES social.posts(id) ON DELETE CASCADE,
    user_id UUID NOT NULL
        REFERENCES identity.users(id) ON DELETE CASCADE,
    parent_comment_id UUID
        REFERENCES social.post_comments(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT post_comments_body_not_empty
        CHECK (length(trim(body)) > 0),

    CONSTRAINT post_comments_body_length
        CHECK (length(body) <= 2000)
);

CREATE INDEX IF NOT EXISTS post_comments_post_created_idx
    ON social.post_comments (post_id, created_at DESC);

CREATE INDEX IF NOT EXISTS post_comments_parent_idx
    ON social.post_comments (parent_comment_id);


-- ============================================
-- 3. STORIES
-- ============================================

CREATE TABLE IF NOT EXISTS social.stories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL
        REFERENCES identity.users(id) ON DELETE CASCADE,
    media JSONB NOT NULL DEFAULT '[]'::jsonb,
    caption TEXT,
    visibility TEXT NOT NULL DEFAULT 'public',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
        DEFAULT (now() + INTERVAL '24 hours'),

    CONSTRAINT stories_media_array
        CHECK (jsonb_typeof(media) = 'array'),

    CONSTRAINT stories_visibility_valid
        CHECK (visibility IN ('public', 'private')),

    CONSTRAINT stories_expiry_valid
        CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS stories_expiry_created_idx
    ON social.stories (expires_at, created_at DESC);

CREATE INDEX IF NOT EXISTS stories_user_created_idx
    ON social.stories (user_id, created_at DESC);


-- ============================================
-- 4. STORY VIEWS
-- ============================================

CREATE TABLE IF NOT EXISTS social.story_views (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    story_id UUID NOT NULL
        REFERENCES social.stories(id) ON DELETE CASCADE,
    viewer_id UUID NOT NULL
        REFERENCES identity.users(id) ON DELETE CASCADE,
    viewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT story_views_unique_viewer
        UNIQUE (story_id, viewer_id)
);

CREATE INDEX IF NOT EXISTS story_views_story_idx
    ON social.story_views (story_id, viewed_at DESC);


-- ============================================
-- 5. EXISTING POST FEED INDEX
-- ============================================

CREATE INDEX IF NOT EXISTS posts_public_feed_idx
    ON social.posts (created_at DESC, id DESC)
    WHERE visibility = 'public';
