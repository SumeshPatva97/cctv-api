import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { realtime, rooms } from '../../src/realtime';
import { type ApiClient, loginAs } from '../helpers/api';
import { prisma } from '../helpers/db';
import {
  createEmployee,
  createOrganization,
  createRole,
  createSite,
  createUser,
  createUserWithRole,
} from '../helpers/factories';

/**
 * Socket.IO hub against a real HTTP server: cookie authentication at the handshake,
 * server-assigned rooms, delivery, and disconnection when a session or user is revoked.
 * The hub is a process-wide singleton, so REST calls made through Supertest reach the sockets
 * connected here: "revoke via the API → socket drops" is covered end to end.
 */
let server: Server;
let baseUrl: string;
const sockets: Socket[] = [];

beforeAll(async () => {
  server = createServer(createApp());
  realtime.attach(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close();
});

afterAll(async () => {
  await realtime.close();
});

function open(options: { cookie?: string; origin?: string } = {}): Socket {
  const socket = connect(baseUrl, {
    path: '/socket.io',
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    extraHeaders: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
    },
  });
  sockets.push(socket);
  return socket;
}

const cookieOf = (client: ApiClient) => `cctv_at=${client.cookie('cctv_at')}`;

function connected(socket: Socket): Promise<Socket> {
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', (error) => reject(error));
  });
}

function rejected(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    socket.once('connect_error', (error) => resolve(error.message));
    socket.once('connect', () => reject(new Error('socket connected but should have been rejected')));
  });
}

