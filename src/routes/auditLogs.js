import { Router } from 'express';
import { prisma } from '../config/prisma.js';
import { requireActive, requireAuth, requireRole } from '../middleware/auth.js';
import { toDateOnly } from '../utils/date.js';
import { asyncHandler } from '../utils/errors.js';
import { buildPaginatedResponse, dateStringSchema, parseBody, parsePagination, uuidSchema } from '../utils/validate.js';

const router = Router();
router.use(requireAuth, requireActive, requireRole('ADMIN'));

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const { action, entityType, actorId, dateFrom, dateTo, search } = req.query;

    const where = {};
    if (action && String(action).trim()) {
      where.action = { contains: String(action).trim(), mode: 'insensitive' };
    }
    if (entityType && String(entityType).trim()) {
      where.entityType = String(entityType).trim().toUpperCase();
    }
    if (actorId && uuidSchema.safeParse(actorId).success) {
      where.actorId = actorId;
    }
    if (dateFrom || dateTo) {
      where.createdAt = {};
      if (dateFrom) where.createdAt.gte = toDateOnly(parseBody(dateStringSchema, dateFrom));
      if (dateTo) {
        const end = toDateOnly(parseBody(dateStringSchema, dateTo));
        end.setUTCHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    }
    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.OR = [
        { action: { contains: q, mode: 'insensitive' } },
        { entityType: { contains: q, mode: 'insensitive' } },
        { entityId: { contains: q, mode: 'insensitive' } },
        { actor: { name: { contains: q, mode: 'insensitive' } } },
        { actor: { email: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const [items, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        include: {
          actor: { select: { id: true, name: true, email: true, role: true, employeeId: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.auditLog.count({ where }),
    ]);

    res.json(buildPaginatedResponse(items, total, page, limit));
  })
);

export default router;
