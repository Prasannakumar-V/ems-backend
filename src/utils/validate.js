import { z } from 'zod';
import { AppError } from './errors.js';

export const dateStringSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format')
  .refine((val) => {
    const parsed = new Date(`${val}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(val);
  }, 'Invalid calendar date');

export const uuidSchema = z.string().uuid('Invalid UUID identifier');

export function parseBody(schema, data) {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new AppError(400, 'Validation failed', 'VALIDATION_ERROR', result.error.flatten().fieldErrors);
  }
  return result.data;
}

export function parsePagination(query) {
  const schema = z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(10),
  });
  const parsed = schema.safeParse(query);
  if (!parsed.success) {
    throw new AppError(400, 'Invalid pagination parameters', 'VALIDATION_ERROR', parsed.error.flatten().fieldErrors);
  }
  const { page, limit } = parsed.data;
  return { page, limit, skip: (page - 1) * limit };
}

export function buildPaginatedResponse(items, total, page, limit) {
  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}