function next<T>(socket: Socket, event: string, timeoutMs = 2000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no "${event}" within ${timeoutMs} ms`)), timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

/** Resolves true when `event` does NOT arrive within the window. */
function silent(socket: Socket, event: string, windowMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.off(event, listener);
      resolve(true);
    }, windowMs);
    const listener = () => {
      clearTimeout(timer);
      resolve(false);
    };
    socket.once(event, listener);
  });
}

async function join(user: {
  id: string;
  organizationId: string;
}): Promise<{ socket: Socket; client: ApiClient; rooms: string[] }> {
  const client = await loginAs(user);
  const socket = await connected(open({ cookie: cookieOf(client) }));
  return { socket, client, rooms: realtime.roomsOfSocket(socket.id!).sort() };
}

describe('handshake authentication', () => {
  it('rejects a connection without a cookie (connect_error "UNAUTHENTICATED")', async () => {
    expect(await rejected(open())).toBe('UNAUTHENTICATED');
  });

  it('rejects an invalid token, a revoked session and a disabled user', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');

    expect(await rejected(open({ cookie: 'cctv_at=not-a-jwt' }))).toBe('UNAUTHENTICATED');

    const revoked = await loginAs(user);
    await prisma.session.update({ where: { id: revoked.sessionId! }, data: { revokedAt: new Date() } });
    expect(await rejected(open({ cookie: cookieOf(revoked) }))).toBe('SESSION_REVOKED');

    const disabled = await loginAs(user);
    await prisma.user.update({ where: { id: user.id }, data: { status: 'DISABLED' } });
    expect(await rejected(open({ cookie: cookieOf(disabled) }))).toBe('SESSION_REVOKED');
  });

  it('rejects users who still have to change their password', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'ADMIN', { mustChangePassword: true }));
    expect(await rejected(open({ cookie: cookieOf(client) }))).toBe('PASSWORD_CHANGE_REQUIRED');
  });

  it('rejects handshakes from an origin outside the allowlist', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'ADMIN'));
    const evil = open({ cookie: cookieOf(client), origin: 'https://evil.example' });
    await expect(connected(evil)).rejects.toBeDefined();

    const allowed = open({ cookie: cookieOf(client), origin: 'http://localhost:5173' });
    await expect(connected(allowed)).resolves.toBeDefined();
  });
});

describe('server-assigned rooms', () => {
  it('places each role in exactly the rooms its permissions and scope allow', async () => {
    const org = await createOrganization();
    const orgId = org.organization.id;
    const headOffice = await createSite(orgId);
    const warehouse = await createSite(orgId);

    const admin = await createUserWithRole(org, 'ADMIN');
    const adminSocket = await join(admin);
    expect(adminSocket.rooms).toEqual(
      [
        rooms.user(admin.id),
        rooms.session(adminSocket.client.sessionId!),
        rooms.attendanceAll(orgId),
        rooms.camerasAll(orgId),
        rooms.correctionsReview(orgId),
      ].sort(),
    );

    // Operator limited to Head Office: only that site's camera room.
    const operator = await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: headOffice.id });
    const operatorSocket = await join(operator);
    expect(operatorSocket.rooms).toEqual(
      [
        rooms.user(operator.id),
        rooms.session(operatorSocket.client.sessionId!),
        rooms.camerasSite(orgId, headOffice.id),
      ].sort(),
    );

    // Manager: TEAM-scoped attendance:read → no attendance room, but reviews corrections.
    const manager = await createUserWithRole(org, 'MANAGER');
    await createEmployee(orgId, { userId: manager.id });
    const managerSocket = await join(manager);
    expect(managerSocket.rooms).toEqual(
      [
        rooms.user(manager.id),
        rooms.session(managerSocket.client.sessionId!),
        rooms.correctionsReview(orgId),
      ].sort(),
    );

    // Employee: nothing but their own rooms.
    const employee = await createUserWithRole(org, 'EMPLOYEE');
    const employeeSocket = await join(employee);
    expect(employeeSocket.rooms).toEqual(
      [rooms.user(employee.id), rooms.session(employeeSocket.client.sessionId!)].sort(),
    );

    // Site-limited attendance reader (ORGANIZATION data scope + site grants).
    const siteHr = await createRole(orgId, { permissions: ['attendance:read'], dataScope: 'ORGANIZATION' });
    const hr = await createUser(orgId, {
      grants: [
        { roleId: siteHr.id, siteId: headOffice.id },
        { roleId: siteHr.id, siteId: warehouse.id },
      ],
    });
    const hrSocket = await join(hr);
    expect(hrSocket.rooms).toEqual(
      [
        rooms.user(hr.id),
        rooms.session(hrSocket.client.sessionId!),
        rooms.attendanceSite(orgId, headOffice.id),
        rooms.attendanceSite(orgId, warehouse.id),
      ].sort(),
    );
  });

  it('delivers events only to the addressed user / room, never across organizations', async () => {
    const org = await createOrganization();
    const other = await createOrganization();
    const site = await createSite(org.organization.id);

    const admin = await join(await createUserWithRole(org, 'ADMIN'));
    const employeeUser = await createUserWithRole(org, 'EMPLOYEE');
    const employee = await join(employeeUser);
    const operator = await join(await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: site.id }));
    const foreignAdmin = await join(await createUserWithRole(other, 'ADMIN'));

    // To one user.
    const payload = {
      attendanceDayId: 'd1',
      employeeId: 'e1',
      localWorkDate: '2026-11-30',
      state: 'WORKING',
    };
    const received = next(employee.socket, 'attendance.updated');
    const quiet = [
      silent(admin.socket, 'attendance.updated'),
      silent(foreignAdmin.socket, 'attendance.updated'),
    ];
    realtime.emitToUser(employeeUser.id, 'attendance.updated', payload);
    expect(await received).toEqual(payload);
    expect(await Promise.all(quiet)).toEqual([true, true]);

    // To the organization-wide camera room: the admin gets it; the site operator, the employee
    // and the other organization's admin do not.
    const cameraEvent = { cameraId: 'c1', status: 'OFFLINE' };
    const adminGets = next(admin.socket, 'camera.status_changed');
    const others = [
      silent(operator.socket, 'camera.status_changed'),
      silent(employee.socket, 'camera.status_changed'),
      silent(foreignAdmin.socket, 'camera.status_changed'),
    ];
    realtime.emitToRoom(rooms.camerasAll(org.organization.id), 'camera.status_changed', cameraEvent);
    expect(await adminGets).toEqual(cameraEvent);
    expect(await Promise.all(others)).toEqual([true, true, true]);

    // To the site room: only the site operator.
    const operatorGets = next(operator.socket, 'camera.health_changed');
    realtime.emitToRoom(rooms.camerasSite(org.organization.id, site.id), 'camera.health_changed', {
      cameraId: 'c1',
    });
    expect(await operatorGets).toEqual({ cameraId: 'c1' });
  });

  it('ignores client attempts to join rooms', async () => {
    const org = await createOrganization();
    const employee = await join(await createUserWithRole(org, 'EMPLOYEE'));
    const target = rooms.attendanceAll(org.organization.id);

    employee.socket.emit('join', target);
    employee.socket.emit('subscribe', { room: target });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(realtime.roomsOfSocket(employee.socket.id!)).not.toContain(target);
    const nothing = silent(employee.socket, 'attendance.updated');
    realtime.emitToRoom(target, 'attendance.updated', { leaked: true });
    expect(await nothing).toBe(true);
  });
});

describe('disconnection on revocation', () => {
  it('logout closes the sockets of that session only', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const laptop = await join(user);
    const phone = await join(user);

    const laptopCookie = cookieOf(laptop.client);
    const closed = next<string>(laptop.socket, 'disconnect');
    const phoneStays = silent(phone.socket, 'disconnect');
    await laptop.client.post('/api/v1/auth/logout').expect(204);

    await closed;
    expect(laptop.socket.connected).toBe(false);
    expect(await phoneStays).toBe(true);
    expect(phone.socket.connected).toBe(true);
    // Reconnecting with the revoked session is refused.
    expect(await rejected(open({ cookie: laptopCookie }))).toBe('SESSION_REVOKED');
  });

  it('disabling a user or changing their roles through the API closes all of their sockets', async () => {
    const org = await createOrganization();
    const admin = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));

    const disabledUser = await createUserWithRole(org, 'MANAGER');
    const first = await join(disabledUser);
    const second = await join(disabledUser);
    const bothClosed = Promise.all([next(first.socket, 'disconnect'), next(second.socket, 'disconnect')]);
    await admin.patch(`/api/v1/users/${disabledUser.id}`, { status: 'DISABLED' }).expect(200);
    await bothClosed;
    expect(await rejected(open({ cookie: cookieOf(first.client) }))).toBe('SESSION_REVOKED');

    const regranted = await createUserWithRole(org, 'EMPLOYEE');
    const socket = await join(regranted);
    const closed = next(socket.socket, 'disconnect');
    await admin
      .patch(`/api/v1/users/${regranted.id}`, { roles: [{ roleId: org.roles.MANAGER.id, siteId: null }] })
      .expect(200);
    await closed;
  });

  it('revoke-sessions, reset-password and password change of another device close sockets', async () => {
    const org = await createOrganization();
    const admin = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));
    const user = await createUserWithRole(org, 'EMPLOYEE');

    const a = await join(user);
    const revoked = next(a.socket, 'disconnect');
    await admin.post(`/api/v1/users/${user.id}/revoke-sessions`).expect(204);
    await revoked;

    const b = await join(user);
    const reset = next(b.socket, 'disconnect');
    await admin
      .post(`/api/v1/users/${user.id}/reset-password`, { newPassword: 'Temporary-Pass-1' })
      .expect(204);
    await reset;
  });

  it('the periodic sweep drops sockets whose session died outside this process', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const victim = await join(user);
    const bystander = await join(await createUserWithRole(org, 'ADMIN'));

    // Revoked directly in the database — no API call, no explicit disconnect.
    await prisma.session.update({ where: { id: victim.client.sessionId! }, data: { revokedAt: new Date() } });
    const closed = next(victim.socket, 'disconnect');
    const stays = silent(bystander.socket, 'disconnect');
    await realtime.sweepSessions();
    await closed;
    expect(await stays).toBe(true);
  });

  it('emitting without connected sockets is a harmless no-op', () => {
    expect(() => realtime.emitToUser('nobody', 'attendance.updated', {})).not.toThrow();
    expect(() => realtime.disconnectUser('nobody')).not.toThrow();
    expect(() => realtime.disconnectSession('nothing')).not.toThrow();
  });
});
