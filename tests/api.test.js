import { OAuth2Client } from 'google-auth-library';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_RUN_TAG = `p2test_${Date.now()}`;
const EMAILS = {
  admin: `${TEST_RUN_TAG}.admin@example.com`,
  hr: `${TEST_RUN_TAG}.hr@example.com`,
  manager: `${TEST_RUN_TAG}.manager@example.com`,
  emp1: `${TEST_RUN_TAG}.emp1@example.com`,
  emp2: `${TEST_RUN_TAG}.emp2@example.com`,
  pending: `${TEST_RUN_TAG}.pending@example.com`,
  rejected: `${TEST_RUN_TAG}.rejected@example.com`,
  unverified: `${TEST_RUN_TAG}.unverified@example.com`,
};

let app;
let prisma;
let verifySpy;

function mockGoogleTokenFor(payload) {
  return `mock-token:${JSON.stringify(payload)}`;
}

async function signInAs(agent, { email, name, sub, email_verified = true }) {
  const token = mockGoogleTokenFor({
    sub: sub || `sub-${email}`,
    email,
    name,
    email_verified,
    picture: 'https://example.com/avatar.png',
  });
  return agent.post('/api/auth/google').send({ idToken: token });
}

describe('EMS Backend API & RBAC Integration Suite', () => {
  const ids = {};
  const agents = {};

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ADMIN_EMAIL = EMAILS.admin;

    const [{ createApp }, prismaMod] = await Promise.all([
      import('../src/app.js'),
      import('../src/config/prisma.js'),
    ]);
    prisma = prismaMod.prisma;
    app = createApp();

    verifySpy = vi
      .spyOn(OAuth2Client.prototype, 'verifyIdToken')
      .mockImplementation(async ({ idToken }) => {
        if (!idToken || !idToken.startsWith('mock-token:')) {
          throw new Error('Invalid token');
        }
        const payload = JSON.parse(idToken.slice('mock-token:'.length));
        return { getPayload: () => payload };
      });
  });

  beforeEach(() => {
    // Keep mock intact across tests
    expect(verifySpy).toBeDefined();
  });

  afterAll(async () => {
    if (prisma) {
      const testUsers = await prisma.user.findMany({
        where: { email: { startsWith: TEST_RUN_TAG } },
        select: { id: true },
      });
      const userIds = testUsers.map((u) => u.id);

      if (userIds.length > 0) {
        await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
        await prisma.task.deleteMany({
          where: { OR: [{ assigneeId: { in: userIds } }, { createdById: { in: userIds } }] },
        });
        await prisma.leaveRequest.deleteMany({
          where: { OR: [{ userId: { in: userIds } }, { reviewerId: { in: userIds } }] },
        });
        await prisma.attendance.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.department.deleteMany({
          where: { code: { startsWith: 'P2T' } },
        });
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
      await prisma.$disconnect();
    }
    verifySpy?.mockRestore();
  });

  it('checks /api/health and rejects unauthenticated requests', async () => {
    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');
    expect(health.body.database).toBe('connected');

    for (const path of [
      '/api/me',
      '/api/dashboard',
      '/api/profile',
      '/api/employees',
      '/api/departments',
      '/api/attendance',
      '/api/leaves',
      '/api/tasks',
      '/api/audit-logs',
    ]) {
      const res = await request(app).get(path);
      expect(res.status).toBe(401);
    }
  });

  it('enforces real Google token verification, email_verified=true, ADMIN_EMAIL auto-activation, and PENDING sign-ups', async () => {
    const badToken = await request(app)
      .post('/api/auth/google')
      .send({ idToken: 'invalid-google-token-value' });
    expect(badToken.status).toBe(401);

    const unverified = await signInAs(request(app), {
      email: EMAILS.unverified,
      name: 'Unverified User',
      email_verified: false,
    });
    expect(unverified.status).toBe(403);

    // Admin auto-activation via ADMIN_EMAIL
    agents.admin = request.agent(app);
    const adminLogin = await signInAs(agents.admin, {
      email: EMAILS.admin,
      name: 'Admin User',
    });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.body.user.role).toBe('ADMIN');
    expect(adminLogin.body.user.status).toBe('ACTIVE');
    expect(adminLogin.headers['set-cookie']?.[0]).toContain('HttpOnly');
    expect(adminLogin.headers['set-cookie']?.[0]).toContain('SameSite=Lax');
    ids.admin = adminLogin.body.user.id;

    // First sign-in for non-admin creates PENDING user
    agents.hr = request.agent(app);
    const hrLogin = await signInAs(agents.hr, { email: EMAILS.hr, name: 'HR User' });
    expect(hrLogin.status).toBe(200);
    expect(hrLogin.body.user.status).toBe('PENDING');
    ids.hr = hrLogin.body.user.id;

    // Pending user can read /api/me but is blocked from all modules
    const hrMe = await agents.hr.get('/api/me');
    expect(hrMe.status).toBe(200);
    expect(hrMe.body.user.status).toBe('PENDING');

    for (const path of ['/api/dashboard', '/api/profile', '/api/departments', '/api/attendance/today', '/api/leaves', '/api/tasks']) {
      const res = await agents.hr.get(path);
      expect(res.status).toBe(403);
    }

    // Logout clears cookie
    const tempAgent = request.agent(app);
    await signInAs(tempAgent, { email: EMAILS.pending, name: 'Pending User' });
    const pendingMeBefore = await tempAgent.get('/api/me');
    expect(pendingMeBefore.status).toBe(200);
    ids.pending = pendingMeBefore.body.user.id;

    const logout = await tempAgent.post('/api/auth/logout');
    expect(logout.status).toBe(200);
    const pendingMeAfter = await tempAgent.get('/api/me');
    expect(pendingMeAfter.status).toBe(401);
  });

  it('handles approvals, employee CRUD, HR restrictions on Admins, self-role guardrails, and DB-backed status enforcement', async () => {
    // Sign in Manager, Emp1, Rejected user
    agents.manager = request.agent(app);
    const mgrLogin = await signInAs(agents.manager, { email: EMAILS.manager, name: 'Manager User' });
    ids.manager = mgrLogin.body.user.id;

    agents.emp1 = request.agent(app);
    const emp1Login = await signInAs(agents.emp1, { email: EMAILS.emp1, name: 'Employee One' });
    ids.emp1 = emp1Login.body.user.id;

    const rejectedLogin = await signInAs(request(app), { email: EMAILS.rejected, name: 'Rejected User' });
    ids.rejected = rejectedLogin.body.user.id;

    // Admin approves HR and Manager
    const approveHr = await agents.admin
      .patch(`/api/employees/${ids.hr}/approval`)
      .send({ decision: 'APPROVE', role: 'HR', designation: 'HR Lead' });
    expect(approveHr.status).toBe(200);
    expect(approveHr.body.employee.status).toBe('ACTIVE');
    expect(approveHr.body.employee.role).toBe('HR');

    const approveMgr = await agents.admin
      .patch(`/api/employees/${ids.manager}/approval`)
      .send({ decision: 'APPROVE', role: 'MANAGER', designation: 'Engineering Manager' });
    expect(approveMgr.status).toBe(200);

    // HR tries to approve pending user as ADMIN -> 403
    const hrApproveAdmin = await agents.hr
      .patch(`/api/employees/${ids.emp1}/approval`)
      .send({ decision: 'APPROVE', role: 'ADMIN' });
    expect(hrApproveAdmin.status).toBe(403);

    // HR approves Employee One under Manager
    const hrApproveEmp1 = await agents.hr
      .patch(`/api/employees/${ids.emp1}/approval`)
      .send({ decision: 'APPROVE', role: 'EMPLOYEE', managerId: ids.manager, designation: 'Software Engineer' });
    expect(hrApproveEmp1.status).toBe(200);
    expect(hrApproveEmp1.body.employee.managerId).toBe(ids.manager);

    // HR rejects Rejected User
    const hrReject = await agents.hr
      .patch(`/api/employees/${ids.rejected}/approval`)
      .send({ decision: 'REJECT' });
    expect(hrReject.status).toBe(200);
    expect(hrReject.body.employee.status).toBe('REJECTED');

    // Rejected user cannot sign in
    const rejectedRetry = await signInAs(request(app), { email: EMAILS.rejected, name: 'Rejected User' });
    expect(rejectedRetry.status).toBe(403);

    // HR pre-creates Employee Two (active, not reporting to Manager)
    const hrCreateAdmin = await agents.hr.post('/api/employees').send({
      email: `${TEST_RUN_TAG}.fakeadmin@example.com`,
      name: 'Nope Admin',
      role: 'ADMIN',
    });
    expect(hrCreateAdmin.status).toBe(403);

    const hrCreateEmp2 = await agents.hr.post('/api/employees').send({
      email: EMAILS.emp2,
      name: 'Employee Two',
      role: 'EMPLOYEE',
      designation: 'QA Engineer',
    });
    expect(hrCreateEmp2.status).toBe(201);
    ids.emp2 = hrCreateEmp2.body.employee.id;

    // Pre-created employee signs in with Google and links account immediately as ACTIVE
    agents.emp2 = request.agent(app);
    const emp2Login = await signInAs(agents.emp2, { email: EMAILS.emp2, name: 'Employee Two' });
    expect(emp2Login.status).toBe(200);
    expect(emp2Login.body.user.status).toBe('ACTIVE');

    // HR cannot edit or deactivate Admin
    const hrEditAdmin = await agents.hr
      .patch(`/api/employees/${ids.admin}`)
      .send({ designation: 'Hacked' });
    expect(hrEditAdmin.status).toBe(403);

    const hrDeactivateAdmin = await agents.hr
      .patch(`/api/employees/${ids.admin}/status`)
      .send({ status: 'INACTIVE' });
    expect(hrDeactivateAdmin.status).toBe(403);

    // Nobody can change their own role or status
    const adminSelfRole = await agents.admin
      .patch(`/api/employees/${ids.admin}`)
      .send({ role: 'EMPLOYEE' });
    expect(adminSelfRole.status).toBe(403);

    const adminSelfStatus = await agents.admin
      .patch(`/api/employees/${ids.admin}/status`)
      .send({ status: 'INACTIVE' });
    expect(adminSelfStatus.status).toBe(403);

    // Manager sees only self + direct reports (emp1), not emp2
    const mgrList = await agents.manager.get('/api/employees?limit=50');
    expect(mgrList.status).toBe(200);
    const mgrIds = mgrList.body.items.map((u) => u.id);
    expect(mgrIds).toContain(ids.manager);
    expect(mgrIds).toContain(ids.emp1);
    expect(mgrIds).not.toContain(ids.emp2);

    expect((await agents.manager.get(`/api/employees/${ids.emp2}`)).status).toBe(403);
    expect((await agents.manager.get(`/api/employees/${ids.emp1}`)).status).toBe(200);
    expect((await agents.manager.post('/api/employees').send({ email: 'x@example.com', name: 'X' })).status).toBe(403);

    // Employee forbidden from listing employees or viewing others
    expect((await agents.emp1.get('/api/employees')).status).toBe(403);
    expect((await agents.emp1.get(`/api/employees/${ids.emp2}`)).status).toBe(403);
    expect((await agents.emp1.get(`/api/employees/${ids.emp1}`)).status).toBe(200);

    // DB-backed status enforcement: deactivate emp2, existing cookie gets 403 and clears session!
    const deactivateEmp2 = await agents.hr
      .patch(`/api/employees/${ids.emp2}/status`)
      .send({ status: 'INACTIVE' });
    expect(deactivateEmp2.status).toBe(200);
    expect((await agents.emp2.get('/api/dashboard')).status).toBe(403);
    // Session cookie was cleared on disabled-account rejection, so subsequent request is 401
    expect((await agents.emp2.get('/api/me')).status).toBe(401);

    // Reactivate emp2 and refresh login cookie
    const reactivateEmp2 = await agents.hr
      .patch(`/api/employees/${ids.emp2}/status`)
      .send({ status: 'ACTIVE' });
    expect(reactivateEmp2.status).toBe(200);
    await signInAs(agents.emp2, { email: EMAILS.emp2, name: 'Employee Two' });
    expect((await agents.emp2.get('/api/me')).status).toBe(200);

    // Last Admin guardrail: promote emp2 to ADMIN temporarily, then demote back; last Admin stays protected
    expect((await agents.admin.patch(`/api/employees/${ids.emp2}`).send({ role: 'ADMIN' })).status).toBe(200);
    expect((await agents.admin.patch(`/api/employees/${ids.emp2}`).send({ role: 'EMPLOYEE' })).status).toBe(200);
    expect((await agents.admin.patch(`/api/employees/${ids.admin}`).send({ role: 'EMPLOYEE' })).status).toBe(403);
  });

  it('enforces profile updates, role-specific dashboards, and Admin-only department management', async () => {
    // Employee profile update
    const badProfile = await agents.emp1.patch('/api/profile').send({ role: 'ADMIN' });
    expect(badProfile.status).toBe(400);

    const okProfile = await agents.emp1.patch('/api/profile').send({ name: 'Employee One Updated', phone: '+91 9876543210' });
    expect(okProfile.status).toBe(200);
    expect(okProfile.body.user.phone).toBe('+91 9876543210');

    // Dashboards
    expect((await agents.admin.get('/api/dashboard')).body.org).toBeDefined();
    expect((await agents.admin.get('/api/dashboard')).body.recentAuditLogs).toBeDefined();
    expect((await agents.hr.get('/api/dashboard')).body.org).toBeDefined();
    expect((await agents.hr.get('/api/dashboard')).body.recentAuditLogs).toBeUndefined();
    expect((await agents.manager.get('/api/dashboard')).body.team).toBeDefined();
    expect((await agents.emp1.get('/api/dashboard')).body.employee).toBeDefined();

    // Departments: HR, Manager, Employee cannot create/update/delete
    for (const ag of [agents.hr, agents.manager, agents.emp1]) {
      const res = await ag.post('/api/departments').send({ name: 'Forbidden Dept', code: 'P2TFB' });
      expect(res.status).toBe(403);
    }

    const createDept = await agents.admin.post('/api/departments').send({
      name: `Engineering ${TEST_RUN_TAG}`,
      code: 'P2TENG',
      headId: ids.manager,
    });
    expect(createDept.status).toBe(201);
    ids.dept = createDept.body.department.id;

    // Assign emp1 to dept, verify cannot delete in-use dept
    await agents.admin.patch(`/api/employees/${ids.emp1}`).send({ departmentId: ids.dept });
    const delInUse = await agents.admin.delete(`/api/departments/${ids.dept}`);
    expect(delInUse.status).toBe(409);

    // All active users can read departments
    expect((await agents.emp1.get('/api/departments')).status).toBe(200);

    // Create and delete an empty department
    const emptyDept = await agents.admin.post('/api/departments').send({
      name: `Temp ${TEST_RUN_TAG}`,
      code: 'P2TTMP',
    });
    expect(emptyDept.status).toBe(201);
    expect((await agents.hr.delete(`/api/departments/${emptyDept.body.department.id}`)).status).toBe(403);
    expect((await agents.admin.delete(`/api/departments/${emptyDept.body.department.id}`)).status).toBe(200);
  });

  it('enforces attendance (one check-in per IST day) and role scoping', async () => {
    const checkIn = await agents.emp1.post('/api/attendance/check-in').send({ notes: 'Morning login' });
    expect(checkIn.status).toBe(201);

    // Second check-in same IST day -> 409
    const dupCheckIn = await agents.emp1.post('/api/attendance/check-in').send({});
    expect(dupCheckIn.status).toBe(409);

    const checkOut = await agents.emp1.post('/api/attendance/check-out').send({});
    expect(checkOut.status).toBe(200);
    expect(checkOut.body.attendance.checkOutAt).toBeTruthy();

    // Second check-out -> 409
    expect((await agents.emp1.post('/api/attendance/check-out').send({})).status).toBe(409);

    // Scoping
    expect((await agents.emp1.get(`/api/attendance?userId=${ids.emp2}`)).status).toBe(403);
    expect((await agents.manager.get(`/api/attendance?userId=${ids.emp2}`)).status).toBe(403);
    expect((await agents.manager.get(`/api/attendance?userId=${ids.emp1}`)).status).toBe(200);
    expect((await agents.hr.get('/api/attendance')).status).toBe(200);

    // Manage attendance: HR/Admin allowed, Manager/Employee forbidden
    const todayIst = checkIn.body.istDate;
    expect(
      (await agents.manager.post('/api/attendance/manage').send({ userId: ids.emp1, date: todayIst, status: 'PRESENT' }))
        .status
    ).toBe(403);
    expect(
      (await agents.hr.post('/api/attendance/manage').send({ userId: ids.emp2, date: todayIst, status: 'ON_LEAVE' }))
        .status
    ).toBe(200);
  });

  it('enforces leave application, overlap prevention, team scoping, and zero self-approval', async () => {
    // Emp1 applies for leave
    const emp1Leave = await agents.emp1.post('/api/leaves').send({
      type: 'CASUAL',
      startDate: '2027-02-10',
      endDate: '2027-02-12',
      reason: 'Family function out of town',
    });
    expect(emp1Leave.status).toBe(201);
    expect(emp1Leave.body.leave.daysCount).toBe(3);
    ids.emp1Leave = emp1Leave.body.leave.id;

    // Overlapping leave -> 409
    const overlap = await agents.emp1.post('/api/leaves').send({
      type: 'SICK',
      startDate: '2027-02-11',
      endDate: '2027-02-13',
      reason: 'Overlapping date check',
    });
    expect(overlap.status).toBe(409);

    // Emp1 cannot approve own leave -> 403
    expect(
      (await agents.emp1.patch(`/api/leaves/${ids.emp1Leave}/review`).send({ decision: 'APPROVED' })).status
    ).toBe(403);

    // Manager approves Emp1 leave -> 200
    const mgrApprove = await agents.manager
      .patch(`/api/leaves/${ids.emp1Leave}/review`)
      .send({ decision: 'APPROVED', reviewComment: 'Approved, enjoy!' });
    expect(mgrApprove.status).toBe(200);
    expect(mgrApprove.body.leave.status).toBe('APPROVED');

    // Emp2 applies for leave
    const emp2Leave = await agents.emp2.post('/api/leaves').send({
      type: 'SICK',
      startDate: '2027-03-01',
      endDate: '2027-03-01',
      reason: 'Doctor appointment',
    });
    expect(emp2Leave.status).toBe(201);
    ids.emp2Leave = emp2Leave.body.leave.id;

    // Manager cannot approve non-team Emp2 leave -> 403
    expect(
      (await agents.manager.patch(`/api/leaves/${ids.emp2Leave}/review`).send({ decision: 'APPROVED' })).status
    ).toBe(403);

    // HR approves Emp2 leave -> 200
    expect(
      (await agents.hr.patch(`/api/leaves/${ids.emp2Leave}/review`).send({ decision: 'APPROVED' })).status
    ).toBe(200);

    // Nobody can approve their OWN leave (Manager, HR, Admin)
    const mgrOwn = await agents.manager.post('/api/leaves').send({
      type: 'EARNED',
      startDate: '2027-04-01',
      endDate: '2027-04-02',
      reason: 'Personal break',
    });
    expect(
      (await agents.manager.patch(`/api/leaves/${mgrOwn.body.leave.id}/review`).send({ decision: 'APPROVED' })).status
    ).toBe(403);

    const hrOwn = await agents.hr.post('/api/leaves').send({
      type: 'EARNED',
      startDate: '2027-04-05',
      endDate: '2027-04-06',
      reason: 'Personal break',
    });
    expect(
      (await agents.hr.patch(`/api/leaves/${hrOwn.body.leave.id}/review`).send({ decision: 'APPROVED' })).status
    ).toBe(403);

    const adminOwn = await agents.admin.post('/api/leaves').send({
      type: 'EARNED',
      startDate: '2027-04-10',
      endDate: '2027-04-11',
      reason: 'Personal break',
    });
    expect(
      (await agents.admin.patch(`/api/leaves/${adminOwn.body.leave.id}/review`).send({ decision: 'APPROVED' })).status
    ).toBe(403);

    // Cancel own pending leave works, cancelling another's fails
    expect((await agents.emp1.patch(`/api/leaves/${adminOwn.body.leave.id}/cancel`)).status).toBe(403);
    expect((await agents.admin.patch(`/api/leaves/${adminOwn.body.leave.id}/cancel`)).status).toBe(200);
  });

  it('enforces task assignment, status updates, and Admin-only audit logs', async () => {
    // Manager assigns task to Emp1 (direct report) -> 201
    const mgrTask = await agents.manager.post('/api/tasks').send({
      title: 'Build onboarding checklist',
      priority: 'HIGH',
      assigneeId: ids.emp1,
      dueDate: '2027-02-20',
    });
    expect(mgrTask.status).toBe(201);
    ids.task1 = mgrTask.body.task.id;

    // Manager cannot assign task to non-team Emp2 -> 403
    expect(
      (await agents.manager.post('/api/tasks').send({ title: 'Cross team', assigneeId: ids.emp2 })).status
    ).toBe(403);

    // HR and Employee cannot create tasks -> 403
    expect((await agents.hr.post('/api/tasks').send({ title: 'HR task', assigneeId: ids.emp1 })).status).toBe(403);
    expect((await agents.emp1.post('/api/tasks').send({ title: 'Self task', assigneeId: ids.emp1 })).status).toBe(403);

    // Emp1 can update status on own task, cannot edit title, cannot touch Admin's task for Emp2
    expect((await agents.emp1.patch(`/api/tasks/${ids.task1}`).send({ status: 'IN_PROGRESS' })).status).toBe(200);
    expect((await agents.emp1.patch(`/api/tasks/${ids.task1}`).send({ title: 'Renamed' })).status).toBe(403);

    const adminTask = await agents.admin.post('/api/tasks').send({
      title: 'Audit QA plan',
      priority: 'MEDIUM',
      assigneeId: ids.emp2,
    });
    expect(adminTask.status).toBe(201);
    expect((await agents.emp1.patch(`/api/tasks/${adminTask.body.task.id}`).send({ status: 'COMPLETED' })).status).toBe(
      403
    );

    // Employee & HR cannot delete tasks -> 403
    expect((await agents.emp1.delete(`/api/tasks/${ids.task1}`)).status).toBe(403);
    expect((await agents.hr.delete(`/api/tasks/${ids.task1}`)).status).toBe(403);
    expect((await agents.manager.delete(`/api/tasks/${ids.task1}`)).status).toBe(200);

    // Audit Logs: Admin only!
    expect((await agents.hr.get('/api/audit-logs')).status).toBe(403);
    expect((await agents.manager.get('/api/audit-logs')).status).toBe(403);
    expect((await agents.emp1.get('/api/audit-logs')).status).toBe(403);

    const auditRes = await agents.admin.get('/api/audit-logs?limit=20');
    expect(auditRes.status).toBe(200);
    expect(auditRes.body.items.length).toBeGreaterThan(5);
  });
});
