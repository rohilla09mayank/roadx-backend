const express = require('express');
const {
    db,
    auth,
    optionalAuth,
    requireRole,
    asyncRoute,
    errors
} = require('../shared/src');
const { randomUUID } = require('crypto');
const {
    createUploadUrl,
    createDownloadUrl,
    deleteObject,
    getObjectMetadata,
} = require('./storage/s3-client');
const app = express(); app.use(express.json({ limit: '2mb' })); app.get('/health', (q, s) => s.json({ service: 'domain', status: 'ok' }));

// Public Feed: accessible to guests and authenticated riders.
app.get(
    '/posts/public',
    optionalAuth,
    asyncRoute(async (q, s) => {
        const requestedLimit = Number.parseInt(q.query.limit, 10);
        const limit = Number.isNaN(requestedLimit)
            ? 20
            : Math.min(Math.max(requestedLimit, 1), 50);

        let cursorDate = null;
        let cursorId = null;

        if (q.query.cursor) {
            try {
                const cursor = JSON.parse(
                    Buffer.from(q.query.cursor, 'base64url').toString('utf8')
                );

                if (
                    !cursor.createdAt ||
                    Number.isNaN(Date.parse(cursor.createdAt)) ||
                    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor.id || '')
                ) {
                    throw new Error('Invalid cursor');
                }

                cursorDate = cursor.createdAt;
                cursorId = cursor.id;
            } catch {
                return s.status(400).json({
                    error: {
                        code: 'INVALID_CURSOR',
                        message: 'The Feed cursor is invalid'
                    }
                });
            }
        }

        const userId = q.user ? q.user.sub : null;

        const result = await db().query(
            `
            SELECT
                p.id,
                p.body,
                p.media,
                p.created_at,
                u.display_name AS author_name,

                (
                    SELECT COUNT(*)::int
                    FROM social.post_likes pl
                    WHERE pl.post_id = p.id
                ) AS like_count,

                (
                    SELECT COUNT(*)::int
                    FROM social.post_comments pc
                    WHERE pc.post_id = p.id
                ) AS comment_count,

                CASE
                    WHEN $1::uuid IS NULL THEN FALSE
                    ELSE EXISTS (
                        SELECT 1
                        FROM social.post_likes pl
                        WHERE pl.post_id = p.id
                          AND pl.user_id = $1
                    )
                END AS is_liked_by_me

            FROM social.posts p
            JOIN identity.users u ON u.id = p.user_id

            WHERE p.visibility = 'public'
              AND (
                  $2::timestamptz IS NULL
                  OR (p.created_at, p.id) < ($2::timestamptz, $3::uuid)
              )

            ORDER BY p.created_at DESC, p.id DESC
            LIMIT $4
            `,
            [userId, cursorDate, cursorId, limit + 1]
        );

        const hasMore = result.rows.length > limit;
        const posts = result.rows.slice(0, limit);

        const lastPost = posts[posts.length - 1];

        const nextCursor = hasMore && lastPost
            ? Buffer.from(
                JSON.stringify({
                    createdAt: lastPost.created_at,
                    id: lastPost.id
                })
            ).toString('base64url')
            : null;

        return s.json({
            posts,
            pagination: {
                limit,
                hasMore,
                nextCursor
            }
        });
    })
);


// Public Stories: accessible to guests and authenticated riders.
app.get(
    '/stories/public',
    optionalAuth,
    asyncRoute(async (q, s) => {
        const userId = q.user ? q.user.sub : null;

        const result = await db().query(
            `
            SELECT
                st.id,
                st.user_id,
                st.media,
                st.caption,
                st.created_at,
                st.expires_at,
                u.display_name AS author_name,

                (
                    SELECT COUNT(*)::int
                    FROM social.story_views sv
                    WHERE sv.story_id = st.id
                ) AS view_count,

                CASE
                    WHEN $1::uuid IS NULL THEN FALSE
                    ELSE EXISTS (
                        SELECT 1
                        FROM social.story_views sv
                        WHERE sv.story_id = st.id
                          AND sv.viewer_id = $1
                    )
                END AS is_viewed_by_me

            FROM social.stories st
            JOIN identity.users u ON u.id = st.user_id

            WHERE st.visibility = 'public'
              AND st.expires_at > now()

            ORDER BY st.created_at DESC, st.id DESC
            LIMIT 100
            `,
            [userId]
        );

        return s.json({
            stories: result.rows
        });
    })
);

// MEDIA_DOWNLOAD_URL_ENDPOINT
app.get(
    '/media/:mediaId/download-url',
    optionalAuth,
    asyncRoute(async (q, s) => {
        const { mediaId } = q.params;
        const userId = q.user ? q.user.sub : null;

        const uuidPattern =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

        if (!uuidPattern.test(mediaId)) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Invalid media ID',
                },
            });
        }

        const result = await db().query(
            `
            SELECT
                mo.id,
                mo.user_id,
                mo.storage_path,
                mo.mime_type,
                mo.media_type,
                mo.file_size_bytes,

                (mo.user_id = $2::uuid) AS is_owner,

                (
                    EXISTS (
                        SELECT 1
                        FROM social.posts p
                        CROSS JOIN LATERAL jsonb_array_elements(
                            COALESCE(p.media, '[]'::jsonb)
                        ) AS pm
                        WHERE p.visibility = 'public'
                          AND pm->>'storagePath' = mo.storage_path
                    )
                    OR
                    EXISTS (
                        SELECT 1
                        FROM social.stories st
                        CROSS JOIN LATERAL jsonb_array_elements(
                            COALESCE(st.media, '[]'::jsonb)
                        ) AS sm
                        WHERE st.visibility = 'public'
                          AND st.expires_at > now()
                          AND sm->>'storagePath' = mo.storage_path
                    )
                ) AS is_publicly_referenced

            FROM social.media_objects mo

            WHERE mo.id = $1
              AND mo.status = 'ready'
            `,
            [mediaId, userId]
        );

        if (result.rows.length === 0) {
            return s.status(404).json({
                error: {
                    code: 'MEDIA_NOT_FOUND',
                    message: 'Media not found or unavailable',
                },
            });
        }

        const media = result.rows[0];

        if (!media.is_owner && !media.is_publicly_referenced) {
            return s.status(403).json({
                error: {
                    code: 'MEDIA_ACCESS_DENIED',
                    message: 'You do not have permission to access this media',
                },
            });
        }

        const download = await createDownloadUrl({
            storagePath: media.storage_path,
            expiresIn: 300,
        });

        return s.json({
            media: {
                id: media.id,
                mediaType: media.media_type,
                mimeType: media.mime_type,
                fileSizeBytes: Number(media.file_size_bytes),
            },
            downloadUrl: download.downloadUrl,
            expiresIn: download.expiresIn,
        });
    })
);
app.use(auth);
// MEDIA_DELETE_ENDPOINT
app.delete(
    '/media/:mediaId',
    asyncRoute(async (q, s) => {
        const { mediaId } = q.params;
        const userId = q.user.sub;

        const uuidPattern =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

        if (!uuidPattern.test(mediaId)) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Invalid media ID',
                },
            });
        }

        const result = await db().query(
            `
            SELECT
                mo.id,
                mo.storage_path,
                mo.status,

                (
                    EXISTS (
                        SELECT 1
                        FROM social.posts p
                        CROSS JOIN LATERAL jsonb_array_elements(
                            COALESCE(p.media, '[]'::jsonb)
                        ) AS pm
                        WHERE pm->>'storagePath' = mo.storage_path
                    )
                    OR
                    EXISTS (
                        SELECT 1
                        FROM social.stories st
                        CROSS JOIN LATERAL jsonb_array_elements(
                            COALESCE(st.media, '[]'::jsonb)
                        ) AS sm
                        WHERE sm->>'storagePath' = mo.storage_path
                    )
                ) AS is_attached

            FROM social.media_objects mo

            WHERE mo.id = $1
              AND mo.user_id = $2
            `,
            [mediaId, userId]
        );

        if (result.rows.length === 0) {
            return s.status(404).json({
                error: {
                    code: 'MEDIA_NOT_FOUND',
                    message: 'Media not found',
                },
            });
        }

        const media = result.rows[0];

        if (media.status === 'deleted') {
            return s.json({
                message: 'Media is already deleted',
                mediaId,
            });
        }

        if (media.is_attached) {
            return s.status(409).json({
                error: {
                    code: 'MEDIA_IN_USE',
                    message: 'Remove this media from its Post or Story before deleting it',
                },
            });
        }

        if (media.status !== 'ready' && media.status !== 'pending') {
            return s.status(409).json({
                error: {
                    code: 'MEDIA_STATE_INVALID',
                    message: 'Media cannot be deleted in its current state',
                },
            });
        }

        // Delete the storage object first.
        await deleteObject(media.storage_path);

        // Mark the database record as deleted.
        const updated = await db().query(
            `
            UPDATE social.media_objects
            SET status = 'deleted'
            WHERE id = $1
              AND user_id = $2
              AND status = $3
            RETURNING id, status
            `,
            [mediaId, userId, media.status]
        );

        if (updated.rows.length === 0) {
            return s.status(409).json({
                error: {
                    code: 'MEDIA_STATE_CHANGED',
                    message: 'Media state changed. Please retry.',
                },
            });
        }

        return s.json({
            message: 'Media deleted successfully',
            media: updated.rows[0],
        });
    })
);


