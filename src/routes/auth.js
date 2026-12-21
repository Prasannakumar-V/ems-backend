import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { prisma } from '../config/prisma.js';
import { clearSessionCookie, requireAuth, setSessionCookie } from '../middleware/auth.js';
import { recordAudit } from '../services/audit.js';
import { generateNextEmployeeId } from '../services/employeeId.js';
import { verifyGoogleIdToken } from '../services/googleAuth.js';
import { getTodayIstDateOnly } from '../utils/date.js';
import { AppError, asyncHandler } from '../utils/errors.js';
import { parseBody } from '../utils/validate.js';

const router = Router();

const googleLoginSchema = z.object({
  idToken: z.string().min(10, 'Google ID token is required'),
});

const userSelectWithRelations = {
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
};

/**
 * POST /api/auth/google
 * Verifies a real Google Identity Services ID token and creates/loads the user session.
 */
router.post(
  '/google',
  asyncHandler(async (req, res) => {
    const { idToken } = parseBody(googleLoginSchema, req.body);
    const googleUser = await verifyGoogleIdToken(idToken);
    const isAdminEmail = googleUser.email === env.ADMIN_EMAIL;

    let user = await prisma.user.findUnique({
      where: { email: googleUser.email },
      include: userSelectWithRelations,
    });

    if (!user) {
      const employeeId = isAdminEmail ? await generateNextEmployeeId() : null;
      user = await prisma.user.create({
        data: {
          email: googleUser.email,
          googleSub: googleUser.googleSub,
          name: googleUser.name,
          avatarUrl: googleUser.avatarUrl,
          role: isAdminEmail ? 'ADMIN' : 'EMPLOYEE',
          status: isAdminEmail ? 'ACTIVE' : 'PENDING',
          employeeId,
          joiningDate: isAdminEmail ? getTodayIstDateOnly() : null,
        },
        include: userSelectWithRelations,
      });

      await recordAudit(req, {
        actorId: user.id,
        action: isAdminEmail ? 'ADMIN_AUTO_ACTIVATED' : 'USER_SIGNED_UP_PENDING',
        entityType: 'USER',
        entityId: user.id,
        metadata: { email: user.email, role: user.role, status: user.status },
      });
    } else {
      if (user.status === 'REJECTED' || user.status === 'INACTIVE') {
        throw new AppError(
          403,
          user.status === 'REJECTED'
            ? 'Your account sign-up request was rejected'
            : 'Your account has been deactivated. Contact HR or Admin.',
          'ACCOUNT_DISABLED'
        );
      }

      if (user.googleSub && user.googleSub !== googleUser.googleSub) {
        throw new AppError(403, 'Google account mismatch for this email', 'GOOGLE_SUB_MISMATCH');
      }

      const updateData = {
        googleSub: googleUser.googleSub,
        avatarUrl: googleUser.avatarUrl,
      };
      if (!user.name) updateData.name = googleUser.name;

      // Ensure ADMIN_EMAIL is automatically active Admin if still pending
      if (isAdminEmail && (user.role !== 'ADMIN' || user.status === 'PENDING')) {
        updateData.role = 'ADMIN';
        updateData.status = 'ACTIVE';
        if (!user.employeeId) updateData.employeeId = await generateNextEmployeeId();
        if (!user.joiningDate) updateData.joiningDate = getTodayIstDateOnly();
      }

      user = await prisma.user.update({
        where: { id: user.id },
        data: updateData,
        include: userSelectWithRelations,
      });

      await recordAudit(req, {
        actorId: user.id,
        action: 'USER_SIGNED_IN',
        entityType: 'USER',
        entityId: user.id,
        metadata: { email: user.email, status: user.status },
      });
    }

    setSessionCookie(res, user.id);
    res.json({ user });
  })
);

/**
 * POST /api/auth/logout
 */
router.post('/logout', (_req, res) => {
  clearSessionCookie(res);
  res.json({ message: 'Logged out successfully' });
});

export function getMeHandler() {
  return [
    requireAuth,
    (req, res) => {
      res.json({ user: req.user });
    },
  ];
}

export default router;
