/**
 * Schemas of the device push token routes (F4, GAM-34, GAM-35).
 */

import { errorResponseSchema, badRequestErrorResponseSchema } from './error-response.schema.js';
import { pushPlatformValues } from '../../src/constants/consistency-ranking.js';

const authHeaders = {
  type: 'object',
  required: ['authorization'],
  properties: {
    authorization: { type: 'string', description: 'Bearer access token' },
  },
};

const MAX_TOKEN_LENGTH = 4096;

const tokenField = { type: 'string', minLength: 1, maxLength: MAX_TOKEN_LENGTH, description: 'FCM registration token of the device' };

const responses = {
  204: { type: 'null', description: 'Done' },
  400: badRequestErrorResponseSchema,
  401: errorResponseSchema,
  500: errorResponseSchema,
};

export const postPushTokenSchema = {
  tags: ['user'],
  summary: 'Register the FCM token of the device for the logged user; a token already registered moves to this user',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  body: {
    type: 'object',
    required: ['token', 'platform'],
    additionalProperties: false,
    properties: {
      token: tokenField,
      platform: { type: 'string', enum: pushPlatformValues },
    },
  },
  response: responses,
};

export const deletePushTokenSchema = {
  tags: ['user'],
  summary: 'Remove the FCM token of the device on logout; a token of another user is left alone',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  body: {
    type: 'object',
    required: ['token'],
    additionalProperties: false,
    properties: { token: tokenField },
  },
  response: responses,
};