// MEDIA_UPLOAD_URL_ENDPOINT
app.post(
    '/media/upload-url',
    asyncRoute(async (q, s) => {
        const {
            purpose,
            mediaType,
            mimeType,
            fileSizeBytes,
        } = q.body || {};

        const allowedMimeTypes = {
            image: [
                'image/jpeg',
                'image/png',
                'image/webp',
                'image/gif',
            ],
            video: [
                'video/mp4',
                'video/quicktime',
                'video/webm',
            ],
        };

        const extensions = {
            'image/jpeg': 'jpg',
            'image/png': 'png',
            'image/webp': 'webp',
            'image/gif': 'gif',
            'video/mp4': 'mp4',
            'video/quicktime': 'mov',
            'video/webm': 'webm',
        };

        const maxSizes = {
            image: 15 * 1024 * 1024,
            video: 100 * 1024 * 1024,
        };

        if (!['story', 'post', 'profile', 'journey'].includes(purpose)) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Invalid media purpose',
                },
            });
        }

        if (!['image', 'video'].includes(mediaType)) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Media type must be image or video',
                },
            });
        }

        if (
            typeof mimeType !== 'string' ||
            !allowedMimeTypes[mediaType].includes(mimeType)
        ) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Unsupported media MIME type',
                },
            });
        }

        if (purpose === 'profile' && mediaType !== 'image') {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Profile media must be an image',
                },
            });
        }

        if (
            !Number.isSafeInteger(fileSizeBytes) ||
            fileSizeBytes <= 0 ||
            fileSizeBytes > maxSizes[mediaType]
        ) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: `File size must be between 1 byte and ${maxSizes[mediaType]} bytes`,
                },
            });
        }

        const userId = q.user.sub;
        const storagePath =
            `${purpose}/${userId}/${randomUUID()}.${extensions[mimeType]}`;

        const mediaId = randomUUID();

        await db().query(
            `
            INSERT INTO social.media_objects (
                id,
                user_id,
                purpose,
                storage_path,
                media_type,
                mime_type,
                file_size_bytes,
                metadata,
                status,
                expires_at
            )
            VALUES (
                $1, $2, $3, $4, $5, $6, $7,
                '{}'::jsonb,
                'pending',
                now() + INTERVAL '24 hours'
            )
            `,
            [
                mediaId,
                userId,
                purpose,
                storagePath,
                mediaType,
                mimeType,
                fileSizeBytes,
            ]
        );

        const upload = await createUploadUrl({
            storagePath,
            mimeType,
            expiresIn: 300,
        });

        return s.status(201).json({
            mediaId,
            storagePath: upload.storagePath,
            uploadUrl: upload.uploadUrl,
            expiresIn: upload.expiresIn,
            maxFileSizeBytes: maxSizes[mediaType],
        });
    })
);


app.post(
    '/media/complete',
    asyncRoute(async (q, s) => {
        const { mediaId } = q.body || {};

        const uuidPattern =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

        if (typeof mediaId !== 'string' || !uuidPattern.test(mediaId)) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'A valid mediaId is required',
                },
            });
        }

        const result = await db().query(
            `
            SELECT
                id,
                storage_path,
                mime_type,
                file_size_bytes,
                status
            FROM social.media_objects
            WHERE id = $1
              AND user_id = $2
              AND status = 'pending'
              AND expires_at > now()
            `,
            [mediaId, q.user.sub]
        );

        if (!result.rowCount) {
            return s.status(404).json({
                error: {
                    code: 'MEDIA_NOT_FOUND',
                    message: 'Pending media upload not found or expired',
                },
            });
        }

        const media = result.rows[0];
        const actual = await getObjectMetadata(media.storage_path);

        if (!actual) {
            return s.status(409).json({
                error: {
                    code: 'UPLOAD_INCOMPLETE',
                    message: 'Uploaded object was not found in storage',
                },
            });
        }

        if (
            Number(actual.contentLength) !== Number(media.file_size_bytes) ||
            actual.contentType !== media.mime_type
        ) {
            return s.status(409).json({
                error: {
                    code: 'MEDIA_METADATA_MISMATCH',
                    message: 'Uploaded file size or MIME type does not match the upload request',
                },
            });
        }

        const updated = await db().query(
            `
            UPDATE social.media_objects
            SET
                status = 'ready',
                uploaded_at = now()
            WHERE id = $1
              AND user_id = $2
              AND status = 'pending'
              AND expires_at > now()
            RETURNING
                id,
                purpose,
                storage_path,
                media_type,
                mime_type,
                file_size_bytes,
                status,
                uploaded_at
            `,
            [mediaId, q.user.sub]
        );

        if (!updated.rowCount) {
            return s.status(409).json({
                error: {
                    code: 'MEDIA_STATE_CHANGED',
                    message: 'Media upload state changed. Please request a new upload if needed.',
                },
            });
        }

        return s.json({
            message: 'Media upload verified successfully',
            media: updated.rows[0],
        });
    })
);

// MEDIA_COMPLETE_ENDPOINT
app.get(
    '/stories/mine',
    asyncRoute(async (q, s) => {
        const result = await db().query(
            `
            SELECT
                st.id,
                st.user_id,
                st.media,
                st.caption,
                st.visibility,
                st.created_at,
                st.expires_at,

                (
                    SELECT COUNT(*)::int
                    FROM social.story_views sv
                    WHERE sv.story_id = st.id
                ) AS view_count

            FROM social.stories st

            WHERE st.user_id = $1
              AND st.expires_at > now()

            ORDER BY st.created_at DESC, st.id DESC
            LIMIT 100
            `,
            [q.user.sub]
        );

        return s.json({
            stories: result.rows
        });
    })
);

app.post(
    '/stories',
    asyncRoute(async (q, s) => {
        const caption = typeof q.body.caption === 'string'
            ? q.body.caption.trim()
            : null;

        const visibility = q.body.visibility ?? 'public';
        const media = q.body.media;

        if (!Array.isArray(media) || media.length < 1 || media.length > 10) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'A story must contain between 1 and 10 media items'
                }
            });
        }

        if (caption !== null && caption.length > 300) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Story caption cannot exceed 300 characters'
                }
            });
        }

        if (!['public', 'private'].includes(visibility)) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Visibility must be public or private'
                }
            });
        }

        const allowedMimeTypes = {
            image: [
                'image/jpeg',
                'image/png',
                'image/webp',
                'image/gif'
            ],
            video: [
                'video/mp4',
                'video/quicktime',
                'video/webm'
            ]
        };

        const userStoragePrefix = `story/${q.user.sub}/`;

        for (const item of media) {
            if (
                !item ||
                typeof item !== 'object' ||
                Array.isArray(item)
            ) {
                return s.status(400).json({
                    error: {
                        code: 'VALIDATION',
                        message: 'Each media item must be an object'
                    }
                });
            }

            if (!['image', 'video'].includes(item.type)) {
                return s.status(400).json({
                    error: {
                        code: 'VALIDATION',
                        message: 'Media type must be image or video'
                    }
                });
            }

            if (
                typeof item.storagePath !== 'string' ||
                !item.storagePath.startsWith(userStoragePrefix) ||
                item.storagePath.includes('..') ||
                item.storagePath.includes('\\')
            ) {
                return s.status(400).json({
                    error: {
                        code: 'VALIDATION',
                        message: 'Invalid story media storage path'
                    }
                });
            }

            if (
                typeof item.mimeType !== 'string' ||
                !allowedMimeTypes[item.type].includes(item.mimeType)
            ) {
                return s.status(400).json({
                    error: {
                        code: 'VALIDATION',
                        message: 'Unsupported story media MIME type'
                    }
                });
            }
        }

        const result = await db().query(
            `
            INSERT INTO social.stories (
                user_id,
                media,
                caption,
                visibility
            )
            VALUES ($1, $2::jsonb, $3, $4)
            RETURNING
                id,
                user_id,
                media,
                caption,
                visibility,
                created_at,
                expires_at
            `,
            [
                q.user.sub,
                JSON.stringify(media),
                caption,
                visibility
            ]
        );

        return s.status(201).json(result.rows[0]);
    })
);

app.post(
    '/stories/:id/view',
    asyncRoute(async (q, s) => {
        const storyId = q.params.id;

        if (
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(storyId)
        ) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Invalid story ID'
                }
            });
        }

        const result = await db().query(
            `
            WITH eligible AS (
                SELECT id, user_id
                FROM social.stories
                WHERE id = $1
                  AND expires_at > now()
                  AND (
                      visibility = 'public'
                      OR user_id = $2
                  )
            ),
            inserted AS (
                INSERT INTO social.story_views (
                    story_id,
                    viewer_id
                )
                SELECT id, $2
                FROM eligible
                WHERE user_id <> $2
                ON CONFLICT (story_id, viewer_id) DO NOTHING
                RETURNING id
            )
            SELECT
                e.id AS story_id,

                (
                    SELECT COUNT(*)::int
                    FROM social.story_views sv
                    WHERE sv.story_id = e.id
                ) + (
                    SELECT COUNT(*)::int
                    FROM inserted
                ) AS view_count,

                CASE
                    WHEN e.user_id = $2 THEN FALSE
                    ELSE (
                        EXISTS (
                            SELECT 1
                            FROM social.story_views sv
                            WHERE sv.story_id = e.id
                              AND sv.viewer_id = $2
                        )
                        OR EXISTS (
                            SELECT 1 FROM inserted
                        )
                    )
                END AS is_viewed_by_me,

                EXISTS (
                    SELECT 1 FROM inserted
                ) AS view_recorded

            FROM eligible e
            `,
            [storyId, q.user.sub]
        );

        if (!result.rowCount) {
            return s.status(404).json({
                error: {
                    code: 'STORY_NOT_FOUND',
                    message: 'Story not found or no longer available'
                }
            });
        }

        return s.json(result.rows[0]);
    })
);

