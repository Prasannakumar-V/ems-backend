import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma.js';
import { requireActive, requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../services/audit.js';
import { toDateOnly } from '../utils/date.js';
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

const taskStatusEnum = z.enum(['TODO', 'IN_PROGRESS', 'IN_REVIEW', 'COMPLETED', 'CANCELLED']);
const taskPriorityEnum = z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']);

const taskInclude = {
  assignee: {
    select: { id: true, name: true, email: true, employeeId: true, managerId: true },
  },
  createdBy: {
    select: { id: true, name: true, email: true, role: true },
  },
};

const createTaskSchema = z.object({
  title: z.string().trim().min(3, 'Title must be at least 3 characters').max(150),
  description: z.string().trim().max(2000).nullable().optional(),
  priority: taskPriorityEnum.default('MEDIUM'),
  dueDate: dateStringSchema.nullable().optional(),
  assigneeId: uuidSchema,
});

const updateTaskSchema = z
  .object({
    title: z.string().trim().min(3).max(150).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    status: taskStatusEnum.optional(),
    priority: taskPriorityEnum.optional(),
    dueDate: dateStringSchema.nullable().optional(),
    assigneeId: uuidSchema.optional(),
  })
  .strict();

async function assertAssigneeAllowed(actor, assigneeId) {
  const assignee = await prisma.user.findUnique({
    where: { id: assigneeId },
    select: { id: true, status: true, managerId: true },
  });
  if (!assignee) {
    throw new AppError(400, 'Task assignee does not exist', 'INVALID_ASSIGNEE');
  }
  if (actor.role === 'MANAGER' && assignee.id !== actor.id && assignee.managerId !== actor.id) {
    throw new AppError(403, 'Managers can only assign tasks to themselves or their direct reports', 'FORBIDDEN');
  }
  if (assignee.status !== 'ACTIVE') {
    throw new AppError(400, 'Task assignee must be an active user', 'INVALID_ASSIGNEE');
  }
}

/**
 * GET /api/tasks/assignees
 * Returns users the current Admin or Manager can assign tasks to.
 */
router.get(
  '/assignees',
  requireRole('ADMIN', 'MANAGER'),
  asyncHandler(async (req, res) => {
    const where =
      req.user.role === 'ADMIN'
        ? { status: 'ACTIVE' }
        : { status: 'ACTIVE', OR: [{ id: req.user.id }, { managerId: req.user.id }] };

    const users = await prisma.user.findMany({
      where,
      orderBy: { name: 'asc' },
      select: { id: true, name: true, email: true, employeeId: true, role: true, designation: true },
    });
    res.json({ items: users });
  })
);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const { status, priority, assigneeId, search } = req.query;

    const where = {};

    if (req.user.role === 'EMPLOYEE' || req.user.role === 'HR') {
      if (assigneeId && assigneeId !== req.user.id) {
        throw new AppError(403, 'You can only view tasks assigned to you', 'FORBIDDEN');
      }
      where.assigneeId = req.user.id;
    } else if (req.user.role === 'MANAGER') {
      const teamScope = {
        OR: [{ createdById: req.user.id }, { assigneeId: req.user.id }, { assignee: { managerId: req.user.id } }],
      };
      if (assigneeId) {
        const parsedId = parseBody(uuidSchema, assigneeId);
        if (parsedId !== req.user.id) {
          const target = await prisma.user.findUnique({ where: { id: parsedId }, select: { managerId: true } });
          if (!target || target.managerId !== req.user.id) {
            throw new AppError(403, 'You can only filter tasks for your own team', 'FORBIDDEN');
          }
        }
        where.AND = [teamScope, { assigneeId: parsedId }];
      } else {
        Object.assign(where, teamScope);
      }
    } else if (assigneeId) {
      where.assigneeId = parseBody(uuidSchema, assigneeId);
    }

    if (status && taskStatusEnum.safeParse(status).success) {
      where.status = status;
    }
    if (priority && taskPriorityEnum.safeParse(priority).success) {
      where.priority = priority;
    }
    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { title: { contains: q, mode: 'insensitive' } },
            { description: { contains: q, mode: 'insensitive' } },
          ],
        },
      ];
    }

    const [items, total] = await Promise.all([
      prisma.task.findMany({
        where,
        include: taskInclude,
        orderBy: [{ status: 'asc' }, { dueDate: 'asc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
      }),
      prisma.task.count({ where }),
    ]);

    res.json(buildPaginatedResponse(items, total, page, limit));
  })
);

