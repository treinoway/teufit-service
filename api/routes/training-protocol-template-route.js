import { Roles } from '../../src/constants/roles.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import * as service from '../../src/services/training-protocol-template-service.js';
import * as schema from '../schemas/training-protocol-template-route.schema.js';
import { AppError } from '../../src/errors/app-error.js';
import { CollaboratorActivityVerb, CollaboratorArea, CollaboratorLevel } from '../../src/constants/collaborator.js';

// Collaborators acting in the owner's account reach these routes through this area.
const COLLABORATOR_CONFIG = Object.freeze({ collaboratorArea: CollaboratorArea.LIBRARY });
// Batch delete is sent as POST but deletes: logged with the delete verb.
const COLLABORATOR_BATCH_DELETE_CONFIG = Object.freeze({ ...COLLABORATOR_CONFIG, collaboratorVerb: CollaboratorActivityVerb.DELETE });
// Library reads also open to students:edit, for the routine builder pickers.
const COLLABORATOR_PICKER_CONFIG = Object.freeze({
  ...COLLABORATOR_CONFIG,
  alsoAllowedBy: [{ area: CollaboratorArea.STUDENTS, level: CollaboratorLevel.EDIT }],
});

export async function trainingProtocolTemplateRoutes(fastify) {
  // Rate limit: 20 req/min
  // Create protocol template
  fastify.post(
    '/trainer/protocol-templates',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: schema.createProtocolTemplateSchema,
    },
    async (request, reply) => {
      try {
        const template = await service.createProtocolTemplate(request.user.id, request.body);
        return reply.status(201).send(template);
      } catch (error) {
        if (error.code === 'TRAINER_PROFILE_MISSING' || error.code === 'TRAINING_TEMPLATE_NOT_FOUND') {
          return reply.status(404).send({ error: error.message });
        }
        if (error.code === 'FORBIDDEN_TRAINING_TEMPLATE_ACCESS') {
          return reply.status(403).send({ error: error.message });
        }
        if (error.code === 'INVALID_WEEK_DAYS' || error.code === 'INVALID_WEEK_DAY_FOR_SCHEDULE') {
          return reply.status(400).send({ error: error.message });
        }
        fastify.log.error(error);
        return reply.status(500).send({ error: 'Failed to create protocol template' });
      }
    },
  );

  // Rate limit: 60 req/min
  // Get all templates with pagination and search
  fastify.get(
    '/trainer/protocol-templates',
    {
      config: COLLABORATOR_PICKER_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: schema.getProtocolTemplatesSchema,
    },
    async (request, reply) => {
      try {
        const result = await service.getProtocolTemplatesByTrainer(request.user.id, request.query);
        return reply.send(result);
      } catch (error) {
        if (error.code === 'TRAINER_PROFILE_MISSING') {
          return reply.status(404).send({ error: error.message });
        }
        fastify.log.error(error);
        return reply.status(500).send({ error: 'Failed to fetch templates' });
      }
    },
  );

  // Batch delete protocol templates
  fastify.post(
    '/trainer/protocol-templates/batch-delete',
    {
      config: COLLABORATOR_BATCH_DELETE_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: schema.batchDeleteProtocolTemplatesSchema,
    },
    async (request, reply) => {
      try {
        const result = await service.batchDeleteProtocolTemplates(request.user.id, request.body.ids);
        return reply.send(result);
      } catch (error) {
        if (error instanceof AppError) throw error;
        fastify.log.error(error);
        return reply.status(500).send({ error: 'Failed to batch delete protocol templates' });
      }
    },
  );

  // Rate limit: 60 req/min
  // Get template by ID
  fastify.get(
    '/trainer/protocol-templates/:id',
    {
      config: COLLABORATOR_PICKER_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: schema.getProtocolTemplateByIdSchema,
    },
    async (request, reply) => {
      try {
        const template = await service.getProtocolTemplateById(request.user.id, request.params.id);
        return reply.send(template);
      } catch (error) {
        if (error.code === 'TEMPLATE_NOT_FOUND') {
          return reply.status(404).send({ error: error.message });
        }
        if (error.code === 'FORBIDDEN_NOT_TEMPLATE_OWNER') {
          return reply.status(403).send({ error: error.message });
        }
        fastify.log.error(error);
        return reply.status(500).send({ error: 'Failed to fetch template' });
      }
    },
  );

  // Rate limit: 20 req/min
  // Update template
  fastify.patch(
    '/trainer/protocol-templates/:id',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: schema.updateProtocolTemplateSchema,
    },
    async (request, reply) => {
      try {
        const updated = await service.updateProtocolTemplate(request.user.id, request.params.id, request.body);
        return reply.send(updated);
      } catch (error) {
        if (error.code === 'TEMPLATE_NOT_FOUND' || error.code === 'TRAINER_PROFILE_MISSING' || error.code === 'TRAINING_TEMPLATE_NOT_FOUND') {
          return reply.status(404).send({ error: error.message });
        }
        if (error.code === 'FORBIDDEN_NOT_TEMPLATE_OWNER' || error.code === 'FORBIDDEN_TRAINING_TEMPLATE_ACCESS') {
          return reply.status(403).send({ error: error.message });
        }
        if (error.code === 'INVALID_WEEK_DAYS' || error.code === 'INVALID_WEEK_DAY_FOR_SCHEDULE') {
          return reply.status(400).send({ error: error.message });
        }
        fastify.log.error(error);
        return reply.status(500).send({ error: 'Failed to update template' });
      }
    },
  );

  // Rate limit: 10 req/min
  // Delete template
  fastify.delete(
    '/trainer/protocol-templates/:id',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: schema.deleteProtocolTemplateSchema,
    },
    async (request, reply) => {
      try {
        const deleted = await service.deleteProtocolTemplate(request.user.id, request.params.id);
        return reply.send(deleted);
      } catch (error) {
        if (error.code === 'TEMPLATE_NOT_FOUND') {
          return reply.status(404).send({ error: error.message });
        }
        if (error.code === 'FORBIDDEN_NOT_TEMPLATE_OWNER') {
          return reply.status(403).send({ error: error.message });
        }
        fastify.log.error(error);
        return reply.status(500).send({ error: 'Failed to delete template' });
      }
    },
  );
}
