import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';

vi.mock('../../src/db.js', () => ({ prisma: { client: 'app-prisma' } }));
vi.mock('../../src/config/s3-bucket-handler.js', () => ({ default: { client: 's3-bucket-handler' } }));
vi.mock('../../src/services/app-banner-service.js', () => ({}));
vi.mock('../../api/middleware/auth.js', () => {
  const adminGuard = async () => {};
  return {
    authenticate: async () => {},
    requireAdmin: () => adminGuard,
    adminGuard,
  };
});

import { authenticate, requireAdmin } from '../../api/middleware/auth.js';
import { adminBannerRoutes } from '../../api/routes/admin-banner-route.js';
import { bannerRoutes } from '../../api/routes/banner-route.js';

const ADMIN_ROUTES = [
  ['POST', '/admin/banners/upload-url'],
  ['PATCH', '/admin/banners/reorder'],
  ['GET', '/admin/banners'],
  ['POST', '/admin/banners'],
  ['PUT', '/admin/banners/:bannerId'],
  ['DELETE', '/admin/banners/:bannerId'],
];

const USER_ROUTES = [
  ['GET', '/banners'],
  ['POST', '/banners/:bannerId/dismiss'],
];

// Registers one route plugin on a bare Fastify app and records every route it declares.
async function buildAppWith(plugin) {
  const app = Fastify({ ajv: { customOptions: { strict: false } } });
  const declared = [];
  app.addHook('onRoute', (route) => {
    if (route.method === 'HEAD') return;
    declared.push(route);
  });
  await app.register(plugin);
  await app.ready();
  return { app, declared };
}

// Lists the declared routes as "METHOD url" strings for exact set comparison.
function routeKeys(declared) {
  return declared.map(({ method, url }) => `${method} ${url}`).sort();
}

// Builds the expected "METHOD url" strings from a route table.
function expectedKeys(table) {
  return table.map(([method, url]) => `${method} ${url}`).sort();
}

describe('adminBannerRoutes plugin', () => {
  let app;
  let declared;

  beforeAll(async () => {
    ({ app, declared } = await buildAppWith(adminBannerRoutes));
  });

  afterAll(async () => {
    await app.close();
  });

  it('should declare exactly the six admin banner routes', () => {
    expect(routeKeys(declared)).toEqual(expectedKeys(ADMIN_ROUTES));
  });

  it.each(ADMIN_ROUTES)('should expose %s %s on the app', (method, url) => {
    expect(app.hasRoute({ method, url })).toBe(true);
  });

  it('should guard every admin route with authenticate followed by the admin guard', () => {
    const adminGuard = requireAdmin();
    for (const route of declared) {
      expect(route.preHandler, `${route.method} ${route.url}`).toEqual([authenticate, adminGuard]);
    }
  });

  it('should attach a schema to every admin route', () => {
    for (const route of declared) {
      expect(route.schema, `${route.method} ${route.url}`).toBeDefined();
    }
  });
});

describe('bannerRoutes plugin', () => {
  let app;
  let declared;

  beforeAll(async () => {
    ({ app, declared } = await buildAppWith(bannerRoutes));
  });

  afterAll(async () => {
    await app.close();
  });

  it('should declare exactly the list and dismiss routes', () => {
    expect(routeKeys(declared)).toEqual(expectedKeys(USER_ROUTES));
  });

  it.each(USER_ROUTES)('should expose %s %s on the app', (method, url) => {
    expect(app.hasRoute({ method, url })).toBe(true);
  });

  it('should require only authentication on every user route', () => {
    for (const route of declared) {
      expect(route.preHandler, `${route.method} ${route.url}`).toEqual([authenticate]);
    }
  });

  it('should not expose any admin banner route', () => {
    expect(app.hasRoute({ method: 'GET', url: '/admin/banners' })).toBe(false);
  });
});
