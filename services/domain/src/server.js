const express = require('express');
const { db, auth, requireRole, asyncRoute, errors } = require('../shared/src');
const app = express(); app.use(express.json({ limit: '2mb' })); app.get('/health', (q, s) => s.json({ service: 'domain', status: 'ok' }));
app.use(auth);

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
app.post('/vehicles', asyncRoute(async (q, s) => { const b = q.body; if (!b.make || !b.model) return s.status(400).json({ error: { code: 'VALIDATION', message: 'make and model required' } }); const r = await db().query('INSERT INTO garage.vehicles(user_id,vehicle_type,make,model,year,registration_label,odometer_km,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *', [q.user.sub, b.vehicleType || 'motorcycle', b.make, b.model, b.year || null, b.registrationLabel || null, b.odometerKm || null, b.metadata || {}]); s.status(201).json(r.rows[0]) }));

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

app.post('/rides/:id/location', asyncRoute(async (q, s) => { const b = q.body; if (typeof b.lat !== 'number' || typeof b.lng !== 'number') return s.status(400).json({ error: { code: 'VALIDATION', message: 'lat and lng required' } }); const p = await db().query(`SELECT 1 FROM rides.ride_participants WHERE ride_id=$1 AND user_id=$2 AND status='accepted'`, [q.params.id, q.user.sub]); if (!p.rowCount) return s.sendStatus(403); await db().query('INSERT INTO rides.location_events(ride_id,user_id,location,accuracy_m,speed_mps,heading,recorded_at) VALUES($1,$2,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,$5,$6,$7,$8)', [q.params.id, q.user.sub, b.lng, b.lat, b.accuracyM || null, b.speedMps || null, b.heading || null, b.recordedAt || new Date()]); s.status(202).json({ accepted: true }) }));
app.post('/safety/sos', asyncRoute(async (q, s) => { const b = q.body; const r = await db().query(`INSERT INTO safety.sos_events(ride_id,user_id,location,message,status) VALUES($1,$2,CASE WHEN $3::float IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($4,$3),4326)::geography END,$5,'created') RETURNING id,status,created_at`, [b.rideId || null, q.user.sub, b.lat ?? null, b.lng ?? null, b.message || null]); s.status(202).json({ event: r.rows[0], delivery: 'not_configured', warning: 'This records an SOS request; it does not contact emergency services.' }) }));
app.get('/journeys', asyncRoute(async (q, s) => s.json((await db().query('SELECT * FROM journeys.journeys WHERE user_id=$1 ORDER BY started_at DESC NULLS LAST', [q.user.sub])).rows)));
app.post('/journeys', asyncRoute(async (q, s) => { const b = q.body; if (!b.title) return s.status(400).json({ error: { code: 'VALIDATION', message: 'title required' } }); const r = await db().query('INSERT INTO journeys.journeys(user_id,title,ride_id,started_at,ended_at,distance_km,duration_seconds,summary) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *', [q.user.sub, b.title, b.rideId || null, b.startedAt || null, b.endedAt || null, b.distanceKm || null, b.durationSeconds || null, b.summary || {}]); s.status(201).json(r.rows[0]) }));
app.get('/expenses', asyncRoute(async (q, s) => s.json((await db().query('SELECT * FROM finance.expenses WHERE created_by=$1 ORDER BY occurred_at DESC', [q.user.sub])).rows)));
app.post('/expenses', asyncRoute(async (q, s) => { const b = q.body; if (!b.description || !Number.isInteger(b.amountMinor) || b.amountMinor < 0 || ! /^[A-Z]{3}$/.test(b.currency || '')) return s.status(400).json({ error: { code: 'VALIDATION', message: 'description, non-negative amountMinor and ISO currency required' } }); const c = await db().connect(); try { await c.query('BEGIN'); const r = await c.query('INSERT INTO finance.expenses(ride_id,created_by,description,amount_minor,currency,category) VALUES($1,$2,$3,$4,$5,$6) RETURNING *', [b.rideId || null, q.user.sub, b.description, b.amountMinor, b.currency, b.category || null]); const splits = b.splits || [{ userId: q.user.sub, amountMinor: b.amountMinor }]; if (splits.reduce((a, x) => a + x.amountMinor, 0) !== b.amountMinor) throw Object.assign(new Error('Splits must equal expense total'), { status: 400 }); for (const x of splits) await c.query('INSERT INTO finance.expense_splits(expense_id,user_id,amount_minor) VALUES($1,$2,$3)', [r.rows[0].id, x.userId, x.amountMinor]); await c.query('COMMIT'); s.status(201).json(r.rows[0]) } catch (e) { await c.query('ROLLBACK'); throw e } finally { c.release() } }));
app.get('/posts', asyncRoute(async (q, s) => s.json((await db().query(`SELECT p.*,u.display_name FROM social.posts p JOIN identity.users u ON u.id=p.user_id WHERE p.visibility='public' ORDER BY p.created_at DESC LIMIT 100`)).rows)));
app.post('/posts', asyncRoute(async (q, s) => { if (!q.body.body) return s.status(400).json({ error: { code: 'VALIDATION', message: 'body required' } }); const r = await db().query('INSERT INTO social.posts(user_id,body,media,visibility) VALUES($1,$2,$3,$4) RETURNING *', [q.user.sub, q.body.body, q.body.media || [], q.body.visibility || 'public']); s.status(201).json(r.rows[0]) }));
app.get('/clubs', asyncRoute(async (q, s) => s.json((await db().query(`SELECT * FROM social.clubs WHERE visibility='public' ORDER BY created_at DESC`)).rows)));
app.post('/clubs', asyncRoute(async (q, s) => { if (!q.body.name) return s.status(400).json({ error: { code: 'VALIDATION', message: 'name required' } }); const r = await db().query('INSERT INTO social.clubs(owner_id,name,description,visibility) VALUES($1,$2,$3,$4) RETURNING *', [q.user.sub, q.body.name, q.body.description || null, q.body.visibility || 'public']); s.status(201).json(r.rows[0]) }));
app.get('/notifications', asyncRoute(async (q, s) => s.json((await db().query('SELECT * FROM messaging.notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100', [q.user.sub])).rows)));
app.patch('/notifications/:id/read', asyncRoute(async (q, s) => { const r = await db().query('UPDATE messaging.notifications SET read_at=now() WHERE id=$1 AND user_id=$2 RETURNING *', [q.params.id, q.user.sub]); if (!r.rowCount) return s.sendStatus(404); s.json(r.rows[0]) }));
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