app.delete(
    '/stories/:id',
    asyncRoute(async (q, s) => {
        const storyId = q.params.id;

        if (
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(storyId)
        ) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Invalid story ID'
                }
            });
        }

        const result = await db().query(
            `
            DELETE FROM social.stories
            WHERE id = $1
              AND user_id = $2
            RETURNING id
            `,
            [storyId, q.user.sub]
        );

        if (!result.rowCount) {
            return s.status(404).json({
                error: {
                    code: 'STORY_NOT_FOUND',
                    message: 'Story not found'
                }
            });
        }

        return s.json({
            message: 'Story deleted successfully',
            storyId: result.rows[0].id
        });
    })
);

function validateRideSettings(settings) {
    if (
        !settings ||
        typeof settings !== 'object' ||
        Array.isArray(settings)
    ) {
        return 'Settings must be a valid object';
    }

    const maxParticipants = settings.maxParticipants;

    if (
        maxParticipants !== undefined &&
        maxParticipants !== null &&
        (!Number.isInteger(maxParticipants) || maxParticipants < 1)
    ) {
        return 'maxParticipants must be a positive integer or null';
    }

    return null;
}

const RIDING_EXPERIENCE_LEVELS = [
    'beginner',
    'intermediate',
    'experienced',
    'expert'
];

const RIDING_STYLES = [
    'solo',
    'group',
    'touring',
    'weekend',
    'adventure',
    'off_road',
    'city'
];

function isValidPreferences(value) {
    return (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
    );
}

function validateProfileUpdate(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return 'Request body must be a valid object';
    }

    if (
        Object.hasOwn(body, 'displayName') &&
        (typeof body.displayName !== 'string' || !body.displayName.trim())
    ) {
        return 'Display name must be a non-empty string';
    }

    if (
        Object.hasOwn(body, 'bio') &&
        body.bio !== null &&
        typeof body.bio !== 'string'
    ) {
        return 'Bio must be a string or null';
    }

    if (
        Object.hasOwn(body, 'homeCity') &&
        body.homeCity !== null &&
        (typeof body.homeCity !== 'string' || !body.homeCity.trim())
    ) {
        return 'Home city must be a non-empty string or null';
    }

    if (
        Object.hasOwn(body, 'ridingExperience') &&
        body.ridingExperience !== null &&
        !RIDING_EXPERIENCE_LEVELS.includes(body.ridingExperience)
    ) {
        return 'Invalid riding experience level';
    }

    if (Object.hasOwn(body, 'ridingStyle')) {
        if (
            !Array.isArray(body.ridingStyle) ||
            body.ridingStyle.some(
                style => !RIDING_STYLES.includes(style)
            ) ||
            new Set(body.ridingStyle).size !== body.ridingStyle.length
        ) {
            return 'Riding styles must be a valid array of unique styles';
        }
    }

    if (
        Object.hasOwn(body, 'preferences') &&
        !isValidPreferences(body.preferences)
    ) {
        return 'Preferences must be a valid object';
    }

    if (
        Object.hasOwn(body, 'avatarUrl') &&
        body.avatarUrl !== null &&
        typeof body.avatarUrl !== 'string'
    ) {
        return 'Avatar URL must be a string or null';
    }

    return null;
}

// GET: Fetch current rider profile and onboarding status.
app.get('/profile/me', asyncRoute(async (q, s) => {
    const result = await db().query(
        `SELECT
            u.id,
            u.email,
            u.display_name AS "displayName",
            u.avatar_url AS "avatarUrl",
            p.bio,
            p.home_city AS "homeCity",
            p.riding_experience AS "ridingExperience",
            p.riding_style AS "ridingStyle",
            p.preferences,
            COALESCE(p.onboarding_completed, FALSE) AS "onboardingCompleted",
            p.onboarding_completed_at AS "onboardingCompletedAt"
        FROM identity.users u
        LEFT JOIN profiles.rider_profiles p
            ON p.user_id = u.id
        WHERE u.id = $1`,
        [q.user.sub]
    );

    if (!result.rows.length) {
        return s.status(404).json({
            error: {
                code: 'USER_NOT_FOUND',
                message: 'User profile not found'
            }
        });
    }

    return s.json(result.rows[0]);
}));

