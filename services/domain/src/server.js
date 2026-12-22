const express=require('express');
const {db,auth,requireRole,asyncRoute,errors}=require('../shared/src');
const app=express();app.use(express.json({limit:'2mb'}));app.get('/health',(q,s)=>s.json({service:'domain',status:'ok'}));
app.use(auth);
app.get('/profile/me',asyncRoute(async(q,s)=>{
    const r=await db().query('SELECT u.id,u.email,u.display_name,u.avatar_url,p.bio,p.home_city,p.riding_experience,p.riding_style,p.preferences FROM identity.users u LEFT JOIN profiles.rider_profiles p ON p.user_id=u.id WHERE u.id=$1',[q.user.sub]);s.json(r.rows[0]||{})
}));
app.put('/profile/me',asyncRoute(async(q,s)=>{
    const {displayName,bio,homeCity,ridingExperience,ridingStyle,preferences}=q.body;if(displayName)await db().query('UPDATE identity.users SET display_name=$1,updated_at=now() WHERE id=$2',[displayName,q.user.sub]);const r=await db().query(`INSERT INTO profiles.rider_profiles(user_id,bio,home_city,riding_experience,riding_style,preferences) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id) DO UPDATE SET bio=EXCLUDED.bio,home_city=EXCLUDED.home_city,riding_experience=EXCLUDED.riding_experience,riding_style=EXCLUDED.riding_style,preferences=EXCLUDED.preferences,updated_at=now() RETURNING *`,[q.user.sub,bio||null,homeCity||null,ridingExperience||null,ridingStyle||[],preferences||{}]);s.json(r.rows[0])
}));
app.get('/vehicles',asyncRoute(async(q,s)=>s.json((await db().query('SELECT * FROM garage.vehicles WHERE user_id=$1 ORDER BY created_at DESC',[q.user.sub])).rows)));
app.post('/vehicles',asyncRoute(async(q,s)=>{const b=q.body;if(!b.make||!b.model)return s.status(400).json({error:{code:'VALIDATION',message:'make and model required'}});const r=await db().query('INSERT INTO garage.vehicles(user_id,vehicle_type,make,model,year,registration_label,odometer_km,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[q.user.sub,b.vehicleType||'motorcycle',b.make,b.model,b.year||null,b.registrationLabel||null,b.odometerKm||null,b.metadata||{}]);s.status(201).json(r.rows[0])}));
app.post('/rides',asyncRoute(async(q,s)=>{const b=q.body;if(!b.title)return s.status(400).json({error:{code:'VALIDATION',message:'title required'}});const r=await db().query('INSERT INTO rides.rides(organiser_id,title,description,visibility,status,starts_at,settings) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',[q.user.sub,b.title,b.description||null,b.visibility||'private','draft',b.startsAt||null,b.settings||{}]);await db().query(`INSERT INTO rides.ride_participants(ride_id,user_id,role,status) VALUES($1,$2,'organiser','accepted')`,[r.rows[0].id,q.user.sub]);s.status(201).json(r.rows[0])}));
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
            settings = CASE WHEN $11 THEN $12 ELSE settings END,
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

app.post('/rides/:id/join', asyncRoute(async (q, s) => {
    // 1. Find the ride
    const rideResult = await db().query(
        `SELECT id, visibility, status
         FROM rides.rides
         WHERE id = $1`,
        [q.params.id]
    );

    if (!rideResult.rowCount) {
        return s.status(404).json({
            error: {
                code: 'RIDE_NOT_FOUND',
                message: 'Ride not found'
            }
        });
    }

    const ride = rideResult.rows[0];

    // 2. Only published rides can accept participants
    if (ride.status !== 'published') {
        return s.status(409).json({
            error: {
                code: 'RIDE_NOT_OPEN',
                message: `This ride is not open for joining. Current status: ${ride.status}`
            }
        });
    }

    // 3. Determine participant status based on visibility
    const participantStatus =
        ride.visibility === 'public' ? 'accepted' : 'requested';

    // 4. Insert participant
    const result = await db().query(
        `INSERT INTO rides.ride_participants
            (ride_id, user_id, role, status)
         VALUES ($1, $2, 'rider', $3)
         ON CONFLICT (ride_id, user_id) DO NOTHING
         RETURNING *`,
        [ride.id, q.user.sub, participantStatus]
    );

    // 5. Handle duplicate participation
    if (!result.rowCount) {
        const existing = await db().query(
            `SELECT status
             FROM rides.ride_participants
             WHERE ride_id = $1 AND user_id = $2`,
            [ride.id, q.user.sub]
        );

        return s.status(409).json({
            error: {
                code: 'ALREADY_PARTICIPATING',
                message: 'You already have a participation record for this ride',
                status: existing.rows[0]?.status
            }
        });
    }

    // 6. Return successful response
    return s.status(201).json({
        message: participantStatus === 'accepted'
            ? 'Successfully joined the ride'
            : 'Join request submitted successfully',
        participant: result.rows[0]
    });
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

        const r = await db().query(`
            UPDATE rides.ride_participants p
            SET status = $1
            FROM rides.rides ride
            WHERE p.ride_id = ride.id
            AND ride.id = $2
            AND ride.organiser_id = $3
            AND p.user_id = $4
            AND p.status = 'requested'
            AND p.role = 'rider'
            RETURNING p.*
        `, [
            status,
            q.params.id,
            q.user.sub,
            q.params.userId
        ]);

        if (!r.rowCount) {
            return s.status(404).json({
                error: {
                    code: 'REQUEST_NOT_FOUND',
                    message: 'Ride request not found or you do not have permission to manage it'
                }
            });
        }

        s.json({
            message: `Ride request ${status}`,
            participant: r.rows[0]
        });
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
        const ride = await db().query(`
            SELECT id
            FROM rides.rides
            WHERE id = $1
            AND organiser_id = $2
        `, [q.params.id, q.user.sub]);

        if (!ride.rowCount) {
            return s.sendStatus(404);
        }

        const requests = await db().query(`
            SELECT
                p.id,
                p.user_id,
                p.status,
                p.joined_at,
                u.display_name,
                u.email
            FROM rides.ride_participants p
            JOIN identity.users u ON u.id = p.user_id
            WHERE p.ride_id = $1
            AND p.status = 'requested'
            ORDER BY p.joined_at ASC
        `, [q.params.id]);

        s.json(requests.rows);
    })
);
app.post('/rides/:id/location',asyncRoute(async(q,s)=>{const b=q.body;if(typeof b.lat!=='number'||typeof b.lng!=='number')return s.status(400).json({error:{code:'VALIDATION',message:'lat and lng required'}});const p=await db().query(`SELECT 1 FROM rides.ride_participants WHERE ride_id=$1 AND user_id=$2 AND status='accepted'`,[q.params.id,q.user.sub]);if(!p.rowCount)return s.sendStatus(403);await db().query('INSERT INTO rides.location_events(ride_id,user_id,location,accuracy_m,speed_mps,heading,recorded_at) VALUES($1,$2,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,$5,$6,$7,$8)',[q.params.id,q.user.sub,b.lng,b.lat,b.accuracyM||null,b.speedMps||null,b.heading||null,b.recordedAt||new Date()]);s.status(202).json({accepted:true})}));
app.post('/safety/sos',asyncRoute(async(q,s)=>{const b=q.body;const r=await db().query(`INSERT INTO safety.sos_events(ride_id,user_id,location,message,status) VALUES($1,$2,CASE WHEN $3::float IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($4,$3),4326)::geography END,$5,'created') RETURNING id,status,created_at`,[b.rideId||null,q.user.sub,b.lat??null,b.lng??null,b.message||null]);s.status(202).json({event:r.rows[0],delivery:'not_configured',warning:'This records an SOS request; it does not contact emergency services.'})}));
app.get('/journeys',asyncRoute(async(q,s)=>s.json((await db().query('SELECT * FROM journeys.journeys WHERE user_id=$1 ORDER BY started_at DESC NULLS LAST',[q.user.sub])).rows)));
app.post('/journeys',asyncRoute(async(q,s)=>{const b=q.body;if(!b.title)return s.status(400).json({error:{code:'VALIDATION',message:'title required'}});const r=await db().query('INSERT INTO journeys.journeys(user_id,title,ride_id,started_at,ended_at,distance_km,duration_seconds,summary) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[q.user.sub,b.title,b.rideId||null,b.startedAt||null,b.endedAt||null,b.distanceKm||null,b.durationSeconds||null,b.summary||{}]);s.status(201).json(r.rows[0])}));
app.get('/expenses',asyncRoute(async(q,s)=>s.json((await db().query('SELECT * FROM finance.expenses WHERE created_by=$1 ORDER BY occurred_at DESC',[q.user.sub])).rows)));
app.post('/expenses',asyncRoute(async(q,s)=>{const b=q.body;if(!b.description||!Number.isInteger(b.amountMinor)||b.amountMinor<0||! /^[A-Z]{3}$/.test(b.currency||''))return s.status(400).json({error:{code:'VALIDATION',message:'description, non-negative amountMinor and ISO currency required'}});const c=await db().connect();try{await c.query('BEGIN');const r=await c.query('INSERT INTO finance.expenses(ride_id,created_by,description,amount_minor,currency,category) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[b.rideId||null,q.user.sub,b.description,b.amountMinor,b.currency,b.category||null]);const splits=b.splits||[{userId:q.user.sub,amountMinor:b.amountMinor}];if(splits.reduce((a,x)=>a+x.amountMinor,0)!==b.amountMinor)throw Object.assign(new Error('Splits must equal expense total'),{status:400});for(const x of splits)await c.query('INSERT INTO finance.expense_splits(expense_id,user_id,amount_minor) VALUES($1,$2,$3)',[r.rows[0].id,x.userId,x.amountMinor]);await c.query('COMMIT');s.status(201).json(r.rows[0])}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}}));
app.get('/posts',asyncRoute(async(q,s)=>s.json((await db().query(`SELECT p.*,u.display_name FROM social.posts p JOIN identity.users u ON u.id=p.user_id WHERE p.visibility='public' ORDER BY p.created_at DESC LIMIT 100`)).rows)));
app.post('/posts',asyncRoute(async(q,s)=>{if(!q.body.body)return s.status(400).json({error:{code:'VALIDATION',message:'body required'}});const r=await db().query('INSERT INTO social.posts(user_id,body,media,visibility) VALUES($1,$2,$3,$4) RETURNING *',[q.user.sub,q.body.body,q.body.media||[],q.body.visibility||'public']);s.status(201).json(r.rows[0])}));
app.get('/clubs',asyncRoute(async(q,s)=>s.json((await db().query(`SELECT * FROM social.clubs WHERE visibility='public' ORDER BY created_at DESC`)).rows)));
app.post('/clubs',asyncRoute(async(q,s)=>{if(!q.body.name)return s.status(400).json({error:{code:'VALIDATION',message:'name required'}});const r=await db().query('INSERT INTO social.clubs(owner_id,name,description,visibility) VALUES($1,$2,$3,$4) RETURNING *',[q.user.sub,q.body.name,q.body.description||null,q.body.visibility||'public']);s.status(201).json(r.rows[0])}));
app.get('/notifications',asyncRoute(async(q,s)=>s.json((await db().query('SELECT * FROM messaging.notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100',[q.user.sub])).rows)));
app.patch('/notifications/:id/read',asyncRoute(async(q,s)=>{const r=await db().query('UPDATE messaging.notifications SET read_at=now() WHERE id=$1 AND user_id=$2 RETURNING *',[q.params.id,q.user.sub]);if(!r.rowCount)return s.sendStatus(404);s.json(r.rows[0])}));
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
errors(app);app.listen(process.env.PORT||3002,()=>console.log('domain listening'));
