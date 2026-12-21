import { prisma } from '../config/prisma.js';

/**
 * Generates the next sequential EMP-XXXX identifier.
 */
export async function generateNextEmployeeId() {
  const users = await prisma.user.findMany({
    where: { employeeId: { startsWith: 'EMP-' } },
    select: { employeeId: true },
  });

  let maxNum = 0;
  for (const u of users) {
    const match = /^EMP-(\d+)$/.exec(u.employeeId || '');
    if (match) {
      const num = Number.parseInt(match[1], 10);
      if (num > maxNum) maxNum = num;
    }
  }

  return `EMP-${String(maxNum + 1).padStart(4, '0')}`;
}