// PUT: Update only the fields supplied by the client.
app.put('/profile/me', asyncRoute(async (q, s) => {
    const body = q.body;
    const validationError = validateProfileUpdate(body);

    if (validationError) {
        return s.status(400).json({
            error: {
                code: 'VALIDATION',
                message: validationError
            }
        });
    }

    const client = await db().connect();

    try {
        await client.query('BEGIN');

        // Update identity fields only when supplied.
        if (
            Object.hasOwn(body, 'displayName') ||
            Object.hasOwn(body, 'avatarUrl')
        ) {
            const values = [q.user.sub];
            const updates = [];

            if (Object.hasOwn(body, 'displayName')) {
                values.push(body.displayName.trim());
                updates.push(`display_name = $${values.length}`);
            }

            if (Object.hasOwn(body, 'avatarUrl')) {
                values.push(body.avatarUrl);
                updates.push(`avatar_url = $${values.length}`);
            }

            updates.push('updated_at = now()');

            await client.query(
                `UPDATE identity.users
                 SET ${updates.join(', ')}
                 WHERE id = $1`,
                values
            );
        }

        // Update only profile fields supplied by the client.
        const profileFields = {
            bio: 'bio',
            homeCity: 'home_city',
            ridingExperience: 'riding_experience',
            ridingStyle: 'riding_style',
            preferences: 'preferences'
        };

        const columns = [];
        const values = [q.user.sub];

        for (const [key, column] of Object.entries(profileFields)) {
            if (!Object.hasOwn(body, key)) continue;

            let value = body[key];

            if (key === 'homeCity' && value !== null) {
                value = value.trim();
            }

            if (key === 'bio' && value !== null) {
                value = value.trim();
            }

            if (key === 'preferences') {
                value = JSON.stringify(value);
            }

            values.push(value);
            columns.push(`${column} = $${values.length}`);
        }

        if (columns.length) {
            const insertColumns = [
                'user_id',
                ...columns.map(item => item.split(' = ')[0])
            ];

            const insertValues = [
                '$1',
                ...values.slice(1).map((_, index) => `$${index + 2}`)
            ];

            const updateColumns = [
                ...columns,
                'updated_at = now()'
            ];

            await client.query(
                `INSERT INTO profiles.rider_profiles
                    (${insertColumns.join(', ')})
                 VALUES (${insertValues.join(', ')})
                 ON CONFLICT (user_id)
                 DO UPDATE SET ${updateColumns.join(', ')}`,
                values
            );
        }

        await client.query('COMMIT');

        const result = await client.query(
            `SELECT
                u.id,
                u.email,
                u.display_name AS "displayName",
                u.avatar_url AS "avatarUrl",
                p.bio,
                p.home_city AS "homeCity",
                p.riding_experience AS "ridingExperience",
                p.riding_style AS "ridingStyle",
                p.preferences,
                COALESCE(p.onboarding_completed, FALSE) AS "onboardingCompleted",
                p.onboarding_completed_at AS "onboardingCompletedAt"
             FROM identity.users u
             LEFT JOIN profiles.rider_profiles p
                ON p.user_id = u.id
             WHERE u.id = $1`,
            [q.user.sub]
        );

        return s.json(result.rows[0]);

    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}));

// PUT: Validate and complete rider onboarding atomically.
app.put('/profile/me/onboarding', asyncRoute(async (q, s) => {
    const body = q.body;

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return s.status(400).json({
            error: {
                code: 'VALIDATION',
                message: 'Request body must be a valid object'
            }
        });
    }

    const { displayName, homeCity, ridingExperience, ridingStyle } = body;

    if (
        typeof displayName !== 'string' ||
        !displayName.trim() ||
        displayName.trim().length > 80
    ) {
        return s.status(400).json({
            error: {
                code: 'VALIDATION',
                message: 'Display name is required and must be 80 characters or fewer'
            }
        });
    }

    if (
        typeof homeCity !== 'string' ||
        !homeCity.trim() ||
        homeCity.trim().length > 100
    ) {
        return s.status(400).json({
            error: {
                code: 'VALIDATION',
                message: 'A valid home city is required'
            }
        });
    }

    if (!RIDING_EXPERIENCE_LEVELS.includes(ridingExperience)) {
        return s.status(400).json({
            error: {
                code: 'VALIDATION',
                message: 'Select a valid riding experience level'
            }
        });
    }

    if (
        !Array.isArray(ridingStyle) ||
        ridingStyle.length === 0 ||
        ridingStyle.some(style => !RIDING_STYLES.includes(style)) ||
        new Set(ridingStyle).size !== ridingStyle.length
    ) {
        return s.status(400).json({
            error: {
                code: 'VALIDATION',
                message: 'Select at least one valid riding style'
            }
        });
    }

    if (
        body.bio !== undefined &&
        body.bio !== null &&
        typeof body.bio !== 'string'
    ) {
        return s.status(400).json({
            error: {
                code: 'VALIDATION',
                message: 'Bio must be a string or null'
            }
        });
    }

    const client = await db().connect();

    try {
        await client.query('BEGIN');

        const userResult = await client.query(
            `UPDATE identity.users
             SET display_name = $1,
                 updated_at = now()
             WHERE id = $2
             RETURNING id`,
            [displayName.trim(), q.user.sub]
        );

        if (!userResult.rows.length) {
            await client.query('ROLLBACK');

            return s.status(404).json({
                error: {
                    code: 'USER_NOT_FOUND',
                    message: 'User not found'
                }
            });
        }

        await client.query(
            `INSERT INTO profiles.rider_profiles (
                user_id,
                bio,
                home_city,
                riding_experience,
                riding_style,
                onboarding_completed,
                onboarding_completed_at
            )
            VALUES ($1, $2, $3, $4, $5, TRUE, now())
            ON CONFLICT (user_id)
            DO UPDATE SET
                bio = EXCLUDED.bio,
                home_city = EXCLUDED.home_city,
                riding_experience = EXCLUDED.riding_experience,
                riding_style = EXCLUDED.riding_style,
                onboarding_completed = TRUE,
                onboarding_completed_at = now(),
                updated_at = now()`,
            [
                q.user.sub,
                body.bio?.trim() || null,
                homeCity.trim(),
                ridingExperience,
                ridingStyle
            ]
        );

        await client.query('COMMIT');

        const result = await client.query(
            `SELECT
                u.id,
                u.email,
                u.display_name AS "displayName",
                u.avatar_url AS "avatarUrl",
                p.bio,
                p.home_city AS "homeCity",
                p.riding_experience AS "ridingExperience",
                p.riding_style AS "ridingStyle",
                p.preferences,
                p.onboarding_completed AS "onboardingCompleted",
                p.onboarding_completed_at AS "onboardingCompletedAt"
             FROM identity.users u
             JOIN profiles.rider_profiles p
                ON p.user_id = u.id
             WHERE u.id = $1`,
            [q.user.sub]
        );

        return s.json(result.rows[0]);

    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}));

app.get('/vehicles', asyncRoute(async (q, s) => s.json((await db().query('SELECT * FROM garage.vehicles WHERE user_id=$1 ORDER BY created_at DESC', [q.user.sub])).rows)));
app.post('/vehicles', asyncRoute(async (q, s) => {
    const b = q.body;
    if (!b.make || !b.model) return s.status(400).json({ error: { code: 'VALIDATION', message: 'make and model required' } });
    const r = await db().query('INSERT INTO garage.vehicles(user_id,vehicle_type,make,model,year,registration_label,odometer_km,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *', [q.user.sub, b.vehicleType || 'motorcycle', b.make, b.model, b.year || null, b.registrationLabel || null, b.odometerKm || null, b.metadata || {}]);
    s.status(201).json(r.rows[0])
}));

app.post('/rides', asyncRoute(async (q, s) => {
    const b = q.body;

    if (!b.title || !b.title.trim()) {
        return s.status(400).json({
            error: {
                code: 'VALIDATION',
                message: 'Title is required'
            }
        });
    }

    const settings = b.settings ?? {};
    const settingsError = validateRideSettings(settings);

    if (settingsError) {
        return s.status(400).json({
            error: {
                code: 'VALIDATION',
                message: settingsError
            }
        });
    }

    const client = await db().connect();

    try {
        await client.query('BEGIN');

        const result = await client.query(`
            INSERT INTO rides.rides (
                organiser_id,
                title,
                description,
                visibility,
                status,
                starts_at,
                settings
            )
            VALUES ($1, $2, $3, $4, 'draft', $5, $6)
            RETURNING *
        `, [
            q.user.sub,
            b.title.trim(),
            b.description || null,
            b.visibility || 'private',
            b.startsAt || null,
            JSON.stringify(settings)
        ]);

        await client.query(`
            INSERT INTO rides.ride_participants (
                ride_id,
                user_id,
                role,
                status
            )
            VALUES ($1, $2, 'organiser', 'accepted')
        `, [result.rows[0].id, q.user.sub]);

        await client.query('COMMIT');

        return s.status(201).json(result.rows[0]);

    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}));

app.post('/rides/:id/publish', asyncRoute(async (q, s) => {
    const r = await db().query(`
        UPDATE rides.rides
        SET
            status = 'published',
            updated_at = now()
        WHERE id = $1
        AND organiser_id = $2
        AND status = 'draft'
        RETURNING *
    `, [q.params.id, q.user.sub]);

    if (!r.rowCount) {
        const existing = await db().query(`
            SELECT id, status
            FROM rides.rides
            WHERE id = $1
            AND organiser_id = $2
        `, [q.params.id, q.user.sub]);

        if (!existing.rowCount) {
            return s.sendStatus(404);
        }

        return s.status(409).json({
            error: {
                code: 'INVALID_RIDE_STATUS',
                message: `Ride cannot be published from status: ${existing.rows[0].status}`
            }
        });
    }

    s.json({
        message: 'Ride published successfully',
        ride: r.rows[0]
    });
}));

// Update a draft ride
app.patch('/rides/:id', asyncRoute(async (q, s) => {
    const b = q.body;
    if (b.settings !== undefined) {
        const settingsError = validateRideSettings(b.settings);

        if (settingsError) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: settingsError
                }
            });
        }
    }
    if (b.title !== undefined && !b.title.trim()) {
        return s.status(400).json({
            error: {
                code: 'VALIDATION',
                message: 'Title cannot be empty'
            }
        });
    }

    if (
        b.visibility !== undefined &&
        !['public', 'private', 'restricted'].includes(b.visibility)
    ) {
        return s.status(400).json({
            error: {
                code: 'VALIDATION',
                message: 'Invalid ride visibility'
            }
        });
    }

    const r = await db().query(`
        UPDATE rides.rides
        SET
            title = CASE WHEN $3 THEN $4 ELSE title END,
            description = CASE WHEN $5 THEN $6 ELSE description END,
            visibility = CASE WHEN $7 THEN $8 ELSE visibility END,
            starts_at = CASE WHEN $9 THEN $10 ELSE starts_at END,
            settings = CASE
    WHEN $11 THEN COALESCE(settings, '{}'::jsonb) || $12::jsonb
    ELSE settings
END,
            updated_at = now()
        WHERE id = $1
          AND organiser_id = $2
          AND status = 'draft'
        RETURNING *
    `, [
        q.params.id,
        q.user.sub,
        b.title !== undefined,
        b.title,
        b.description !== undefined,
        b.description,
        b.visibility !== undefined,
        b.visibility,
        b.startsAt !== undefined,
        b.startsAt,
        b.settings !== undefined,
        b.settings ? JSON.stringify(b.settings) : null
    ]);

    if (!r.rowCount) {
        const existing = await db().query(
            `SELECT status FROM rides.rides
             WHERE id = $1 AND organiser_id = $2`,
            [q.params.id, q.user.sub]
        );

        if (!existing.rowCount) {
            return s.sendStatus(404);
        }

        return s.status(409).json({
            error: {
                code: 'RIDE_NOT_EDITABLE',
                message: `Only draft rides can be edited. Current status: ${existing.rows[0].status}`
            }
        });
    }

    return s.json({
        message: 'Ride updated successfully',
        ride: r.rows[0]
    });
}));

app.get('/rides', asyncRoute(async (q, s) => {
    const r = await db().query(`
        SELECT
            r.*,
            u.display_name AS organiser_name
        FROM rides.rides r
        JOIN identity.users u
            ON u.id = r.organiser_id
        WHERE
            r.visibility = 'public'
            OR r.organiser_id = $1
            OR EXISTS (
                SELECT 1
                FROM rides.ride_participants p
                WHERE p.ride_id = r.id
                AND p.user_id = $1
                AND p.status = 'accepted'
            )
        ORDER BY r.starts_at NULLS LAST
        LIMIT 100
    `, [q.user.sub]);

    s.json(r.rows);
}));
app.get('/rides/:id', asyncRoute(async (q, s) => {
    const r = await db().query(`
        SELECT
            ride.*,
            organiser.display_name AS organiser_name
        FROM rides.rides ride
        JOIN identity.users organiser
            ON organiser.id = ride.organiser_id
        WHERE ride.id = $1
        AND (
            ride.visibility = 'public'
            OR ride.organiser_id = $2
            OR EXISTS (
                SELECT 1
                FROM rides.ride_participants participant
                WHERE participant.ride_id = ride.id
                AND participant.user_id = $2
                AND participant.status = 'accepted'
            )
        )
    `, [q.params.id, q.user.sub]);

    if (!r.rowCount) {
        return s.sendStatus(404);
    }

    s.json(r.rows[0]);
}));

