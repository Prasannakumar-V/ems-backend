import { OAuth2Client } from 'google-auth-library';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';

const oauthClient = new OAuth2Client(env.GOOGLE_CLIENT_ID);

/**
 * Verifies a Google Identity Services ID token against GOOGLE_CLIENT_ID
 * and enforces email_verified === true.
 */
export async function verifyGoogleIdToken(idToken) {
  let ticket;
  try {
    ticket = await oauthClient.verifyIdToken({
      idToken,
      audience: env.GOOGLE_CLIENT_ID,
    });
  } catch {
    throw new AppError(401, 'Invalid or expired Google ID token', 'INVALID_GOOGLE_TOKEN');
  }

  const payload = ticket.getPayload();
  if (!payload || !payload.sub || !payload.email) {
    throw new AppError(401, 'Google token payload is incomplete', 'INVALID_GOOGLE_TOKEN');
  }

  if (payload.email_verified !== true) {
    throw new AppError(403, 'Google account email must be verified', 'EMAIL_NOT_VERIFIED');
  }

  return {
    googleSub: payload.sub,
    email: payload.email.trim().toLowerCase(),
    name: (payload.name || payload.email.split('@')[0]).trim(),
    avatarUrl: payload.picture || null,
  };
}