router.post(
  '/',
  requireRole('ADMIN', 'MANAGER'),
  asyncHandler(async (req, res) => {
    const body = parseBody(createTaskSchema, req.body);
    await assertAssigneeAllowed(req.user, body.assigneeId);

    const created = await prisma.task.create({
      data: {
        title: body.title,
        description: body.description || null,
        priority: body.priority,
        dueDate: body.dueDate ? toDateOnly(body.dueDate) : null,
        assigneeId: body.assigneeId,
        createdById: req.user.id,
      },
      include: taskInclude,
    });

    await recordAudit(req, {
      action: 'TASK_CREATED',
      entityType: 'TASK',
      entityId: created.id,
      metadata: { title: created.title, assigneeId: created.assigneeId, priority: created.priority },
    });

    res.status(201).json({ task: created });
  })
);

router.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = parseBody(uuidSchema, req.params.id);
    const body = parseBody(updateTaskSchema, req.body);

    const task = await prisma.task.findUnique({
      where: { id },
      include: { assignee: { select: { id: true, managerId: true } } },
    });
    if (!task) {
      throw new AppError(404, 'Task not found', 'NOT_FOUND');
    }

    const isAdmin = req.user.role === 'ADMIN';
    const isManagerOfTask =
      req.user.role === 'MANAGER' &&
      (task.createdById === req.user.id || task.assignee.managerId === req.user.id || task.assigneeId === req.user.id);
    const isAssignee = task.assigneeId === req.user.id;

    if (!isAdmin && !isManagerOfTask && !isAssignee) {
      throw new AppError(403, 'You do not have permission to update this task', 'FORBIDDEN');
    }

    if (!isAdmin && !isManagerOfTask) {
      // Assignee who is Employee/HR can ONLY update status
      const nonStatusFields = Object.keys(body).filter((k) => k !== 'status');
      if (nonStatusFields.length > 0) {
        throw new AppError(403, 'You can only update the status of your assigned tasks', 'FORBIDDEN');
      }
    }

    if (body.assigneeId !== undefined) {
      await assertAssigneeAllowed(req.user, body.assigneeId);
    }

    const nextStatus = body.status ?? task.status;
    const completedAt =
      nextStatus === 'COMPLETED'
        ? task.completedAt || new Date()
        : body.status !== undefined
          ? null
          : task.completedAt;

    const updated = await prisma.task.update({
      where: { id },
      data: {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.description !== undefined ? { description: body.description || null } : {}),
        ...(body.status !== undefined ? { status: body.status, completedAt } : {}),
        ...(body.priority !== undefined ? { priority: body.priority } : {}),
        ...(body.dueDate !== undefined ? { dueDate: body.dueDate ? toDateOnly(body.dueDate) : null } : {}),
        ...(body.assigneeId !== undefined ? { assigneeId: body.assigneeId } : {}),
      },
      include: taskInclude,
    });

    await recordAudit(req, {
      action: 'TASK_UPDATED',
      entityType: 'TASK',
      entityId: updated.id,
      metadata: { updatedFields: Object.keys(body), status: updated.status },
    });

    res.json({ task: updated });
  })
);

router.delete(
  '/:id',
  requireRole('ADMIN', 'MANAGER'),
  asyncHandler(async (req, res) => {
    const id = parseBody(uuidSchema, req.params.id);
    const task = await prisma.task.findUnique({
      where: { id },
      include: { assignee: { select: { managerId: true } } },
    });

    if (!task) {
      throw new AppError(404, 'Task not found', 'NOT_FOUND');
    }

    if (
      req.user.role === 'MANAGER' &&
      task.createdById !== req.user.id &&
      task.assignee.managerId !== req.user.id
    ) {
      throw new AppError(403, 'Managers can only delete tasks within their own team', 'FORBIDDEN');
    }

    await prisma.task.delete({ where: { id } });

    await recordAudit(req, {
      action: 'TASK_DELETED',
      entityType: 'TASK',
      entityId: id,
      metadata: { title: task.title },
    });

    res.json({ message: 'Task deleted successfully' });
  })
);

export default router;