// List ride participants
app.get('/rides/:id/participants', asyncRoute(async (q, s) => {

    // 1. Verify ride and determine requester permissions
    const rideResult = await db().query(`
    SELECT id, organiser_id, settings
    FROM rides.rides
    WHERE id = $1
`, [q.params.id]);

    if (!rideResult.rowCount) {
        return s.status(404).json({
            error: {
                code: 'RIDE_NOT_FOUND',
                message: 'Ride not found'
            }
        });
    }

    const ride = rideResult.rows[0];

    const isOrganiser = ride.organiser_id === q.user.sub;

    // 2. Non-organisers must be accepted participants
    if (!isOrganiser) {
        const accessResult = await db().query(`
            SELECT id
            FROM rides.ride_participants
            WHERE ride_id = $1
              AND user_id = $2
              AND status = 'accepted'
        `, [q.params.id, q.user.sub]);

        if (!accessResult.rowCount) {
            return s.status(404).json({
                error: {
                    code: 'RIDE_NOT_FOUND',
                    message: 'Ride not found or you do not have access'
                }
            });
        }
    }

    // 3. Organiser sees all statuses.
    // Accepted riders see accepted participants only.
    const participantResult = await db().query(`
        SELECT
            p.id AS participant_id,
            p.user_id,
            p.role,
            p.status,
            p.joined_at,

            u.display_name,
            u.avatar_url,

            rp.bio,
            rp.home_city,
            rp.riding_experience,
            rp.riding_style,

            COALESCE(vehicle_data.vehicles, '[]'::jsonb)
                AS vehicles

        FROM rides.ride_participants p

        JOIN identity.users u
            ON u.id = p.user_id

        LEFT JOIN profiles.rider_profiles rp
            ON rp.user_id = p.user_id

        LEFT JOIN LATERAL (
            SELECT jsonb_agg(
                jsonb_build_object(
                    'id', v.id,
                    'vehicleType', v.vehicle_type,
                    'make', v.make,
                    'model', v.model,
                    'year', v.year
                )
                ORDER BY v.created_at DESC
            ) AS vehicles
            FROM garage.vehicles v
            WHERE v.user_id = p.user_id
        ) vehicle_data ON true

        WHERE p.ride_id = $1
          AND (
              $2::boolean = true
              OR p.status = 'accepted'
          )

        ORDER BY
            CASE WHEN p.role = 'organiser' THEN 0 ELSE 1 END,
            p.joined_at ASC
    `, [q.params.id, isOrganiser]);

    // 4. Return participant list
    // 4. Calculate participant capacity
    const acceptedParticipants = participantResult.rows.filter(
        participant => participant.status === 'accepted'
    ).length;

    const pendingRequests = isOrganiser
        ? participantResult.rows.filter(
            participant => participant.status === 'requested'
        ).length
        : undefined;

    const maxParticipants = Number(ride.settings?.maxParticipants) || null;

    const availableSlots = maxParticipants !== null
        ? Math.max(0, maxParticipants - acceptedParticipants)
        : null;

    // 5. Return participant list and capacity
    return s.json({
        rideId: q.params.id,
        maxParticipants,
        acceptedParticipants,
        pendingRequests,
        availableSlots,
        participants: participantResult.rows
    });
}));

app.post('/rides/:id/join', asyncRoute(async (q, s) => {
    const client = await db().connect();

    try {
        await client.query('BEGIN');

        // 1. Lock the ride to prevent concurrent joins exceeding capacity
        const rideResult = await client.query(`
            SELECT id, visibility, status, settings
            FROM rides.rides
            WHERE id = $1
            FOR UPDATE
        `, [q.params.id]);

        if (!rideResult.rowCount) {
            await client.query('ROLLBACK');

            return s.status(404).json({
                error: {
                    code: 'RIDE_NOT_FOUND',
                    message: 'Ride not found'
                }
            });
        }

        const ride = rideResult.rows[0];

        // 2. Check whether the user already has a participation record
        const existing = await client.query(`
            SELECT status
            FROM rides.ride_participants
            WHERE ride_id = $1 AND user_id = $2
        `, [ride.id, q.user.sub]);

        if (existing.rowCount) {
            await client.query('ROLLBACK');

            return s.status(409).json({
                error: {
                    code: 'ALREADY_PARTICIPATING',
                    message: 'You already have a participation record for this ride',
                    status: existing.rows[0].status
                }
            });
        }

        // 3. Only published rides accept join requests
        if (ride.status !== 'published') {
            await client.query('ROLLBACK');

            return s.status(409).json({
                error: {
                    code: 'RIDE_NOT_OPEN',
                    message: `Ride is not open for joining. Current status: ${ride.status}`
                }
            });
        }

        // 4. Validate maximum participant configuration
        const settings = ride.settings || {};
        const maxParticipants = settings.maxParticipants;

        if (
            maxParticipants !== undefined &&
            maxParticipants !== null &&
            (!Number.isInteger(maxParticipants) || maxParticipants < 1)
        ) {
            throw new Error('Invalid maxParticipants configuration for ride');
        }

        // 5. Check capacity for BOTH public and private rides
        if (maxParticipants !== undefined && maxParticipants !== null) {
            const countResult = await client.query(`
                SELECT COUNT(*)::int AS count
                FROM rides.ride_participants
                WHERE ride_id = $1
                  AND status = 'accepted'
            `, [ride.id]);

            const acceptedCount = countResult.rows[0].count;

            if (acceptedCount >= maxParticipants) {
                await client.query('ROLLBACK');

                return s.status(409).json({
                    error: {
                        code: 'RIDE_FULL',
                        message: 'This ride has reached its maximum participant capacity',
                        maxParticipants,
                        acceptedParticipants: acceptedCount
                    }
                });
            }
        }

        // 6. Determine participation status
        const participantStatus =
            ride.visibility === 'public' ? 'accepted' : 'requested';

        // 7. Create participation record
        const result = await client.query(`
            INSERT INTO rides.ride_participants
                (ride_id, user_id, role, status)
            VALUES ($1, $2, 'rider', $3)
            RETURNING *
        `, [ride.id, q.user.sub, participantStatus]);

        await client.query('COMMIT');

        return s.status(201).json({
            message: participantStatus === 'accepted'
                ? 'Successfully joined the ride'
                : 'Join request submitted successfully',
            participant: result.rows[0]
        });

    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}));

app.patch(
    '/rides/:id/participants/:userId/status',
    asyncRoute(async (q, s) => {
        const { status } = q.body;

        if (!['accepted', 'rejected'].includes(status)) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Status must be accepted or rejected'
                }
            });
        }

        const client = await db().connect();

        try {
            await client.query('BEGIN');

            // 1. Lock the ride and verify organiser ownership
            const rideResult = await client.query(`
                SELECT id, organiser_id, status, settings
                FROM rides.rides
                WHERE id = $1 AND organiser_id = $2
                FOR UPDATE
            `, [q.params.id, q.user.sub]);

            if (!rideResult.rowCount) {
                await client.query('ROLLBACK');

                return s.status(404).json({
                    error: {
                        code: 'REQUEST_NOT_FOUND',
                        message: 'Ride request not found or you do not have permission to manage it'
                    }
                });
            }

            const ride = rideResult.rows[0];

            // 2. Find the pending participant request
            const participantResult = await client.query(`
                SELECT *
                FROM rides.ride_participants
                WHERE ride_id = $1
                  AND user_id = $2
                  AND status = 'requested'
                  AND role = 'rider'
                FOR UPDATE
            `, [q.params.id, q.params.userId]);

            if (!participantResult.rowCount) {
                await client.query('ROLLBACK');

                return s.status(404).json({
                    error: {
                        code: 'REQUEST_NOT_FOUND',
                        message: 'Pending ride request not found'
                    }
                });
            }

            // 3. Check ride status before approving
            if (status === 'accepted' && ride.status !== 'published') {
                await client.query('ROLLBACK');

                return s.status(409).json({
                    error: {
                        code: 'RIDE_NOT_OPEN',
                        message: `Cannot approve requests for a ride with status: ${ride.status}`
                    }
                });
            }

            // 4. Check participant capacity before approval
            if (status === 'accepted') {
                const settings = ride.settings || {};
                const maxParticipants = settings.maxParticipants;

                if (
                    maxParticipants !== undefined &&
                    maxParticipants !== null &&
                    (!Number.isInteger(maxParticipants) || maxParticipants < 1)
                ) {
                    throw new Error('Invalid maxParticipants configuration for ride');
                }

                if (maxParticipants !== undefined && maxParticipants !== null) {
                    const countResult = await client.query(`
                        SELECT COUNT(*)::int AS count
                        FROM rides.ride_participants
                        WHERE ride_id = $1
                          AND status = 'accepted'
                    `, [q.params.id]);

                    const acceptedCount = countResult.rows[0].count;

                    if (acceptedCount >= maxParticipants) {
                        await client.query('ROLLBACK');

                        return s.status(409).json({
                            error: {
                                code: 'RIDE_FULL',
                                message: 'This ride has reached its maximum participant capacity',
                                maxParticipants,
                                acceptedParticipants: acceptedCount
                            }
                        });
                    }
                }
            }

            // 5. Update the participant request
            const updateResult = await client.query(`
                UPDATE rides.ride_participants
                SET status = $1
                WHERE ride_id = $2
                  AND user_id = $3
                  AND status = 'requested'
                  AND role = 'rider'
                RETURNING *
            `, [status, q.params.id, q.params.userId]);

            await client.query('COMMIT');

            return s.json({
                message: `Ride request ${status}`,
                participant: updateResult.rows[0]
            });

        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    })
);

