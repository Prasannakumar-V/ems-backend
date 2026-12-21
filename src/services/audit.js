import { prisma } from '../config/prisma.js';

/**
 * Records an immutable audit log entry for security and compliance tracking.
 */
export async function recordAudit(req, { actorId = null, action, entityType, entityId = null, metadata = null }) {
  const resolvedActorId = actorId ?? req?.user?.id ?? null;
  const ipAddress =
    req?.headers?.['x-forwarded-for']?.toString().split(',')[0]?.trim() ||
    req?.ip ||
    null;
  const userAgent = req?.headers?.['user-agent']?.toString().slice(0, 255) || null;

  await prisma.auditLog.create({
    data: {
      actorId: resolvedActorId,
      action,
      entityType,
      entityId: entityId ? String(entityId) : null,
      metadata: metadata ?? undefined,
      ipAddress,
      userAgent,
    },
  });
}
