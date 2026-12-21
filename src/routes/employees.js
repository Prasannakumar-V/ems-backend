import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma.js';
import { requireActive, requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../services/audit.js';
import { generateNextEmployeeId } from '../services/employeeId.js';
import { getTodayIstDateOnly, toDateOnly } from '../utils/date.js';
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

const roleEnum = z.enum(['ADMIN', 'HR', 'MANAGER', 'EMPLOYEE']);
const statusEnum = z.enum(['PENDING', 'ACTIVE', 'REJECTED', 'INACTIVE']);

const employeeInclude = {
  department: { select: { id: true, name: true, code: true } },
  manager: { select: { id: true, name: true, email: true, designation: true } },
  _count: { select: { directReports: true } },
};

const createEmployeeSchema = z.object({
  email: z.string().trim().email().transform((v) => v.toLowerCase()),
  name: z.string().trim().min(2).max(100),
  employeeId: z.string().trim().min(2).max(30).optional(),
  phone: z.string().trim().max(25).nullable().optional(),
  designation: z.string().trim().max(100).nullable().optional(),
  joiningDate: dateStringSchema.nullable().optional(),
  role: roleEnum.default('EMPLOYEE'),
  departmentId: uuidSchema.nullable().optional(),
  managerId: uuidSchema.nullable().optional(),
});

const updateEmployeeSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    employeeId: z.string().trim().min(2).max(30).nullable().optional(),
    phone: z.string().trim().max(25).nullable().optional(),
    designation: z.string().trim().max(100).nullable().optional(),
    joiningDate: dateStringSchema.nullable().optional(),
    role: roleEnum.optional(),
    status: statusEnum.optional(),
    departmentId: uuidSchema.nullable().optional(),
    managerId: uuidSchema.nullable().optional(),
  })
  .strict();

const approvalSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  role: roleEnum.optional(),
  employeeId: z.string().trim().min(2).max(30).optional(),
  designation: z.string().trim().max(100).nullable().optional(),
  departmentId: uuidSchema.nullable().optional(),
  managerId: uuidSchema.nullable().optional(),
  joiningDate: dateStringSchema.nullable().optional(),
});

const statusChangeSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

async function assertNotLastAdmin(targetUser, nextRole, nextStatus) {
  const isCurrentlyActiveAdmin = targetUser.role === 'ADMIN' && targetUser.status === 'ACTIVE';
  const willStillBeActiveAdmin = nextRole === 'ADMIN' && nextStatus === 'ACTIVE';

  if (isCurrentlyActiveAdmin && !willStillBeActiveAdmin) {
    const activeAdmins = await prisma.user.count({
      where: { role: 'ADMIN', status: 'ACTIVE' },
    });
    if (activeAdmins <= 1) {
      throw new AppError(409, 'Cannot remove, demote, or deactivate the last active Admin', 'LAST_ADMIN_PROTECTED');
    }
  }
}

async function validateDepartmentAndManager(departmentId, managerId, targetUserId = null) {
  if (departmentId) {
    const dept = await prisma.department.findUnique({ where: { id: departmentId } });
    if (!dept) throw new AppError(400, 'Selected department does not exist', 'INVALID_DEPARTMENT');
  }
  if (managerId) {
    if (targetUserId && managerId === targetUserId) {
      throw new AppError(400, 'An employee cannot be their own manager', 'SELF_MANAGER_INVALID');
    }
    const mgr = await prisma.user.findUnique({ where: { id: managerId } });
    if (!mgr || mgr.status !== 'ACTIVE') {
      throw new AppError(400, 'Selected manager must be an active user', 'INVALID_MANAGER');
    }
  }
}

/**
 * GET /api/employees/managers
 * Returns active users who can act as managers or department heads.
 */
router.get(
  '/managers',
  requireRole('ADMIN', 'HR'),
  asyncHandler(async (_req, res) => {
    const managers = await prisma.user.findMany({
      where: {
        status: 'ACTIVE',
        role: { in: ['ADMIN', 'HR', 'MANAGER'] },
      },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        designation: true,
        employeeId: true,
      },
    });
    res.json({ items: managers });
  })
);

/**
 * GET /api/employees
 * Admin & HR: all employees. Manager: self + direct reports. Employee: forbidden.
 */
