import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

// Every route the app registers, captured through an onRoute hook added to the root instance.
const registry = vi.hoisted(() => ({ routes: [] }));

vi.mock('../../src/db.js', () => ({ prisma: {} }));
vi.mock('fastify', async (importOriginal) => {
  const actual = await importOriginal();
  const createApp = (options) => {
    const app = actual.default(options);
    app.addHook('onRoute', (route) => {
      registry.routes.push(route);
    });
    return app;
  };
  return { ...actual, default: Object.assign(createApp, actual.default) };
});

import { setupApp } from '../helpers/setup-app.js';
import { CollaboratorArea, CollaboratorLevel, COLLABORATOR_NEVER_DELEGABLE_ROUTES } from '../../src/constants/collaborator.js';

const DELEGABLE_PREFIXES = ['/trainer/', '/professional/'];
const AREAS = Object.values(CollaboratorArea);
const LEVELS = Object.values(CollaboratorLevel);
const HEAD = 'HEAD';

// Lists the methods of a route option (string or array), without the automatic HEAD.
function methodsOf(route) {
  return [route.method].flat().filter((method) => method !== HEAD);
}

// Tells whether a route lives in the trainer/professional surface a collaborator could reach.
function isTrainerSurface(url) {
  return url === '/trainer' || DELEGABLE_PREFIXES.some((prefix) => url.startsWith(prefix));
}

describe('route coverage for collaborators: every /trainer and /professional route is tagged or explicitly never delegable', () => {
  let app;
  let surface;

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
    surface = registry.routes
      .filter((route) => isTrainerSurface(route.url))
      .flatMap((route) => methodsOf(route).map((method) => ({ method, url: route.url, config: route.config ?? {} })));
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  it('should see the trainer routes of the app', () => {
    expect(surface.length).toBeGreaterThan(100);
  });

  it('should tag each route with config.collaboratorArea or list it in COLLABORATOR_NEVER_DELEGABLE_ROUTES', () => {
    const untagged = surface
      .filter((route) => !route.config.collaboratorArea && !COLLABORATOR_NEVER_DELEGABLE_ROUTES.includes(route.url))
      .map((route) => `${route.method} ${route.url}`);

    expect(untagged).toEqual([]);
  });

  it('should never tag a route that is listed as never delegable', () => {
    const contradictory = surface
      .filter((route) => route.config.collaboratorArea && COLLABORATOR_NEVER_DELEGABLE_ROUTES.includes(route.url))
      .map((route) => `${route.method} ${route.url}`);

    expect(contradictory).toEqual([]);
  });

  it('should only use known areas, levels and alsoAllowedBy entries', () => {
    const invalid = surface
      .filter((route) => route.config.collaboratorArea)
      .filter((route) => {
        const { collaboratorArea, collaboratorLevel, alsoAllowedBy = [] } = route.config;
        const badArea = !AREAS.includes(collaboratorArea);
        const badLevel = collaboratorLevel !== undefined && !LEVELS.includes(collaboratorLevel);
        const badAlso = !Array.isArray(alsoAllowedBy) || alsoAllowedBy.some((entry) => !AREAS.includes(entry.area) || !LEVELS.includes(entry.level));
        return badArea || badLevel || badAlso;
      })
      .map((route) => `${route.method} ${route.url}`);

    expect(invalid).toEqual([]);
  });

  it.each([
    ['/trainer/platform-plan'],
    ['/trainer/branding'],
    ['/trainer/collaborators'],
    ['/trainer/collaborators/:id/activity'],
    ['/trainer/feedback'],
  ])('should leave %s without an area', (url) => {
    const routes = surface.filter((route) => route.url === url);

    expect(routes.length).toBeGreaterThan(0);
    expect(routes.every((route) => !route.config.collaboratorArea)).toBe(true);
  });

  it('should never tag a /nutritionist route', () => {
    const tagged = registry.routes
      .filter((route) => route.url.startsWith('/nutritionist') && route.config?.collaboratorArea)
      .map((route) => route.url);

    expect(tagged).toEqual([]);
  });

  it('should only list routes that exist (no stale entries)', () => {
    const registered = new Set(registry.routes.map((route) => route.url));

    expect(COLLABORATOR_NEVER_DELEGABLE_ROUTES.filter((url) => !registered.has(url))).toEqual([]);
  });
});
