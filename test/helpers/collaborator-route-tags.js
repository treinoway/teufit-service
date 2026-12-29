import Fastify from 'fastify';
import { CollaboratorArea, CollaboratorLevel } from '../../src/constants/collaborator.js';

const HEAD = 'HEAD';
const TAG_KEYS = ['collaboratorArea', 'collaboratorLevel', 'alsoAllowedBy', 'collaboratorVerb'];
const TRAINER_ROOT = '/trainer';
const DELEGABLE_PREFIXES = ['/trainer/', '/professional/'];

// Tells whether a route lives in the trainer/professional surface a collaborator could reach while acting.
function isTrainerSurface(url) {
  return url === TRAINER_ROOT || DELEGABLE_PREFIXES.some((prefix) => url.startsWith(prefix));
}

// Keeps only the collaborator keys a route config sets, so a table row lists exactly what the route declares.
function collaboratorTagsOf(config = {}) {
  return Object.fromEntries(TAG_KEYS.filter((key) => config[key] !== undefined).map((key) => [key, config[key]]));
}

// Registers one route plugin on a bare Fastify instance and returns its routes as { method, url, config } (automatic HEAD left out).
export async function captureRoutes(plugin) {
  const app = Fastify({ logger: false });
  const captured = [];
  app.addHook('onRoute', (route) => {
    captured.push(route);
  });
  await app.register(plugin);
  await app.ready();
  await app.close();
  return captured.flatMap((route) =>
    [route.method]
      .flat()
      .filter((method) => method !== HEAD)
      .map((method) => ({ method, url: route.url, config: route.config ?? {} })),
  );
}

// Maps each trainer/professional route of a plugin to `METHOD url` -> its collaborator tags ({} when untagged).
export async function captureCollaboratorTagTable(plugin) {
  const routes = await captureRoutes(plugin);
  return Object.fromEntries(
    routes.filter((route) => isTrainerSurface(route.url)).map((route) => [`${route.method} ${route.url}`, collaboratorTagsOf(route.config)]),
  );
}

// Finds the config of one captured route, failing loudly when the route does not exist.
export function routeConfig(routes, method, url) {
  const route = routes.find((candidate) => candidate.method === method && candidate.url === url);
  if (!route) throw new Error(`route not registered: ${method} ${url}`);
  return route.config;
}

// Tags of a route reached through one area, plus any override (collaboratorLevel, collaboratorVerb).
export function areaTag(area, overrides = {}) {
  return { collaboratorArea: area, ...overrides };
}

// Tags of a library read that the routine builder pickers also open to collaborators with students: edit.
export function pickerTag(area) {
  return areaTag(area, { alsoAllowedBy: [{ area: CollaboratorArea.STUDENTS, level: CollaboratorLevel.EDIT }] });
}