router.get(
  '/',
  requireRole('ADMIN', 'HR', 'MANAGER'),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const { search, status, role, departmentId, managerId } = req.query;

    const where = {};

    if (req.user.role === 'MANAGER') {
      where.OR = [{ id: req.user.id }, { managerId: req.user.id }];
    }

    if (status && statusEnum.safeParse(status).success) {
      where.status = status;
    }
    if (role && roleEnum.safeParse(role).success) {
      where.role = role;
    }
    if (departmentId && uuidSchema.safeParse(departmentId).success) {
      where.departmentId = departmentId;
    }
    if (managerId && uuidSchema.safeParse(managerId).success) {
      where.managerId = managerId;
    }
    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { email: { contains: q, mode: 'insensitive' } },
            { employeeId: { contains: q, mode: 'insensitive' } },
            { designation: { contains: q, mode: 'insensitive' } },
          ],
        },
      ];
    }

    const [items, total] = await Promise.all([
      prisma.user.findMany({
        where,
        include: employeeInclude,
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);

    res.json(buildPaginatedResponse(items, total, page, limit));
  })
);

/**
 * GET /api/employees/:id
 */
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = parseBody(uuidSchema, req.params.id);
    const target = await prisma.user.findUnique({
      where: { id },
      include: employeeInclude,
    });
    if (!target) {
      throw new AppError(404, 'Employee not found', 'NOT_FOUND');
    }

    const isAdminOrHr = req.user.role === 'ADMIN' || req.user.role === 'HR';
    const isSelf = req.user.id === target.id;
    const isManagersReport = req.user.role === 'MANAGER' && target.managerId === req.user.id;

    if (!isAdminOrHr && !isSelf && !isManagersReport) {
      throw new AppError(403, 'You do not have permission to view this employee', 'FORBIDDEN');
    }

    res.json({ employee: target });
  })
);

/**
 * POST /api/employees
 * Admin or HR pre-creates an ACTIVE employee. HR cannot create ADMIN.
 */
router.post(
  '/',
  requireRole('ADMIN', 'HR'),
  asyncHandler(async (req, res) => {
    const body = parseBody(createEmployeeSchema, req.body);

    if (req.user.role === 'HR' && body.role === 'ADMIN') {
      throw new AppError(403, 'HR cannot create Admin accounts', 'FORBIDDEN');
    }

    await validateDepartmentAndManager(body.departmentId, body.managerId);

    const employeeId = body.employeeId || (await generateNextEmployeeId());
    const joiningDate = body.joiningDate ? toDateOnly(body.joiningDate) : getTodayIstDateOnly();

    const created = await prisma.user.create({
      data: {
        email: body.email,
        name: body.name,
        employeeId,
        phone: body.phone || null,
        designation: body.designation || null,
        joiningDate,
        role: body.role,
        status: 'ACTIVE',
        departmentId: body.departmentId || null,
        managerId: body.managerId || null,
      },
      include: employeeInclude,
    });

    await recordAudit(req, {
      action: 'EMPLOYEE_CREATED',
      entityType: 'USER',
      entityId: created.id,
      metadata: { email: created.email, role: created.role, employeeId: created.employeeId },
    });

    res.status(201).json({ employee: created });
  })
);

/**
 * PATCH /api/employees/:id
 * Admin or HR edits employee details.
 * Guardrails:
 * - Nobody can change their own role or status.
 * - HR cannot modify an Admin or promote anyone to Admin.
 * - Last active Admin cannot be demoted or deactivated.
 */
router.patch(
  '/:id',
  requireRole('ADMIN', 'HR'),
  asyncHandler(async (req, res) => {
    const id = parseBody(uuidSchema, req.params.id);
    const body = parseBody(updateEmployeeSchema, req.body);

    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) {
      throw new AppError(404, 'Employee not found', 'NOT_FOUND');
    }

    if (req.user.id === target.id) {
      if (body.role !== undefined && body.role !== target.role) {
        throw new AppError(403, 'You cannot change your own role', 'SELF_ROLE_CHANGE_FORBIDDEN');
      }
      if (body.status !== undefined && body.status !== target.status) {
        throw new AppError(403, 'You cannot change your own status', 'SELF_STATUS_CHANGE_FORBIDDEN');
      }
    }

    if (req.user.role === 'HR') {
      if (target.role === 'ADMIN') {
        throw new AppError(403, 'HR cannot modify Admin accounts', 'FORBIDDEN');
      }
      if (body.role === 'ADMIN') {
        throw new AppError(403, 'HR cannot assign the Admin role', 'FORBIDDEN');
      }
    }

    const nextRole = body.role ?? target.role;
    const nextStatus = body.status ?? target.status;
    await assertNotLastAdmin(target, nextRole, nextStatus);

    await validateDepartmentAndManager(
      body.departmentId === undefined ? target.departmentId : body.departmentId,
      body.managerId === undefined ? target.managerId : body.managerId,
      target.id
    );

    const updated = await prisma.user.update({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.employeeId !== undefined ? { employeeId: body.employeeId || null } : {}),
        ...(body.phone !== undefined ? { phone: body.phone || null } : {}),
        ...(body.designation !== undefined ? { designation: body.designation || null } : {}),
        ...(body.joiningDate !== undefined
          ? { joiningDate: body.joiningDate ? toDateOnly(body.joiningDate) : null }
          : {}),
        ...(body.role !== undefined ? { role: body.role } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.departmentId !== undefined ? { departmentId: body.departmentId || null } : {}),
        ...(body.managerId !== undefined ? { managerId: body.managerId || null } : {}),
      },
      include: employeeInclude,
    });

    await recordAudit(req, {
      action: 'EMPLOYEE_UPDATED',
      entityType: 'USER',
      entityId: updated.id,
      metadata: {
        previousRole: target.role,
        newRole: updated.role,
        previousStatus: target.status,
        newStatus: updated.status,
        updatedFields: Object.keys(body),
      },
    });

    res.json({ employee: updated });
  })
);

