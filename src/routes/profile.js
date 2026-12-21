import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma.js';
import { requireActive, requireAuth } from '../middleware/auth.js';
import { recordAudit } from '../services/audit.js';
import { asyncHandler } from '../utils/errors.js';
import { parseBody } from '../utils/validate.js';

const router = Router();
router.use(requireAuth, requireActive);

const updateProfileSchema = z
  .object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100).optional(),
    phone: z
      .string()
      .trim()
      .max(25, 'Phone number is too long')
      .regex(/^[+\d\s()-]*$/, 'Phone number contains invalid characters')
      .nullable()
      .optional(),
  })
  .strict();

router.get('/', (req, res) => {
  res.json({ user: req.user });
});

router.patch(
  '/',
  asyncHandler(async (req, res) => {
    const data = parseBody(updateProfileSchema, req.body);

    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.phone !== undefined ? { phone: data.phone || null } : {}),
      },
      include: {
        department: { select: { id: true, name: true, code: true } },
        manager: { select: { id: true, name: true, email: true, designation: true } },
      },
    });

    await recordAudit(req, {
      action: 'PROFILE_UPDATED',
      entityType: 'USER',
      entityId: req.user.id,
      metadata: { fields: Object.keys(data) },
    });

    res.json({ user: updated });
  })
);

export default router;
