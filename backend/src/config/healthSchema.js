export const healthResponseSchema = {
  type: 'object',
  required: ['status', 'liveness', 'readiness', 'timestamp', 'service', 'dependencies'],
  properties: {
    status: { type: 'string', enum: ['ok', 'degraded'] },
    liveness: {
      type: 'object',
      required: ['status'],
      properties: { status: { type: 'string', enum: ['alive'] } },
    },
    readiness: {
      type: 'object',
      required: ['status'],
      properties: { status: { type: 'string', enum: ['ready', 'not_ready'] } },
    },
    timestamp: { type: 'string', format: 'date-time' },
    service: {
      type: 'object',
      required: ['name', 'deploymentColor', 'buildId'],
      properties: {
        name: { type: 'string' },
        deploymentColor: { type: 'string' },
        buildId: { type: 'string' },
      },
    },
    dependencies: {
      type: 'object',
      required: ['storage', 'redis'],
      properties: {
        storage: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string', enum: ['ok', 'error'] },
            message: { type: 'string' },
          },
        },
        database: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string', enum: ['ok', 'error'] },
            message: { type: 'string' },
            latencyMs: { type: 'integer', minimum: 0 },
          },
        },
        redis: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string', enum: ['ok', 'error', 'not_configured'] },
            message: { type: 'string' },
          },
        },
      },
    },
  },
};
