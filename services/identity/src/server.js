const express = require('express'), bcrypt = require('bcryptjs'), crypto = require('crypto'); const { db, signAccess, hash, asyncRoute, errors } = require('../shared/src');
const app = express(); app.use(express.json({ limit: '1mb' }));
app.get('/health', (q, s) => s.json({ service: 'identity', status: 'ok' }));
app.post('/auth/register', asyncRoute(async (req, res) => { const { email, password, displayName } = req.body; if (!email || !password || password.length < 10 || !displayName) return res.status(400).json({ error: { code: 'VALIDATION', message: 'email, displayName and password (10+ chars) required' } }); const pw = await bcrypt.hash(password, 12); const r = await db().query('INSERT INTO identity.users(email,password_hash,display_name) VALUES($1,$2,$3) RETURNING id,email,display_name', [email, pw, displayName]); const u = r.rows[0]; res.status(201).json({ user: u, verification: { required: true, delivery: 'provider_not_configured' } }) }));
app.post('/auth/login', asyncRoute(async (req, res) => {
    const { email, password } = req.body;
    const r = await db().query('SELECT id,email,display_name,password_hash,status,role FROM identity.users WHERE email=$1', [email]); const u = r.rows[0]; if (!u || !u.password_hash || !(await bcrypt.compare(password || '', u.password_hash))) return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect' } }); if (u.status !== 'active') return res.status(403).json({ error: { code: 'ACCOUNT_DISABLED', message: 'Account unavailable' } });
    const accessToken = signAccess(u), refreshToken = crypto.randomBytes(48).toString('hex'), days = Number(process.env.JWT_REFRESH_TTL_DAYS || 30);
    await db().query('INSERT INTO identity.sessions(user_id,refresh_token_hash,expires_at) VALUES($1,$2,now()+$3::interval)', [u.id, hash(refreshToken), `${days} days`]); res.json({
        user: {
            id: u.id,
            email: u.email,
            displayName: u.display_name,
            role: u.role
        },
        accessToken,
        refreshToken,
        tokenType: 'Bearer',
        expiresIn: process.env.JWT_ACCESS_TTL || '15m'
    })
}));
app.post('/auth/refresh', asyncRoute(async (req, res) => { const { refreshToken } = req.body; if (!refreshToken) return res.status(400).json({ error: { code: 'VALIDATION', message: 'refreshToken required' } }); const r = await db().query('SELECT s.id,u.id user_id,u.email FROM identity.sessions s JOIN identity.users u ON u.id=s.user_id WHERE s.refresh_token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()', [hash(refreshToken)]); if (!r.rowCount) return res.status(401).json({ error: { code: 'INVALID_REFRESH', message: 'Refresh token invalid' } }); const next = crypto.randomBytes(48).toString('hex'); await db().query('UPDATE identity.sessions SET refresh_token_hash=$1 WHERE id=$2', [hash(next), r.rows[0].id]); res.json({ accessToken: signAccess({ id: r.rows[0].user_id, email: r.rows[0].email }), refreshToken: next, tokenType: 'Bearer' }) }));
app.post('/auth/logout', asyncRoute(async (req, res) => { const { refreshToken } = req.body; if (refreshToken) await db().query('UPDATE identity.sessions SET revoked_at=now() WHERE refresh_token_hash=$1', [hash(refreshToken)]); res.status(204).end() }));
app.post('/auth/otp/request', (q, s) => s.status(501).json({ error: { code: 'PROVIDER_NOT_CONFIGURED', message: 'Configure SMS provider to enable OTP delivery' } }));
app.post('/auth/oauth/google', (q, s) => s.status(501).json({ error: { code: 'PROVIDER_NOT_CONFIGURED', message: 'Configure Google OAuth credentials and token verification' } }));
app.post('/auth/oauth/apple', (q, s) => s.status(501).json({ error: { code: 'PROVIDER_NOT_CONFIGURED', message: 'Configure Apple Sign in credentials and token verification' } }));
errors(app); app.listen(process.env.PORT || 3001, () => console.log('identity listening'));
