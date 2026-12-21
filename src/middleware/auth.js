import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { prisma } from '../config/prisma.js';
import { AppError } from '../utils/errors.js';

export const SESSION_COOKIE_NAME = 'ems_session';

export function getCookieOptions() {
  return {
    httpOnly: true,
    secure: env.isProduction,
    sameSite: 'lax',
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  };
}

export function signSessionToken(userId) {
  return jwt.sign({ sub: userId }, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN });
}

export function setSessionCookie(res, userId) {
  const token = signSessionToken(userId);
  res.cookie(SESSION_COOKIE_NAME, token, getCookieOptions());
}

export function clearSessionCookie(res) {
  const { maxAge: _maxAge, ...clearOpts } = getCookieOptions();
  res.clearCookie(SESSION_COOKIE_NAME, clearOpts);
}

/**
 * Authenticates the request using the httpOnly JWT cookie and reads the
 * user's current role and status directly from the database on every request.
 */
export async function requireAuth(req, res, next) {
  try {
    const token = req.cookies?.[SESSION_COOKIE_NAME];
    if (!token) {
      throw new AppError(401, 'Authentication required', 'UNAUTHORIZED');
    }

    let payload;
    try {
      payload = jwt.verify(token, env.JWT_SECRET);
    } catch {
      clearSessionCookie(res);
      throw new AppError(401, 'Invalid or expired session', 'INVALID_SESSION');
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      include: {
        department: {
          select: {
            id: true,
            name: true,
            code: true,
            head: { select: { id: true, name: true, email: true } },
          },
        },
        manager: {
          select: { id: true, name: true, email: true, designation: true },
        },
        _count: {
          select: { directReports: true },
        },
      },
    });

    if (!user) {
      clearSessionCookie(res);
      throw new AppError(401, 'User account not found', 'UNAUTHORIZED');
    }

    if (user.status === 'REJECTED' || user.status === 'INACTIVE') {
      clearSessionCookie(res);
      throw new AppError(
        403,
        user.status === 'REJECTED'
          ? 'Your account access request was rejected'
          : 'Your account has been deactivated',
        'ACCOUNT_DISABLED'
      );
    }

    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Ensures the authenticated user is ACTIVE (blocks PENDING users from app modules).
 */
export function requireActive(req, _res, next) {
  if (!req.user) {
    return next(new AppError(401, 'Authentication required', 'UNAUTHORIZED'));
  }
  if (req.user.status !== 'ACTIVE') {
    return next(new AppError(403, 'Account is waiting for Admin or HR approval', 'ACCOUNT_PENDING'));
  }
  next();
}

/**
 * Enforces role-based access control using the DB-backed user role.
 */
export function requireRole(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError(401, 'Authentication required', 'UNAUTHORIZED'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(new AppError(403, 'You do not have permission to perform this action', 'FORBIDDEN'));
    }
    next();
  };
}