app.patch(
    '/rides/:id/participants/:userId/role',
    asyncRoute(async (q, s) => {
        const { role } = q.body;

        // 1. Validate requested role
        if (!['head', 'tail', 'rider'].includes(role)) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Role must be head, tail or rider'
                }
            });
        }

        const client = await db().connect();

        try {
            await client.query('BEGIN');

            // 2. Lock ride and verify organiser ownership
            const rideResult = await client.query(`
                SELECT id, organiser_id
                FROM rides.rides
                WHERE id = $1
                  AND organiser_id = $2
                FOR UPDATE
            `, [q.params.id, q.user.sub]);

            if (!rideResult.rowCount) {
                await client.query('ROLLBACK');

                return s.status(404).json({
                    error: {
                        code: 'RIDE_NOT_FOUND',
                        message: 'Ride not found or you do not have permission'
                    }
                });
            }

            // 3. Find the accepted participant
            const participantResult = await client.query(`
                SELECT id, user_id, role, status
                FROM rides.ride_participants
                WHERE ride_id = $1
                  AND user_id = $2
                  AND status = 'accepted'
                  AND role IN ('rider', 'head', 'tail')
                FOR UPDATE
            `, [q.params.id, q.params.userId]);

            if (!participantResult.rowCount) {
                await client.query('ROLLBACK');

                return s.status(404).json({
                    error: {
                        code: 'PARTICIPANT_NOT_FOUND',
                        message: 'Accepted rider not found'
                    }
                });
            }

            // 4. If assigning Head or Tail, demote the previous holder
            if (role === 'head' || role === 'tail') {
                await client.query(`
                    UPDATE rides.ride_participants
                    SET role = 'rider'
                    WHERE ride_id = $1
                      AND role = $2
                      AND status = 'accepted'
                      AND user_id <> $3
                `, [q.params.id, role, q.params.userId]);
            }

            // 5. Update target participant
            const updateResult = await client.query(`
                UPDATE rides.ride_participants
                SET role = $1
                WHERE ride_id = $2
                  AND user_id = $3
                  AND status = 'accepted'
                RETURNING *
            `, [role, q.params.id, q.params.userId]);

            await client.query('COMMIT');

            return s.json({
                message: `Participant role updated to ${role}`,
                participant: updateResult.rows[0]
            });

        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    })
);

