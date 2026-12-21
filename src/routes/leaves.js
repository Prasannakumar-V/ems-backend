import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma.js';
import { requireActive, requireAuth } from '../middleware/auth.js';
import { recordAudit } from '../services/audit.js';
import { countDaysInclusive, toDateOnly } from '../utils/date.js';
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

const leaveTypeEnum = z.enum(['CASUAL', 'SICK', 'EARNED', 'UNPAID']);
const leaveStatusEnum = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']);

const leaveInclude = {
  user: {
    select: {
      id: true,
      name: true,
      email: true,
      employeeId: true,
      managerId: true,
      department: { select: { id: true, name: true, code: true } },
    },
  },
  reviewer: {
    select: { id: true, name: true, email: true, role: true },
  },
};

const applyLeaveSchema = z.object({
  type: leaveTypeEnum,
  startDate: dateStringSchema,
  endDate: dateStringSchema,
  reason: z.string().trim().min(5, 'Reason must be at least 5 characters').max(500),
});

const reviewLeaveSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  reviewComment: z.string().trim().max(300).nullable().optional(),
});

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const { status, type, userId, scope } = req.query;

    const where = {};

    if (req.user.role === 'EMPLOYEE') {
      if (userId && userId !== req.user.id) {
        throw new AppError(403, 'You can only view your own leave requests', 'FORBIDDEN');
      }
      where.userId = req.user.id;
    } else if (req.user.role === 'MANAGER') {
      if (scope === 'mine') {
        where.userId = req.user.id;
      } else if (scope === 'team') {
        where.user = { managerId: req.user.id };
      } else if (userId) {
        const parsedUserId = parseBody(uuidSchema, userId);
        if (parsedUserId !== req.user.id) {
          const target = await prisma.user.findUnique({ where: { id: parsedUserId }, select: { managerId: true } });
          if (!target || target.managerId !== req.user.id) {
            throw new AppError(403, 'You can only view leave requests for yourself or your direct reports', 'FORBIDDEN');
          }
        }
        where.userId = parsedUserId;
      } else {
        where.OR = [{ userId: req.user.id }, { user: { managerId: req.user.id } }];
      }
    } else {
      if (scope === 'mine') {
        where.userId = req.user.id;
      } else if (userId) {
        where.userId = parseBody(uuidSchema, userId);
      }
    }

    if (status && leaveStatusEnum.safeParse(status).success) {
      where.status = status;
    }
    if (type && leaveTypeEnum.safeParse(type).success) {
      where.type = type;
    }

    const [items, total] = await Promise.all([
      prisma.leaveRequest.findMany({
        where,
        include: leaveInclude,
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
      }),
      prisma.leaveRequest.count({ where }),
    ]);

    res.json(buildPaginatedResponse(items, total, page, limit));
  })
);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const body = parseBody(applyLeaveSchema, req.body);

    if (body.endDate < body.startDate) {
      throw new AppError(400, 'End date must be on or after start date', 'INVALID_DATE_RANGE');
    }

    const startDate = toDateOnly(body.startDate);
    const endDate = toDateOnly(body.endDate);
    const daysCount = countDaysInclusive(body.startDate, body.endDate);

    if (daysCount > 60) {
      throw new AppError(400, 'Single leave request cannot exceed 60 days', 'LEAVE_TOO_LONG');
    }

    const overlapping = await prisma.leaveRequest.findFirst({
      where: {
        userId: req.user.id,
        status: { in: ['PENDING', 'APPROVED'] },
        startDate: { lte: endDate },
        endDate: { gte: startDate },
      },
    });

    if (overlapping) {
      throw new AppError(
        409,
        'You already have a pending or approved leave overlapping these dates',
        'OVERLAPPING_LEAVE'
      );
    }

    const created = await prisma.leaveRequest.create({
      data: {
        userId: req.user.id,
        type: body.type,
        startDate,
        endDate,
        daysCount,
        reason: body.reason,
        status: 'PENDING',
      },
      include: leaveInclude,
    });

    await recordAudit(req, {
      action: 'LEAVE_APPLIED',
      entityType: 'LEAVE_REQUEST',
      entityId: created.id,
      metadata: { type: created.type, startDate: body.startDate, endDate: body.endDate, daysCount },
    });

    res.status(201).json({ leave: created });
  })
);

router.patch(
  '/:id/review',
  asyncHandler(async (req, res) => {
    const id = parseBody(uuidSchema, req.params.id);
    const body = parseBody(reviewLeaveSchema, req.body);

    if (req.user.role === 'EMPLOYEE') {
      throw new AppError(403, 'Employees cannot approve or reject leave requests', 'FORBIDDEN');
    }

    const leave = await prisma.leaveRequest.findUnique({
      where: { id },
      include: { user: { select: { id: true, managerId: true, name: true, email: true } } },
    });

    if (!leave) {
      throw new AppError(404, 'Leave request not found', 'NOT_FOUND');
    }

    // Universal rule: nobody can approve or reject their own leave!
    if (leave.userId === req.user.id) {
      throw new AppError(403, 'You cannot approve or reject your own leave request', 'SELF_LEAVE_REVIEW_FORBIDDEN');
    }

    if (req.user.role === 'MANAGER' && leave.user.managerId !== req.user.id) {
      throw new AppError(403, 'Managers can only review leave requests from their direct reports', 'FORBIDDEN');
    }

    if (leave.status !== 'PENDING') {
      throw new AppError(409, 'Only PENDING leave requests can be reviewed', 'ALREADY_REVIEWED');
    }

    const updated = await prisma.leaveRequest.update({
      where: { id },
      data: {
        status: body.decision,
        reviewerId: req.user.id,
        reviewComment: body.reviewComment || null,
        reviewedAt: new Date(),
      },
      include: leaveInclude,
    });

    await recordAudit(req, {
      action: body.decision === 'APPROVED' ? 'LEAVE_APPROVED' : 'LEAVE_REJECTED',
      entityType: 'LEAVE_REQUEST',
      entityId: updated.id,
      metadata: { requesterId: leave.userId, decision: body.decision },
    });

    res.json({ leave: updated });
  })
);

router.patch(
  '/:id/cancel',
  asyncHandler(async (req, res) => {
    const id = parseBody(uuidSchema, req.params.id);
    const leave = await prisma.leaveRequest.findUnique({ where: { id } });

    if (!leave) {
      throw new AppError(404, 'Leave request not found', 'NOT_FOUND');
    }
    if (leave.userId !== req.user.id) {
      throw new AppError(403, 'You can only cancel your own leave requests', 'FORBIDDEN');
    }
    if (leave.status !== 'PENDING') {
      throw new AppError(409, 'Only PENDING leave requests can be cancelled', 'CANNOT_CANCEL');
    }

    const updated = await prisma.leaveRequest.update({
      where: { id },
      data: { status: 'CANCELLED' },
      include: leaveInclude,
    });

    await recordAudit(req, {
      action: 'LEAVE_CANCELLED',
      entityType: 'LEAVE_REQUEST',
      entityId: updated.id,
    });

    res.json({ leave: updated });
  })
);

export default router;
