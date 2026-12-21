import { Router } from 'express';
import { prisma } from '../config/prisma.js';
import { requireActive, requireAuth } from '../middleware/auth.js';
import { getTodayIstDateOnly } from '../utils/date.js';
import { asyncHandler } from '../utils/errors.js';

const router = Router();
router.use(requireAuth, requireActive);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const today = getTodayIstDateOnly();
    const userId = req.user.id;
    const role = req.user.role;

    const [todayAttendance, myPendingLeaves, myOpenTasks] = await Promise.all([
      prisma.attendance.findUnique({
        where: { userId_date: { userId, date: today } },
      }),
      prisma.leaveRequest.count({
        where: { userId, status: 'PENDING' },
      }),
      prisma.task.count({
        where: { assigneeId: userId, status: { in: ['TODO', 'IN_PROGRESS', 'IN_REVIEW'] } },
      }),
    ]);

    const summary = {
      role,
      todayAttendance,
      personal: {
        myPendingLeaves,
        myOpenTasks,
      },
    };

    if (role === 'ADMIN' || role === 'HR') {
      const [
        activeEmployees,
        pendingApprovals,
        inactiveEmployees,
        departmentsCount,
        pendingLeavesCount,
        todayCheckedInCount,
        recentPendingUsers,
      ] = await Promise.all([
        prisma.user.count({ where: { status: 'ACTIVE' } }),
        prisma.user.count({ where: { status: 'PENDING' } }),
        prisma.user.count({ where: { status: 'INACTIVE' } }),
        prisma.department.count(),
        prisma.leaveRequest.count({ where: { status: 'PENDING' } }),
        prisma.attendance.count({ where: { date: today, checkInAt: { not: null } } }),
        prisma.user.findMany({
          where: { status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: { id: true, name: true, email: true, avatarUrl: true, createdAt: true },
        }),
      ]);

      summary.org = {
        activeEmployees,
        pendingApprovals,
        inactiveEmployees,
        departmentsCount,
        pendingLeavesCount,
        todayCheckedInCount,
      };
      summary.recentPendingUsers = recentPendingUsers;

      if (role === 'ADMIN') {
        summary.recentAuditLogs = await prisma.auditLog.findMany({
          orderBy: { createdAt: 'desc' },
          take: 6,
          include: {
            actor: { select: { id: true, name: true, email: true, role: true } },
          },
        });
      }
    } else if (role === 'MANAGER') {
      const [teamCount, teamCheckedInToday, teamPendingLeaves, teamTasksGrouped, recentTeamLeaves] =
        await Promise.all([
          prisma.user.count({ where: { managerId: userId, status: 'ACTIVE' } }),
          prisma.attendance.count({
            where: {
              date: today,
              checkInAt: { not: null },
              user: { managerId: userId },
            },
          }),
          prisma.leaveRequest.count({
            where: { status: 'PENDING', user: { managerId: userId } },
          }),
          prisma.task.groupBy({
            by: ['status'],
            where: {
              OR: [{ createdById: userId }, { assignee: { managerId: userId } }, { assigneeId: userId }],
            },
            _count: { _all: true },
          }),
          prisma.leaveRequest.findMany({
            where: { status: 'PENDING', user: { managerId: userId } },
            orderBy: { createdAt: 'desc' },
            take: 5,
            include: {
              user: { select: { id: true, name: true, email: true, employeeId: true } },
            },
          }),
        ]);

      summary.team = {
        teamCount,
        teamCheckedInToday,
        teamPendingLeaves,
        tasksByStatus: teamTasksGrouped.reduce((acc, row) => {
          acc[row.status] = row._count._all;
          return acc;
        }, {}),
      };
      summary.recentTeamLeaves = recentTeamLeaves;
    } else {
      const [myTasksGrouped, myLeavesGrouped, recentTasks] = await Promise.all([
        prisma.task.groupBy({
          by: ['status'],
          where: { assigneeId: userId },
          _count: { _all: true },
        }),
        prisma.leaveRequest.groupBy({
          by: ['status'],
          where: { userId },
          _count: { _all: true },
        }),
        prisma.task.findMany({
          where: { assigneeId: userId },
          orderBy: [{ status: 'asc' }, { dueDate: 'asc' }, { createdAt: 'desc' }],
          take: 5,
          include: {
            createdBy: { select: { id: true, name: true } },
          },
        }),
      ]);

      summary.employee = {
        tasksByStatus: myTasksGrouped.reduce((acc, row) => {
          acc[row.status] = row._count._all;
          return acc;
        }, {}),
        leavesByStatus: myLeavesGrouped.reduce((acc, row) => {
          acc[row.status] = row._count._all;
          return acc;
        }, {}),
        recentTasks,
      };
    }

    res.json(summary);
  })
);

export default router;