app.delete(
    '/rides/:id/participants/:userId',
    asyncRoute(async (q, s) => {
        const client = await db().connect();

        try {
            await client.query('BEGIN');

            // 1. Lock ride and verify organiser ownership
            const rideResult = await client.query(`
                SELECT id, organiser_id, status
                FROM rides.rides
                WHERE id = $1
                  AND organiser_id = $2
                FOR UPDATE
            `, [q.params.id, q.user.sub]);

            if (!rideResult.rowCount) {
                await client.query('ROLLBACK');

                return s.status(404).json({
                    error: {
                        code: 'RIDE_NOT_FOUND',
                        message: 'Ride not found or you do not have permission'
                    }
                });
            }

            // 2. Prevent organiser from removing themselves
            if (q.params.userId === q.user.sub) {
                await client.query('ROLLBACK');

                return s.status(400).json({
                    error: {
                        code: 'INVALID_OPERATION',
                        message: 'Organiser cannot remove themselves from the ride'
                    }
                });
            }

            // 3. Find accepted participant
            const participantResult = await client.query(`
                SELECT id, user_id, role, status
                FROM rides.ride_participants
                WHERE ride_id = $1
                  AND user_id = $2
                  AND status = 'accepted'
                FOR UPDATE
            `, [q.params.id, q.params.userId]);

            if (!participantResult.rowCount) {
                await client.query('ROLLBACK');

                return s.status(404).json({
                    error: {
                        code: 'PARTICIPANT_NOT_FOUND',
                        message: 'Accepted participant not found'
                    }
                });
            }

            const participant = participantResult.rows[0];

            // 4. Remove participation record only
            await client.query(`
                DELETE FROM rides.ride_participants
                WHERE ride_id = $1
                  AND user_id = $2
                  AND status = 'accepted'
            `, [q.params.id, q.params.userId]);

            await client.query('COMMIT');

            return s.json({
                message: 'Participant removed successfully',
                removedParticipant: {
                    userId: participant.user_id,
                    previousRole: participant.role
                }
            });

        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    })
);

// Cancel a published ride
app.post('/rides/:id/cancel', asyncRoute(async (q, s) => {
    const r = await db().query(`
        UPDATE rides.rides
        SET
            status = 'cancelled',
            updated_at = now()
        WHERE id = $1
          AND organiser_id = $2
          AND status = 'published'
        RETURNING *
    `, [q.params.id, q.user.sub]);

    if (!r.rowCount) {
        const existing = await db().query(
            `SELECT status FROM rides.rides
             WHERE id = $1 AND organiser_id = $2`,
            [q.params.id, q.user.sub]
        );

        if (!existing.rowCount) {
            return s.sendStatus(404);
        }

        return s.status(409).json({
            error: {
                code: 'INVALID_RIDE_STATUS',
                message: `Ride cannot be cancelled from status: ${existing.rows[0].status}`
            }
        });
    }

    return s.json({
        message: 'Ride cancelled successfully',
        ride: r.rows[0]
    });
}));

// Mark a published ride as completed
app.post('/rides/:id/complete', asyncRoute(async (q, s) => {
    const r = await db().query(`
        UPDATE rides.rides
        SET
            status = 'completed',
            updated_at = now()
        WHERE id = $1
          AND organiser_id = $2
          AND status = 'published'
        RETURNING *
    `, [q.params.id, q.user.sub]);

    if (!r.rowCount) {
        const existing = await db().query(
            `SELECT status FROM rides.rides
             WHERE id = $1 AND organiser_id = $2`,
            [q.params.id, q.user.sub]
        );

        if (!existing.rowCount) {
            return s.sendStatus(404);
        }

        return s.status(409).json({
            error: {
                code: 'INVALID_RIDE_STATUS',
                message: `Ride cannot be completed from status: ${existing.rows[0].status}`
            }
        });
    }

    return s.json({
        message: 'Ride completed successfully',
        ride: r.rows[0]
    });
}));


app.get(
    '/rides/:id/participants/requests',
    asyncRoute(async (q, s) => {
        // 1. Verify ride ownership
        const ride = await db().query(`
            SELECT id
            FROM rides.rides
            WHERE id = $1
              AND organiser_id = $2
        `, [q.params.id, q.user.sub]);

        if (!ride.rowCount) {
            return s.sendStatus(404);
        }

        // 2. Fetch pending requests with rider profiles and vehicles
        const requests = await db().query(`
            SELECT
                p.id AS participant_id,
                p.user_id,
                p.status,
                p.joined_at,
                u.display_name,
                u.avatar_url,
                rp.bio,
                rp.home_city,
                rp.riding_experience,
                rp.riding_style,
                COALESCE(vehicle_data.vehicles, '[]'::jsonb) AS vehicles
            FROM rides.ride_participants p
            JOIN identity.users u
                ON u.id = p.user_id
            LEFT JOIN profiles.rider_profiles rp
                ON rp.user_id = p.user_id
            LEFT JOIN LATERAL (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'id', v.id,
                        'vehicleType', v.vehicle_type,
                        'make', v.make,
                        'model', v.model,
                        'year', v.year
                    )
                    ORDER BY v.created_at DESC
                ) AS vehicles
                FROM garage.vehicles v
                WHERE v.user_id = p.user_id
            ) vehicle_data ON true
            WHERE p.ride_id = $1
              AND p.status = 'requested'
            ORDER BY p.joined_at ASC
        `, [q.params.id]);

        // 3. Return structured response
        return s.json({
            rideId: q.params.id,
            pendingRequests: requests.rowCount,
            requests: requests.rows
        });
    })
);

app.post('/rides/:id/location', asyncRoute(async (q, s) => {
    const b = q.body;
    if (typeof b.lat !== 'number' || typeof b.lng !== 'number') return s.status(400).json({ error: { code: 'VALIDATION', message: 'lat and lng required' } });
    const p = await db().query(`SELECT 1 FROM rides.ride_participants WHERE ride_id=$1 AND user_id=$2 AND status='accepted'`, [q.params.id, q.user.sub]); if (!p.rowCount) return s.sendStatus(403);
    await db().query('INSERT INTO rides.location_events(ride_id,user_id,location,accuracy_m,speed_mps,heading,recorded_at) VALUES($1,$2,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,$5,$6,$7,$8)', [q.params.id, q.user.sub, b.lng, b.lat, b.accuracyM || null, b.speedMps || null, b.heading || null, b.recordedAt || new Date()]);
    s.status(202).json({ accepted: true })
}));

app.post('/safety/sos', asyncRoute(async (q, s) => {
    const b = q.body;
    const r = await db().query(`INSERT INTO safety.sos_events(ride_id,user_id,location,message,status) VALUES($1,$2,CASE WHEN $3::float IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($4,$3),4326)::geography END,$5,'created') RETURNING id,status,created_at`, [b.rideId || null, q.user.sub, b.lat ?? null, b.lng ?? null, b.message || null]);
    s.status(202).json({ event: r.rows[0], delivery: 'not_configured', warning: 'This records an SOS request; it does not contact emergency services.' })
}));

app.get('/journeys', asyncRoute(async (q, s) => s.json((await db().query('SELECT * FROM journeys.journeys WHERE user_id=$1 ORDER BY started_at DESC NULLS LAST', [q.user.sub])).rows)));

app.post('/journeys', asyncRoute(async (q, s) => {
    const b = q.body;
    if (!b.title) return s.status(400).json({ error: { code: 'VALIDATION', message: 'title required' } });
    const r = await db().query('INSERT INTO journeys.journeys(user_id,title,ride_id,started_at,ended_at,distance_km,duration_seconds,summary) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *', [q.user.sub, b.title, b.rideId || null, b.startedAt || null, b.endedAt || null, b.distanceKm || null, b.durationSeconds || null, b.summary || {}]);
    s.status(201).json(r.rows[0])
}));

app.get('/expenses', asyncRoute(async (q, s) => s.json((await db().query('SELECT * FROM finance.expenses WHERE created_by=$1 ORDER BY occurred_at DESC', [q.user.sub])).rows)));

app.post('/expenses', asyncRoute(async (q, s) => {
    const b = q.body;
    if (!b.description || !Number.isInteger(b.amountMinor) || b.amountMinor < 0 || ! /^[A-Z]{3}$/.test(b.currency || '')) return s.status(400).json({ error: { code: 'VALIDATION', message: 'description, non-negative amountMinor and ISO currency required' } });
    const c = await db().connect();
    try {
        await c.query('BEGIN');
        const r = await c.query('INSERT INTO finance.expenses(ride_id,created_by,description,amount_minor,currency,category) VALUES($1,$2,$3,$4,$5,$6) RETURNING *', [b.rideId || null, q.user.sub, b.description, b.amountMinor, b.currency, b.category || null]);
        const splits = b.splits || [{ userId: q.user.sub, amountMinor: b.amountMinor }];
        if (splits.reduce((a, x) => a + x.amountMinor, 0) !== b.amountMinor) throw Object.assign(new Error('Splits must equal expense total'), { status: 400 });
        for (const x of splits) await c.query('INSERT INTO finance.expense_splits(expense_id,user_id,amount_minor) VALUES($1,$2,$3)', [r.rows[0].id, x.userId, x.amountMinor]);
        await c.query('COMMIT');
        s.status(201).json(r.rows[0])
    } catch (e) {
        await c.query('ROLLBACK');
        throw e
    } finally {
        c.release()
    }
}));

const isValidUuid = (value) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

// Like a post.
app.post(
    '/posts/:id/like',
    asyncRoute(async (q, s) => {
        const postId = q.params.id;
        const userId = q.user.sub;

        if (!isValidUuid(postId)) {
            return s.status(400).json({
                error: {
                    code: 'INVALID_POST_ID',
                    message: 'Invalid post ID'
                }
            });
        }

        const result = await db().query(
            `
            WITH accessible_post AS (
                SELECT id
                FROM social.posts
                WHERE id = $1
                  AND (visibility = 'public' OR user_id = $2)
            ),
            inserted AS (
                INSERT INTO social.post_likes (post_id, user_id)
                SELECT id, $2
                FROM accessible_post
                ON CONFLICT (post_id, user_id) DO NOTHING
                RETURNING id
            )
            SELECT
                EXISTS(SELECT 1 FROM accessible_post) AS can_access,
                (
                    EXISTS(
                        SELECT 1
                        FROM social.post_likes
                        WHERE post_id = $1 AND user_id = $2
                    )
                    OR EXISTS(SELECT 1 FROM inserted)
                ) AS is_liked
            `,
            [postId, userId]
        );

        if (!result.rows[0].can_access) {
            return s.status(404).json({
                error: {
                    code: 'POST_NOT_FOUND',
                    message: 'Post not found'
                }
            });
        }

        return s.json({
            postId,
            isLiked: result.rows[0].is_liked
        });
    })
);

// Unlike a post.
app.delete(
    '/posts/:id/like',
    asyncRoute(async (q, s) => {
        const postId = q.params.id;
        const userId = q.user.sub;

        if (!isValidUuid(postId)) {
            return s.status(400).json({
                error: {
                    code: 'INVALID_POST_ID',
                    message: 'Invalid post ID'
                }
            });
        }

        const accessible = await db().query(
            `
            SELECT id
            FROM social.posts
            WHERE id = $1
              AND (visibility = 'public' OR user_id = $2)
            `,
            [postId, userId]
        );

        if (!accessible.rowCount) {
            return s.status(404).json({
                error: {
                    code: 'POST_NOT_FOUND',
                    message: 'Post not found'
                }
            });
        }

        await db().query(
            'DELETE FROM social.post_likes WHERE post_id = $1 AND user_id = $2',
            [postId, userId]
        );

        return s.json({
            postId,
            isLiked: false
        });
    })
);

// Fetch comments for a post.
app.get(
    '/posts/:id/comments',
    asyncRoute(async (q, s) => {
        const postId = q.params.id;

        if (!isValidUuid(postId)) {
            return s.status(400).json({
                error: {
                    code: 'INVALID_POST_ID',
                    message: 'Invalid post ID'
                }
            });
        }

        const requestedLimit = Number.parseInt(q.query.limit, 10);
        const limit = Number.isNaN(requestedLimit)
            ? 20
            : Math.min(Math.max(requestedLimit, 1), 50);

        let cursorDate = null;
        let cursorId = null;

        if (q.query.cursor) {
            try {
                const cursor = JSON.parse(
                    Buffer.from(q.query.cursor, 'base64url').toString('utf8')
                );

                if (
                    !cursor.createdAt ||
                    Number.isNaN(Date.parse(cursor.createdAt)) ||
                    !isValidUuid(cursor.id)
                ) {
                    throw new Error('Invalid cursor');
                }

                cursorDate = cursor.createdAt;
                cursorId = cursor.id;
            } catch {
                return s.status(400).json({
                    error: {
                        code: 'INVALID_CURSOR',
                        message: 'The comments cursor is invalid'
                    }
                });
            }
        }

        const post = await db().query(
            `
            SELECT id
            FROM social.posts
            WHERE id = $1
              AND (visibility = 'public' OR user_id = $2)
            `,
            [postId, q.user.sub]
        );

        if (!post.rowCount) {
            return s.status(404).json({
                error: {
                    code: 'POST_NOT_FOUND',
                    message: 'Post not found'
                }
            });
        }

        const result = await db().query(
            `
            SELECT
                c.id,
                c.post_id,
                c.user_id,
                c.parent_comment_id,
                c.body,
                c.created_at,
                c.updated_at,
                u.display_name AS author_name
            FROM social.post_comments c
            JOIN identity.users u ON u.id = c.user_id
            WHERE c.post_id = $1
              AND (
                  $2::timestamptz IS NULL
                  OR (c.created_at, c.id) > ($2::timestamptz, $3::uuid)
              )
            ORDER BY c.created_at ASC, c.id ASC
            LIMIT $4
            `,
            [postId, cursorDate, cursorId, limit + 1]
        );

        const hasMore = result.rows.length > limit;
        const comments = result.rows.slice(0, limit);
        const lastComment = comments[comments.length - 1];

        const nextCursor = hasMore && lastComment
            ? Buffer.from(
                JSON.stringify({
                    createdAt: lastComment.created_at,
                    id: lastComment.id
                })
            ).toString('base64url')
            : null;

        return s.json({
            comments,
            pagination: {
                limit,
                hasMore,
                nextCursor
            }
        });
    })
);

// Create a comment or reply.
app.post(
    '/posts/:id/comments',
    asyncRoute(async (q, s) => {
        const postId = q.params.id;
        const { body, parentCommentId } = q.body;

        if (!isValidUuid(postId)) {
            return s.status(400).json({
                error: {
                    code: 'INVALID_POST_ID',
                    message: 'Invalid post ID'
                }
            });
        }

        if (
            typeof body !== 'string' ||
            !body.trim() ||
            body.trim().length > 2000
        ) {
            return s.status(400).json({
                error: {
                    code: 'INVALID_COMMENT',
                    message: 'Comment must contain between 1 and 2000 characters'
                }
            });
        }

        if (
            parentCommentId !== undefined &&
            parentCommentId !== null &&
            !isValidUuid(parentCommentId)
        ) {
            return s.status(400).json({
                error: {
                    code: 'INVALID_PARENT_COMMENT',
                    message: 'Invalid parent comment ID'
                }
            });
        }

        const post = await db().query(
            `
            SELECT id
            FROM social.posts
            WHERE id = $1
              AND (visibility = 'public' OR user_id = $2)
            `,
            [postId, q.user.sub]
        );

        if (!post.rowCount) {
            return s.status(404).json({
                error: {
                    code: 'POST_NOT_FOUND',
                    message: 'Post not found'
                }
            });
        }

        if (parentCommentId) {
            const parent = await db().query(
                `
                SELECT id
                FROM social.post_comments
                WHERE id = $1
                  AND post_id = $2
                `,
                [parentCommentId, postId]
            );

            if (!parent.rowCount) {
                return s.status(400).json({
                    error: {
                        code: 'INVALID_PARENT_COMMENT',
                        message: 'Parent comment does not belong to this post'
                    }
                });
            }
        }

                const result = await db().query(
            `
            WITH inserted AS (
                INSERT INTO social.post_comments (
                    post_id,
                    user_id,
                    parent_comment_id,
                    body
                )
                VALUES ($1, $2, $3, $4)
                RETURNING *
            )
            SELECT
                inserted.*,
                u.display_name AS author_name
            FROM inserted
            JOIN identity.users u ON u.id = inserted.user_id
            `,
            [
                postId,
                q.user.sub,
                parentCommentId || null,
                body.trim()
            ]
        );

        return s.status(201).json(result.rows[0]);
    })
);


app.get(
    '/posts',
    asyncRoute(async (q, s) => {
        const requestedLimit = Number.parseInt(q.query.limit, 10);
        const limit = Number.isNaN(requestedLimit)
            ? 20
            : Math.min(Math.max(requestedLimit, 1), 50);

        let cursorDate = null;
        let cursorId = null;

        if (q.query.cursor) {
            try {
                const cursor = JSON.parse(
                    Buffer.from(q.query.cursor, 'base64url').toString('utf8')
                );

                if (
                    !cursor.createdAt ||
                    Number.isNaN(Date.parse(cursor.createdAt)) ||
                    !isValidUuid(cursor.id)
                ) {
                    throw new Error('Invalid cursor');
                }

                cursorDate = cursor.createdAt;
                cursorId = cursor.id;
            } catch {
                return s.status(400).json({
                    error: {
                        code: 'INVALID_CURSOR',
                        message: 'The Feed cursor is invalid'
                    }
                });
            }
        }

        const result = await db().query(
            `
            SELECT
                p.id,
                p.user_id AS author_id,
                p.body,
                p.media,
                p.visibility,
                p.created_at,
                u.display_name AS author_name,

                (
                    SELECT COUNT(*)::int
                    FROM social.post_likes pl
                    WHERE pl.post_id = p.id
                ) AS like_count,

                (
                    SELECT COUNT(*)::int
                    FROM social.post_comments pc
                    WHERE pc.post_id = p.id
                ) AS comment_count,

                EXISTS (
                    SELECT 1
                    FROM social.post_likes pl
                    WHERE pl.post_id = p.id
                      AND pl.user_id = $1
                ) AS is_liked_by_me

            FROM social.posts p
            JOIN identity.users u ON u.id = p.user_id

            WHERE (
                p.visibility = 'public'
                OR p.user_id = $1
            )
            AND (
                $2::timestamptz IS NULL
                OR (p.created_at, p.id) < ($2::timestamptz, $3::uuid)
            )

            ORDER BY p.created_at DESC, p.id DESC
            LIMIT $4
            `,
            [q.user.sub, cursorDate, cursorId, limit + 1]
        );

        const hasMore = result.rows.length > limit;
        const posts = result.rows.slice(0, limit);
        const lastPost = posts[posts.length - 1];

        const nextCursor = hasMore && lastPost
            ? Buffer.from(
                JSON.stringify({
                    createdAt: lastPost.created_at,
                    id: lastPost.id
                })
            ).toString('base64url')
            : null;

        return s.json({
            posts,
            pagination: {
                limit,
                hasMore,
                nextCursor
            }
        });
    })
);



app.post(
    '/posts',
    asyncRoute(async (q, s) => {
        const body = typeof q.body.body === 'string'
            ? q.body.body.trim()
            : '';

        const visibility = q.body.visibility ?? 'public';
        const media = q.body.media ?? [];

        // Validate post text
        if (!body) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Post body is required'
                }
            });
        }

        if (body.length > 2000) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Post body cannot exceed 2000 characters'
                }
            });
        }

        // Validate visibility
        if (!['public', 'private'].includes(visibility)) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Visibility must be public or private'
                }
            });
        }

        // Validate media collection
        if (!Array.isArray(media) || media.length > 10) {
            return s.status(400).json({
                error: {
                    code: 'VALIDATION',
                    message: 'Media must be an array containing at most 10 items'
                }
            });
        }

        const allowedMimeTypes = {
            image: [
                'image/jpeg',
                'image/png',
                'image/webp',
                'image/gif'
            ],
            video: [
                'video/mp4',
                'video/quicktime',
                'video/webm'
            ]
        };

        const userStoragePrefix = `posts/${q.user.sub}/`;

        for (const item of media) {
            if (
                !item ||
                typeof item !== 'object' ||
                Array.isArray(item)
            ) {
                return s.status(400).json({
                    error: {
                        code: 'VALIDATION',
                        message: 'Each media item must be an object'
                    }
                });
            }

            if (!['image', 'video'].includes(item.type)) {
                return s.status(400).json({
                    error: {
                        code: 'VALIDATION',
                        message: 'Media type must be image or video'
                    }
                });
            }

            if (
                typeof item.storagePath !== 'string' ||
                !item.storagePath.startsWith(userStoragePrefix) ||
                item.storagePath.includes('..') ||
                item.storagePath.includes('\\')
            ) {
                return s.status(400).json({
                    error: {
                        code: 'VALIDATION',
                        message: 'Invalid media storage path'
                    }
                });
            }

            if (
                typeof item.mimeType !== 'string' ||
                !allowedMimeTypes[item.type].includes(item.mimeType)
            ) {
                return s.status(400).json({
                    error: {
                        code: 'VALIDATION',
                        message: 'Unsupported media MIME type'
                    }
                });
            }

            if (
                item.thumbnailPath !== undefined &&
                item.thumbnailPath !== null &&
                (
                    typeof item.thumbnailPath !== 'string' ||
                    !item.thumbnailPath.startsWith(userStoragePrefix) ||
                    item.thumbnailPath.includes('..') ||
                    item.thumbnailPath.includes('\\')
                )
            ) {
                return s.status(400).json({
                    error: {
                        code: 'VALIDATION',
                        message: 'Invalid media thumbnail path'
                    }
                });
            }

            for (const dimension of ['width', 'height']) {
                if (
                    item[dimension] !== undefined &&
                    (
                        !Number.isInteger(item[dimension]) ||
                        item[dimension] <= 0
                    )
                ) {
                    return s.status(400).json({
                        error: {
                            code: 'VALIDATION',
                            message: `Media ${dimension} must be a positive integer`
                        }
                    });
                }
            }

            if (
                item.durationSeconds !== undefined &&
                (
                    item.type !== 'video' ||
                    typeof item.durationSeconds !== 'number' ||
                    !Number.isFinite(item.durationSeconds) ||
                    item.durationSeconds <= 0
                )
            ) {
                return s.status(400).json({
                    error: {
                        code: 'VALIDATION',
                        message: 'Invalid video duration'
                    }
                });
            }
        }

        // Verify that every attached media object belongs to this rider,
        // is ready, and was uploaded for the post purpose.
        if (media.length > 0) {
            const mediaIds = media.map((item) => item.mediaId);

            if (
                mediaIds.some((id) =>
                    typeof id !== 'string' ||
                    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
                ) ||
                new Set(mediaIds).size !== mediaIds.length
            ) {
                return s.status(400).json({
                    error: {
                        code: 'VALIDATION',
                        message: 'Every post media item must have a unique valid mediaId'
                    }
                });
            }

            const verifiedMedia = await db().query(
                `
                SELECT id, storage_path, media_type, mime_type
                FROM social.media_objects
                WHERE id = ANY($1::uuid[])
                  AND user_id = $2
                  AND purpose = 'post'
                  AND status = 'ready'
                  AND expires_at > now()
                `,
                [mediaIds, q.user.sub]
            );

            if (verifiedMedia.rowCount !== media.length) {
                return s.status(400).json({
                    error: {
                        code: 'INVALID_MEDIA',
                        message: 'One or more media uploads are invalid, expired, or not ready'
                    }
                });
            }

            const verifiedById = new Map(
                verifiedMedia.rows.map((item) => [item.id, item])
            );

            for (const item of media) {
                const stored = verifiedById.get(item.mediaId);

                if (
                    !stored ||
                    stored.storage_path !== item.storagePath ||
                    stored.media_type !== item.type ||
                    stored.mime_type !== item.mimeType
                ) {
                    return s.status(400).json({
                        error: {
                            code: 'INVALID_MEDIA',
                            message: 'Post media metadata does not match the verified upload'
                        }
                    });
                }
            }
        }

        const result = await db().query(
            `
            WITH inserted AS (
                INSERT INTO social.posts (
                    user_id,
                    body,
                    media,
                    visibility
                )
                VALUES ($1, $2, $3::jsonb, $4)
                RETURNING *
            )
            SELECT
                p.id,
                p.user_id,
                p.body,
                p.media,
                p.visibility,
                p.created_at,
                u.display_name AS author_name,
                0::int AS like_count,
                0::int AS comment_count,
                FALSE AS is_liked_by_me
            FROM inserted p
            JOIN identity.users u ON u.id = p.user_id
            `,
            [
                q.user.sub,
                body,
                JSON.stringify(media),
                visibility
            ]
        );

        return s.status(201).json(result.rows[0]);
    })
);


