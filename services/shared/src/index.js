
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

let pool;

function db() {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DB_SSL === 'true'
        ? { rejectUnauthorized: false }
        : undefined,
      max: 10
    });
  }
  return pool;
}

function signAccess(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role || 'rider'
    },
    process.env.JWT_ACCESS_SECRET,
    {
      expiresIn: process.env.JWT_ACCESS_TTL || '15m',
      issuer: 'roadx'
    }
  );
}

function verify(token) {
  return jwt.verify(
    token,
    process.env.JWT_ACCESS_SECRET,
    { issuer: 'roadx' }
  );
}

function hash(value) {
  return crypto
    .createHash('sha256')
    .update(value)
    .digest('hex');
}

function auth(req, res, next) {
  try {
    const header = req.headers.authorization || '';

    if (!header.startsWith('Bearer ')) {
      return res.status(401).json({
        error: {
          code: 'UNAUTHENTICATED',
          message: 'Bearer token required'
        }
      });
    }

    req.user = verify(header.slice(7));
    next();
  } catch (error) {
    return res.status(401).json({
      error: {
        code: 'INVALID_TOKEN',
        message: 'Token invalid or expired'
      }
    });
  }
}


function optionalAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';

    if (!header) {
      req.user = null;
      return next();
    }

    if (!header.startsWith('Bearer ')) {
      return res.status(401).json({
        error: {
          code: 'INVALID_AUTH_HEADER',
          message: 'Authorization header must use Bearer token'
        }
      });
    }

    req.user = verify(header.slice(7));
    next();
  } catch (error) {
    return res.status(401).json({
      error: {
        code: 'INVALID_TOKEN',
        message: 'Token invalid or expired'
      }
    });
  }
}


function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message: 'You do not have permission to access this resource'
        }
      });
    }

    next();
  };
}

function asyncRoute(fn) {
  return (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);
}

function errors(app) {
  app.use((err, req, res, next) => {
    console.error(err);

    res.status(err.status || 500).json({
      error: {
        code: err.code || 'INTERNAL_ERROR',
        message: err.status
          ? err.message
          : 'Unexpected server error',
        requestId: req.id
      }
    });
  });
}

module.exports = {
  db,
  signAccess,
  verify,
  hash,
  auth,
  optionalAuth,
  requireRole,
  asyncRoute,
  errors
};