/**
 * PATCH /api/employees/:id/approval
 * Admin or HR approves or rejects a PENDING sign-up.
 */
router.patch(
  '/:id/approval',
  requireRole('ADMIN', 'HR'),
  asyncHandler(async (req, res) => {
    const id = parseBody(uuidSchema, req.params.id);
    const body = parseBody(approvalSchema, req.body);

    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) {
      throw new AppError(404, 'User not found', 'NOT_FOUND');
    }
    if (target.id === req.user.id) {
      throw new AppError(403, 'You cannot approve or reject your own account', 'FORBIDDEN');
    }
    if (target.status !== 'PENDING') {
      throw new AppError(409, 'Only PENDING accounts can be approved or rejected', 'NOT_PENDING');
    }

    if (body.decision === 'APPROVE') {
      const assignedRole = body.role ?? 'EMPLOYEE';
      if (req.user.role === 'HR' && assignedRole === 'ADMIN') {
        throw new AppError(403, 'HR cannot approve a user as Admin', 'FORBIDDEN');
      }

      await validateDepartmentAndManager(body.departmentId, body.managerId, target.id);
      const employeeId = body.employeeId || target.employeeId || (await generateNextEmployeeId());
      const joiningDate = body.joiningDate
        ? toDateOnly(body.joiningDate)
        : target.joiningDate || getTodayIstDateOnly();

      const approved = await prisma.user.update({
        where: { id },
        data: {
          status: 'ACTIVE',
          role: assignedRole,
          employeeId,
          joiningDate,
          ...(body.designation !== undefined ? { designation: body.designation || null } : {}),
          ...(body.departmentId !== undefined ? { departmentId: body.departmentId || null } : {}),
          ...(body.managerId !== undefined ? { managerId: body.managerId || null } : {}),
        },
        include: employeeInclude,
      });

      await recordAudit(req, {
        action: 'USER_APPROVED',
        entityType: 'USER',
        entityId: approved.id,
        metadata: { email: approved.email, role: approved.role, employeeId: approved.employeeId },
      });

      return res.json({ employee: approved });
    }

    const rejected = await prisma.user.update({
      where: { id },
      data: { status: 'REJECTED' },
      include: employeeInclude,
    });

    await recordAudit(req, {
      action: 'USER_REJECTED',
      entityType: 'USER',
      entityId: rejected.id,
      metadata: { email: rejected.email },
    });

    res.json({ employee: rejected });
  })
);

/**
 * PATCH /api/employees/:id/status
 * Admin or HR activates/deactivates an employee.
 */
router.patch(
  '/:id/status',
  requireRole('ADMIN', 'HR'),
  asyncHandler(async (req, res) => {
    const id = parseBody(uuidSchema, req.params.id);
    const { status } = parseBody(statusChangeSchema, req.body);

    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) {
      throw new AppError(404, 'Employee not found', 'NOT_FOUND');
    }
    if (target.id === req.user.id) {
      throw new AppError(403, 'You cannot change your own status', 'SELF_STATUS_CHANGE_FORBIDDEN');
    }
    if (req.user.role === 'HR' && target.role === 'ADMIN') {
      throw new AppError(403, 'HR cannot deactivate or modify Admin accounts', 'FORBIDDEN');
    }

    await assertNotLastAdmin(target, target.role, status);

    const updated = await prisma.user.update({
      where: { id },
      data: { status },
      include: employeeInclude,
    });

    await recordAudit(req, {
      action: status === 'INACTIVE' ? 'EMPLOYEE_DEACTIVATED' : 'EMPLOYEE_ACTIVATED',
      entityType: 'USER',
      entityId: updated.id,
      metadata: { previousStatus: target.status, newStatus: status },
    });

    res.json({ employee: updated });
  })
);

export default router;