app.get('/clubs', asyncRoute(async (q, s) => s.json((await db().query(`SELECT * FROM social.clubs WHERE visibility='public' ORDER BY created_at DESC`)).rows)));

app.post('/clubs', asyncRoute(async (q, s) => {
    if (!q.body.name) return s.status(400).json({ error: { code: 'VALIDATION', message: 'name required' } });
    const r = await db().query('INSERT INTO social.clubs(owner_id,name,description,visibility) VALUES($1,$2,$3,$4) RETURNING *', [q.user.sub, q.body.name, q.body.description || null, q.body.visibility || 'public']);
    s.status(201).json(r.rows[0])
}));

app.get('/notifications', asyncRoute(async (q, s) => s.json((await db().query('SELECT * FROM messaging.notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [q.user.sub])).rows)));

app.patch('/notifications/:id/read', asyncRoute(async (q, s) => {
    const r = await db().query('UPDATE messaging.notifications SET read_at=now() WHERE id=$1 AND user_id=$2 RETURNING *', [q.params.id, q.user.sub]);
    if (!r.rowCount) return s.sendStatus(404);
    s.json(r.rows[0])
}));

app.get(
    '/admin/overview',
    requireRole('admin'),
    asyncRoute(async (q, s) => {
        const r = await db().query(`
            SELECT
                (SELECT count(*) FROM identity.users) users,
                (SELECT count(*) FROM rides.rides) rides,
                (SELECT count(*) FROM social.posts) posts
        `);

        s.json({
            overview: r.rows[0]
        });
    })
);
errors(app); app.listen(process.env.PORT || 3002, () => console.log('domain listening'));






