import { describe, expect, it, vi } from 'vitest';
import { NodeNotFoundError } from '../provisioner/service.js';
import { createAdminRoute } from './admin.js';

describe('/api/admin routes', () => {
  const baseConfig = {
    allowedOrigins: ['https://admin.example.com'],
    paidPeriodDays: 30,
  };

  function makeProvisioner() {
    return {
      suspendNode: vi.fn(async (nodeId: string) => ({
        nodeId,
        status: 'suspended' as const,
        paidUntil: '2026-06-01T00:00:00.000Z',
        suspendedAt: '2026-06-01T00:00:00.000Z',
      })),
      extendAndReactivateNode: vi.fn(async (nodeId: string) => ({
        nodeId,
        status: 'active' as const,
        paidUntil: '2026-07-01T00:00:00.000Z',
        suspendedAt: null,
      })),
    };
  }

  it('fails closed with 503 when ADMIN_API_KEY is unset', async () => {
    const provisioner = makeProvisioner();
    const app = createAdminRoute({
      config: { ...baseConfig, adminApiKey: undefined },
      provisioner,
    });

    const res = await app.request('/api/admin/nodes/n1/suspend', { method: 'POST' });
    expect(res.status).toBe(503);
    expect(provisioner.suspendNode).not.toHaveBeenCalled();
  });

  it('returns 401 when Authorization header is missing or wrong', async () => {
    const provisioner = makeProvisioner();
    const app = createAdminRoute({
      config: { ...baseConfig, adminApiKey: 'secret-admin-key' },
      provisioner,
    });

    expect((await app.request('/api/admin/nodes/n1/extend', { method: 'POST' })).status).toBe(401);
    expect(
      (
        await app.request('/api/admin/nodes/n1/extend', {
          method: 'POST',
          headers: { Authorization: 'Bearer wrong-key' },
        })
      ).status,
    ).toBe(401);
    expect(provisioner.extendAndReactivateNode).not.toHaveBeenCalled();
  });

  it('suspends and extends nodes when authenticated, validating extend payloads', async () => {
    const provisioner = makeProvisioner();
    const app = createAdminRoute({
      config: { ...baseConfig, adminApiKey: 'secret-admin-key' },
      provisioner,
    });
    const headers = {
      Authorization: 'Bearer secret-admin-key',
      'Content-Type': 'application/json',
      Origin: 'https://admin.example.com',
    };

    const suspRes = await app.request('/api/admin/nodes/n1/suspend', {
      method: 'POST',
      headers,
    });
    expect(suspRes.status).toBe(200);
    expect(await suspRes.json()).toEqual({
      nodeId: 'n1',
      status: 'suspended',
      paidUntil: '2026-06-01T00:00:00.000Z',
      suspendedAt: '2026-06-01T00:00:00.000Z',
    });
    expect(provisioner.suspendNode).toHaveBeenCalledWith('n1', {
      reason: 'admin_suspend',
      forceNow: true,
    });

    // Default extend (paidPeriodDays = 30)
    const defExt = await app.request('/api/admin/nodes/n1/extend', {
      method: 'POST',
      headers,
    });
    expect(defExt.status).toBe(200);
    expect(provisioner.extendAndReactivateNode).toHaveBeenLastCalledWith('n1', 30 * 86_400_000);

    // Explicit days + hours
    const customExt = await app.request('/api/admin/nodes/n1/extend', {
      method: 'POST',
      headers,
      body: JSON.stringify({ days: 2, hours: 12 }),
    });
    expect(customExt.status).toBe(200);
    expect(provisioner.extendAndReactivateNode).toHaveBeenLastCalledWith(
      'n1',
      (2 * 24 + 12) * 3_600_000,
    );

    // Invalid bodies
    for (const bad of ['{bad', '[]', '{"days":-1}', '{"hours":0}', '{"days":"30"}']) {
      const badRes = await app.request('/api/admin/nodes/n1/extend', {
        method: 'POST',
        headers,
        body: bad,
      });
      expect(badRes.status, `expected 400 for ${bad}`).toBe(400);
    }

    // 404 when node missing
    provisioner.suspendNode.mockRejectedValueOnce(new NodeNotFoundError('missing'));
    expect(
      (await app.request('/api/admin/nodes/missing/suspend', { method: 'POST', headers })).status,
    ).toBe(404);
  });
});
