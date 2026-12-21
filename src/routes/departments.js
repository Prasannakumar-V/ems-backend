import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma.js';
import { requireActive, requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../services/audit.js';
import { AppError, asyncHandler } from '../utils/errors.js';
import { buildPaginatedResponse, parseBody, parsePagination, uuidSchema } from '../utils/validate.js';

const router = Router();
router.use(requireAuth, requireActive);

const departmentInclude = {
  head: { select: { id: true, name: true, email: true, designation: true } },
  _count: { select: { employees: true } },
};

const createDepartmentSchema = z.object({
  name: z.string().trim().min(2).max(100),
  code: z
    .string()
    .trim()
    .min(2)
    .max(20)
    .regex(/^[A-Za-z0-9_-]+$/, 'Code can only contain letters, numbers, hyphens, and underscores')
    .transform((v) => v.toUpperCase()),
  description: z.string().trim().max(500).nullable().optional(),
  headId: uuidSchema.nullable().optional(),
});

const updateDepartmentSchema = createDepartmentSchema.partial().strict();

async function validateHead(headId) {
  if (!headId) return;
  const user = await prisma.user.findUnique({ where: { id: headId } });
  if (!user || user.status !== 'ACTIVE') {
    throw new AppError(400, 'Department head must be an active user', 'INVALID_HEAD');
  }
}

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query);
    const search = req.query.search ? String(req.query.search).trim() : '';

    const where = search
      ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { code: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {};

    const [items, total] = await Promise.all([
      prisma.department.findMany({
        where,
        include: departmentInclude,
        orderBy: { name: 'asc' },
        skip,
        take: limit,
      }),
      prisma.department.count({ where }),
    ]);

    res.json(buildPaginatedResponse(items, total, page, limit));
  })
);

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = parseBody(uuidSchema, req.params.id);
    const department = await prisma.department.findUnique({
      where: { id },
      include: departmentInclude,
    });
    if (!department) {
      throw new AppError(404, 'Department not found', 'NOT_FOUND');
    }
    res.json({ department });
  })
);

router.post(
  '/',
  requireRole('ADMIN'),
  asyncHandler(async (req, res) => {
    const body = parseBody(createDepartmentSchema, req.body);
    await validateHead(body.headId);

    const created = await prisma.department.create({
      data: {
        name: body.name,
        code: body.code,
        description: body.description || null,
        headId: body.headId || null,
      },
      include: departmentInclude,
    });

    await recordAudit(req, {
      action: 'DEPARTMENT_CREATED',
      entityType: 'DEPARTMENT',
      entityId: created.id,
      metadata: { name: created.name, code: created.code },
    });

    res.status(201).json({ department: created });
  })
);

router.patch(
  '/:id',
  requireRole('ADMIN'),
  asyncHandler(async (req, res) => {
    const id = parseBody(uuidSchema, req.params.id);
    const body = parseBody(updateDepartmentSchema, req.body);

    const existing = await prisma.department.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError(404, 'Department not found', 'NOT_FOUND');
    }

    if (body.headId !== undefined) {
      await validateHead(body.headId);
    }

    const updated = await prisma.department.update({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.code !== undefined ? { code: body.code } : {}),
        ...(body.description !== undefined ? { description: body.description || null } : {}),
        ...(body.headId !== undefined ? { headId: body.headId || null } : {}),
      },
      include: departmentInclude,
    });

    await recordAudit(req, {
      action: 'DEPARTMENT_UPDATED',
      entityType: 'DEPARTMENT',
      entityId: updated.id,
      metadata: { updatedFields: Object.keys(body) },
    });

    res.json({ department: updated });
  })
);

router.delete(
  '/:id',
  requireRole('ADMIN'),
  asyncHandler(async (req, res) => {
    const id = parseBody(uuidSchema, req.params.id);
    const department = await prisma.department.findUnique({
      where: { id },
      include: { _count: { select: { employees: true } } },
    });
    if (!department) {
      throw new AppError(404, 'Department not found', 'NOT_FOUND');
    }
    if (department._count.employees > 0) {
      throw new AppError(
        409,
        'Cannot delete a department that still has assigned employees',
        'DEPARTMENT_IN_USE'
      );
    }

    await prisma.department.delete({ where: { id } });

    await recordAudit(req, {
      action: 'DEPARTMENT_DELETED',
      entityType: 'DEPARTMENT',
      entityId: id,
      metadata: { name: department.name, code: department.code },
    });

    res.json({ message: 'Department deleted successfully' });
  })
);

export default router;
