import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma.js';
import { requireActive, requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../services/audit.js';
import { getIstDateString, getTodayIstDateOnly, toDateOnly } from '../utils/date.js';
import { AppError, asyncHandler } from '../utils/errors.js';
import {
  buildPaginatedResponse,
  dateStringSchema,
  parseBody,
  parsePagination,
  uuidSchema,
} from '../utils/validate.js';

const router = Router();
router.use(requireAuth, requireActive);

const attendanceStatusEnum = z.enum(['PRESENT', 'HALF_DAY', 'ABSENT', 'ON_LEAVE']);

const attendanceInclude = {
  user: {
    select: {
      id: true,
      name: true,
      email: true,
      employeeId: true,
      department: { select: { id: true, name: true, code: true } },
    },
  },
};

const checkNoteSchema = z.object({
  notes: z.string().trim().max(300).optional(),
});

const manageAttendanceSchema = z.object({
  userId: uuidSchema,
  date: dateStringSchema,
  status: attendanceStatusEnum,
  notes: z.string().trim().max(300).nullable().optional(),
});

router.get(
  '/today',
  asyncHandler(async (req, res) => {
    const todayStr = getIstDateString();
    const today = toDateOnly(todayStr);

    const record = await prisma.attendance.findUnique({
      where: { userId_date: { userId: req.user.id, date: today } },
    });

    res.json({
      istDate: todayStr,
      timezone: 'Asia/Kolkata',
      attendance: record,
    });
  })
);

router.post(
  '/check-in',
  asyncHandler(async (req, res) => {
    const { notes } = parseBody(checkNoteSchema, req.body || {});
    const now = new Date();
    const todayStr = getIstDateString(now);
    const today = toDateOnly(todayStr);

    const existing = await prisma.attendance.findUnique({
      where: { userId_date: { userId: req.user.id, date: today } },
    });

    if (existing) {
      throw new AppError(409, `Already checked in for ${todayStr} (Asia/Kolkata)`, 'ALREADY_CHECKED_IN');
    }

    const record = await prisma.attendance.create({
      data: {
        userId: req.user.id,
        date: today,
        checkInAt: now,
        status: 'PRESENT',
        notes: notes || null,
      },
      include: attendanceInclude,
    });

    await recordAudit(req, {
      action: 'ATTENDANCE_CHECK_IN',
      entityType: 'ATTENDANCE',
      entityId: record.id,
      metadata: { istDate: todayStr },
    });

    res.status(201).json({ attendance: record, istDate: todayStr });
  })
);

router.post(
  '/check-out',
  asyncHandler(async (req, res) => {
    const { notes } = parseBody(checkNoteSchema, req.body || {});
    const now = new Date();
    const todayStr = getIstDateString(now);
    const today = toDateOnly(todayStr);

    const existing = await prisma.attendance.findUnique({
      where: { userId_date: { userId: req.user.id, date: today } },
    });

    if (!existing || !existing.checkInAt) {
      throw new AppError(400, 'You must check in before checking out', 'NOT_CHECKED_IN');
    }

    if (existing.checkOutAt) {
      throw new AppError(409, `Already checked out for ${todayStr} (Asia/Kolkata)`, 'ALREADY_CHECKED_OUT');
    }

    const workMinutes = Math.max(0, Math.round((now.getTime() - existing.checkInAt.getTime()) / 60_000));
    const status = workMinutes < 240 ? 'HALF_DAY' : 'PRESENT';

    const updated = await prisma.attendance.update({
      where: { id: existing.id },
      data: {
        checkOutAt: now,
        workMinutes,
        status,
        ...(notes ? { notes } : {}),
      },
      include: attendanceInclude,
    });

    await recordAudit(req, {
      action: 'ATTENDANCE_CHECK_OUT',
      entityType: 'ATTENDANCE',
      entityId: updated.id,
      metadata: { istDate: todayStr, workMinutes, status },
    });

    res.json({ attendance: updated, istDate: todayStr });
  })
);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const { userId, dateFrom, dateTo, status, search } = req.query;

    const where = {};

    if (req.user.role === 'EMPLOYEE') {
      if (userId && userId !== req.user.id) {
        throw new AppError(403, 'You can only view your own attendance records', 'FORBIDDEN');
      }
      where.userId = req.user.id;
    } else if (req.user.role === 'MANAGER') {
      if (userId) {
        const parsedUserId = parseBody(uuidSchema, userId);
        if (parsedUserId !== req.user.id) {
          const target = await prisma.user.findUnique({ where: { id: parsedUserId }, select: { managerId: true } });
          if (!target || target.managerId !== req.user.id) {
            throw new AppError(403, 'You can only view attendance for yourself or your direct reports', 'FORBIDDEN');
          }
        }
        where.userId = parsedUserId;
      } else {
        where.user = {
          OR: [{ id: req.user.id }, { managerId: req.user.id }],
        };
      }
    } else if (userId) {
      where.userId = parseBody(uuidSchema, userId);
    }

    if (status && attendanceStatusEnum.safeParse(status).success) {
      where.status = status;
    }

    if (dateFrom || dateTo) {
      where.date = {};
      if (dateFrom) {
        where.date.gte = toDateOnly(parseBody(dateStringSchema, dateFrom));
      }
      if (dateTo) {
        where.date.lte = toDateOnly(parseBody(dateStringSchema, dateTo));
      }
    }

    if (search && String(search).trim() && req.user.role !== 'EMPLOYEE') {
      const q = String(search).trim();
      where.user = {
        ...(where.user || {}),
        AND: [
          ...(where.user?.AND || []),
          {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { email: { contains: q, mode: 'insensitive' } },
              { employeeId: { contains: q, mode: 'insensitive' } },
            ],
          },
        ],
      };
    }

    const [items, total] = await Promise.all([
      prisma.attendance.findMany({
        where,
        include: attendanceInclude,
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
      }),
      prisma.attendance.count({ where }),
    ]);

    res.json({
      ...buildPaginatedResponse(items, total, page, limit),
      todayIst: getIstDateString(),
    });
  })
);

router.post(
  '/manage',
  requireRole('ADMIN', 'HR'),
  asyncHandler(async (req, res) => {
    const body = parseBody(manageAttendanceSchema, req.body);

    const targetUser = await prisma.user.findUnique({ where: { id: body.userId } });
    if (!targetUser) {
      throw new AppError(404, 'Employee not found', 'NOT_FOUND');
    }

    const dateOnly = toDateOnly(body.date);
    const today = getTodayIstDateOnly();
    if (dateOnly > today) {
      throw new AppError(400, 'Cannot mark attendance for a future date', 'INVALID_DATE');
    }

    const record = await prisma.attendance.upsert({
      where: { userId_date: { userId: body.userId, date: dateOnly } },
      update: {
        status: body.status,
        notes: body.notes ?? undefined,
      },
      create: {
        userId: body.userId,
        date: dateOnly,
        status: body.status,
        notes: body.notes || null,
      },
      include: attendanceInclude,
    });

    await recordAudit(req, {
      action: 'ATTENDANCE_MANAGED',
      entityType: 'ATTENDANCE',
      entityId: record.id,
      metadata: { targetUserId: body.userId, date: body.date, status: body.status },
    });

    res.json({ attendance: record });
  })
);

export default router;
