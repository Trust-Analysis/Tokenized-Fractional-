import { healthResponseSchema } from './src/config/healthSchema.js';

const options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'RWA Marketplace — Off-chain Metadata API',
      version: '2.0.0',
      description:
        'Backend API for managing real-world asset (RWA) metadata in the Tokenized Fractional RWA Marketplace. ' +
        'Supports listing, creating, updating, and deleting asset metadata that is linked to on-chain Soroban smart contracts.\n\n' +
        '## Caching (conditional GETs)\n\n' +
        '`GET /api/v1/rwa` and `GET /api/v1/rwa/{contractId}` are read-only and return an `ETag` validator (the detail endpoint also returns `Last-Modified`) together with `Cache-Control: public, max-age=30..60, stale-while-revalidate` headers. Send `If-None-Match` with the returned ETag and the server answers `304 Not Modified` while the asset is unchanged, avoiding a full re-read.\n\n' +
        '## API Versioning\n\n' +
        'All routes are available under two prefixes:\n\n' +
        '- **`/api/v1/rwa`** — versioned path (preferred, use in new integrations)\n' +
        '- **`/api/rwa`** — legacy path (backward-compatible alias, defaults to v1)\n\n' +
        '## API Key Authentication\n\n' +
        'Send API keys only in the `x-api-key` header. Requests containing an `api_key` query parameter are rejected with **400 Bad Request**.',
    },
    servers: [
      { url: 'http://localhost:3001', description: 'Development' },
    ],
    components: {
      securitySchemes: {
        GraphQLTier: {
    type: 'apiKey',
    in: 'header',
    name: 'x-user-tier',
    description: 'User tier for GraphQL complexity limits: basic, standard, premium, admin',
  },
  ApiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'x-api-key',
          description: 'Admin API key for write operations. Send this key only in the header; requests containing an `api_key` query parameter are rejected with 400 Bad Request.',
        },
      },
      schemas: {
        Asset: {
          type: 'object',
          properties: {
            contractId: { type: 'string', description: 'Soroban contract ID (starts with C)' },
            title: { type: 'string', example: 'Luxury Apartment Complex' },
            location: { type: 'string', example: 'New York, USA' },
            description: { type: 'string', example: 'A premium residential property in downtown Manhattan.' },
            assetType: { type: 'string', example: 'real_estate' },
            imageUrl: { type: 'string', format: 'uri', example: 'https://example.com/image.jpg' },
            totalValuation: { type: 'string', example: '$5,000,000' },
            documents: { type: 'array', items: { type: 'string' } },
            status: { type: 'string', enum: ['pending', 'approved', 'rejected'], description: 'Verification status' },
            submittedAt: { type: 'string', format: 'date-time', description: 'When the asset was submitted for review' },
            reviewedAt: { type: 'string', format: 'date-time', description: 'When the asset was reviewed by an admin' },
            reviewedBy: { type: 'string', description: 'Admin who reviewed the asset' },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        AssetInput: {
          type: 'object',
          required: ['contractId', 'title', 'location', 'description', 'assetType'],
          properties: {
            contractId: { type: 'string' },
            title: { type: 'string' },
            location: { type: 'string' },
            description: { type: 'string' },
            assetType: { type: 'string' },
            imageUrl: { type: 'string', format: 'uri' },
            totalValuation: { type: 'string' },
          },
        },
        Error: {
          type: 'object',
          properties: { error: { type: 'string' } },
        },
        HealthResponse: healthResponseSchema,
        PaginatedAssets: {
          type: 'object',
          properties: {
            data: { type: 'array', items: { $ref: '#/components/schemas/Asset' } },
            pagination: {
              type: 'object',
              properties: {
                total: { type: 'integer' },
                page: { type: 'integer' },
                limit: { type: 'integer' },
                totalPages: { type: 'integer' },
              },
            },
          },
        },
        Webhook: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Unique webhook ID (wh_...)', example: 'wh_abc123def456' },
            url: { type: 'string', format: 'uri', description: 'URL to call on events' },
            events: { type: 'array', items: { type: 'string', enum: ['asset.created', 'asset.updated', 'asset.deleted', 'asset.approved', 'asset.rejected'] }, description: 'Events to subscribe to' },
            secret: { type: 'string', description: 'Optional secret for HMAC signing' },
            active: { type: 'boolean', description: 'Whether the webhook is active' },
            lastError: { type: 'string', nullable: true, description: 'Most recent delivery failure' },
            disabledReason: { type: 'string', nullable: true, description: 'Why the endpoint was disabled' },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
            lastSuccessAt: { type: 'string', format: 'date-time', nullable: true },
            lastFailureAt: { type: 'string', format: 'date-time', nullable: true },
            failureCount: { type: 'integer', description: 'Consecutive failure count' },
          },
        },
        WebhookInput: {
          type: 'object',
          required: ['url'],
          anyOf: [{ required: ['events'] }, { required: ['eventTypes'] }],
          properties: {
            url: { type: 'string', format: 'uri', description: 'URL to call on events' },
            events: { type: 'array', items: { type: 'string', enum: ['asset.created', 'asset.updated', 'asset.deleted', 'asset.approved', 'asset.rejected'] }, description: 'Events to subscribe to' },
            eventTypes: { type: 'array', items: { type: 'string' }, description: 'Events to subscribe to' },
            secret: { type: 'string', description: 'Optional secret for HMAC signing' },
            active: { type: 'boolean', description: 'Whether the webhook is active (default true)' },
          },
        },
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['Health'],
          summary: 'Liveness and readiness health check',
          description: 'Returns process liveness, dependency readiness, and build information. HTTP 503 indicates the service is not ready.',
          responses: {
            '200': {
              description: 'All configured dependencies are healthy',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthResponse' } } },
            },
            '503': {
              description: 'A required dependency is unavailable',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthResponse' } } },
            },
          },
        },
      },
      '/livez': {
        get: {
          tags: ['Health'],
          summary: 'Liveness probe',
          description: 'Cheap process-liveness check used by the Kubernetes livenessProbe. Runs no dependency checks and always returns HTTP 200 while the process can serve requests; use /readyz for dependency readiness.',
          responses: {
            '200': {
              description: 'The process is alive',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['status', 'liveness', 'timestamp', 'service'],
                    properties: {
                      status: { type: 'string', example: 'ok' },
                      liveness: { type: 'object', properties: { status: { type: 'string', example: 'alive' } } },
                      uptimeSeconds: { type: 'integer' },
                      timestamp: { type: 'string', format: 'date-time' },
                      service: { type: 'object' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/ready': {
        get: {
          tags: ['Health'],
          summary: 'Readiness health check',
          description: 'Returns the same liveness, dependency readiness, and build information contract as /health.',
          responses: {
            '200': {
              description: 'All configured dependencies are healthy',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthResponse' } } },
            },
            '503': {
              description: 'A required dependency is unavailable',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthResponse' } } },
            },
          },
        },
      },
      '/readyz': {
        get: {
          tags: ['Health'],
          summary: 'Readiness probe',
          description: 'Dependency-aware readiness check used by the Kubernetes readinessProbe and startupProbe. Same contract as /ready; HTTP 503 means the pod should not receive traffic.',
          responses: {
            '200': {
              description: 'All configured dependencies are healthy',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthResponse' } } },
            },
            '503': {
              description: 'A required dependency is unavailable',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/HealthResponse' } } },
            },
          },
        },
      },
      // ── Versioned paths (/api/v1/rwa) ──────────────────────────────────────
      '/api/v1/rwa': {
        get: {
          tags: ['Assets — v1 (versioned)'],
          summary: 'List all asset metadata',
          description: 'Returns a paginated, filterable list of all RWA assets.',
          parameters: [
            { in: 'query', name: 'page', schema: { type: 'integer', default: 1 }, description: 'Page number' },
            { in: 'query', name: 'limit', schema: { type: 'integer', default: 20 }, description: 'Items per page (max 100)' },
            { in: 'query', name: 'assetType', schema: { type: 'string' }, description: 'Filter by asset type (case-insensitive)' },
            { in: 'query', name: 'search', schema: { type: 'string' }, description: 'Full-text search on title and description' },
          ],
          responses: {
            '200': {
              description: 'Paginated list of assets',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/PaginatedAssets' } } },
            },
          },
        },
        post: {
          tags: ['Assets — v1 (versioned)'],
          summary: 'Create asset metadata',
          description: 'Create-only. A POST for an existing `contractId` returns **409 Conflict**; use `PATCH /api/v1/rwa/{contractId}` to update. Requires admin API key via `x-api-key` header.',
          security: [{ ApiKeyAuth: [] }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AssetInput' } } },
          },
          responses: {
            '201': {
              description: 'Asset created',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Asset' } } },
            },
            '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '409': { description: 'An asset with this contractId already exists', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/v1/rwa/{contractId}': {
        get: {
          tags: ['Assets — v1 (versioned)'],
          summary: 'Get asset metadata by contract ID',
          parameters: [
            { in: 'path', name: 'contractId', required: true, schema: { type: 'string' }, description: 'Soroban contract ID' },
          ],
          responses: {
            '200': { description: 'Asset metadata', content: { 'application/json': { schema: { $ref: '#/components/schemas/Asset' } } } },
            '404': { description: 'Asset not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
        delete: {
          tags: ['Assets — v1 (versioned)'],
          summary: 'Delete asset metadata',
          description: 'Requires admin API key via `x-api-key` header.',
          security: [{ ApiKeyAuth: [] }],
          parameters: [
            { in: 'path', name: 'contractId', required: true, schema: { type: 'string' }, description: 'Soroban contract ID' },
          ],
          responses: {
            '200': {
              description: 'Asset deleted',
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { message: { type: 'string' }, contractId: { type: 'string' } } },
                },
              },
            },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '404': { description: 'Asset not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      // ── Legacy paths (/api/rwa — backward-compatible aliases for v1) ────────
      '/api/rwa': {
        get: {
          tags: ['Assets — legacy (backward-compatible)'],
          deprecated: true,
          summary: 'List all asset metadata (legacy path)',
          description: '**Deprecated path.** Alias for `GET /api/v1/rwa`. Use `/api/v1/rwa` for new integrations.',
          parameters: [
            { in: 'query', name: 'page', schema: { type: 'integer', default: 1 }, description: 'Page number' },
            { in: 'query', name: 'limit', schema: { type: 'integer', default: 20 }, description: 'Items per page (max 100)' },
            { in: 'query', name: 'assetType', schema: { type: 'string' }, description: 'Filter by asset type (case-insensitive)' },
            { in: 'query', name: 'search', schema: { type: 'string' }, description: 'Full-text search on title and description' },
          ],
          responses: {
            '200': {
              description: 'Paginated list of assets',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/PaginatedAssets' } } },
            },
          },
        },
        post: {
          tags: ['Assets — legacy (backward-compatible)'],
          deprecated: true,
          summary: 'Create asset metadata (legacy path)',
          description: '**Deprecated path.** Alias for `POST /api/v1/rwa`. Create-only; returns **409 Conflict** for an existing `contractId`. Use `/api/v1/rwa` for new integrations.',
          security: [{ ApiKeyAuth: [] }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AssetInput' } } },
          },
          responses: {
            '201': { description: 'Asset created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Asset' } } } },
            '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '409': { description: 'An asset with this contractId already exists', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/rwa/pending': {
        get: {
          tags: ['Assets — legacy (backward-compatible)'],
          deprecated: true,
          summary: 'List all pending assets (admin only, legacy path)',
          description: '**Deprecated path.** Alias for `GET /api/v1/rwa/pending`.',
          security: [{ ApiKeyAuth: [] }],
          responses: {
            '200': {
              description: 'List of pending assets',
              content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Asset' } } } },
            },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/rwa/{contractId}': {
        get: {
          tags: ['Assets — legacy (backward-compatible)'],
          deprecated: true,
          summary: 'Get asset metadata by contract ID (legacy path)',
          description: '**Deprecated path.** Alias for `GET /api/v1/rwa/{contractId}`. Use `/api/v1/rwa/{contractId}` for new integrations.',
          parameters: [
            { in: 'path', name: 'contractId', required: true, schema: { type: 'string' }, description: 'Soroban contract ID' },
          ],
          responses: {
            '200': { description: 'Asset metadata', content: { 'application/json': { schema: { $ref: '#/components/schemas/Asset' } } } },
            '404': { description: 'Asset not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
        delete: {
          tags: ['Assets — legacy (backward-compatible)'],
          deprecated: true,
          summary: 'Delete asset metadata (legacy path)',
          description: '**Deprecated path.** Alias for `DELETE /api/v1/rwa/{contractId}`. Use `/api/v1/rwa/{contractId}` for new integrations.',
          security: [{ ApiKeyAuth: [] }],
          parameters: [
            { in: 'path', name: 'contractId', required: true, schema: { type: 'string' }, description: 'Soroban contract ID' },
          ],
          responses: {
            '200': {
              description: 'Asset deleted',
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { message: { type: 'string' }, contractId: { type: 'string' } } },
                },
              },
            },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '404': { description: 'Asset not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/v1/rwa/pending': {
        get: {
          tags: ['Assets — v1 (versioned)'],
          summary: 'List all pending assets (admin only)',
          description: 'Returns all assets with status "pending" that await admin review.',
          security: [{ ApiKeyAuth: [] }],
          responses: {
            '200': {
              description: 'List of pending assets',
              content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Asset' } } } },
            },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/v1/rwa/{contractId}/approve': {
        post: {
          tags: ['Assets — v1 (versioned)'],
          summary: 'Approve a pending asset (admin only)',
          description: 'Sets asset status to "approved". Requires admin API key.',
          security: [{ ApiKeyAuth: [] }],
          parameters: [
            { in: 'path', name: 'contractId', required: true, schema: { type: 'string' }, description: 'Soroban contract ID' },
          ],
          responses: {
            '200': { description: 'Asset approved', content: { 'application/json': { schema: { $ref: '#/components/schemas/Asset' } } } },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '404': { description: 'Asset not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/v1/rwa/{contractId}/reject': {
        post: {
          tags: ['Assets — v1 (versioned)'],
          summary: 'Reject a pending asset (admin only)',
          description: 'Sets asset status to "rejected". Requires admin API key.',
          security: [{ ApiKeyAuth: [] }],
          parameters: [
            { in: 'path', name: 'contractId', required: true, schema: { type: 'string' }, description: 'Soroban contract ID' },
          ],
          responses: {
            '200': { description: 'Asset rejected', content: { 'application/json': { schema: { $ref: '#/components/schemas/Asset' } } } },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '404': { description: 'Asset not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/v1/webhooks': {
        get: {
          tags: ['Webhooks'],
          summary: 'List all webhooks (admin only)',
          security: [{ ApiKeyAuth: [] }],
          responses: {
            '200': {
              description: 'List of registered webhooks',
              content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Webhook' } } } },
            },
            '/api/v1/webhooks/analytics': {
              get: {
                tags: ['Webhooks'],
                summary: 'Get delivery analytics (admin only)',
                security: [{ ApiKeyAuth: [] }],
                responses: {
                  '200': { description: 'Delivery analytics' },
                  '401': { description: 'Unauthorized' },
                },
              },
            },
            '/api/v1/webhooks/events': {
              get: {
                tags: ['Webhooks'],
                summary: 'List supported webhook event types',
                responses: { '200': { description: 'Supported event types' } },
              },
            },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
        post: {
          tags: ['Webhooks'],
          summary: 'Register a new webhook (admin only)',
          security: [{ ApiKeyAuth: [] }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/WebhookInput' } } },
          },
          responses: {
            '201': { description: 'Webhook created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Webhook' } } } },
            '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/v1/webhooks/{id}': {
        get: {
          tags: ['Webhooks'],
          summary: 'Get a webhook by ID (admin only)',
          security: [{ ApiKeyAuth: [] }],
          parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'string' }, description: 'Webhook ID' },
          ],
          responses: {
            '200': { description: 'Webhook details', content: { 'application/json': { schema: { $ref: '#/components/schemas/Webhook' } } } },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '404': { description: 'Webhook not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
          '/api/v1/webhooks/{id}/deliveries': {
            get: {
              tags: ['Webhooks'],
              summary: 'List recent delivery attempts for a webhook (admin only)',
              security: [{ ApiKeyAuth: [] }],
              parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
              responses: {
                '200': { description: 'Recent delivery attempts (up to 100, retained for 30 days)' },
                '401': { description: 'Unauthorized' },
              },
            },
          },
          '/api/v1/webhooks/{id}/enable': {
            post: {
              tags: ['Webhooks'],
              summary: 'Re-enable a disabled webhook (admin only)',
              security: [{ ApiKeyAuth: [] }],
              parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
              responses: {
                '200': { description: 'Webhook re-enabled' },
                '404': { description: 'Webhook not found' },
              },
            },
          },
          '/api/v1/webhooks/{id}/rotate-secret': {
            post: {
              tags: ['Webhooks'],
              summary: 'Rotate a webhook signing secret (admin only)',
              security: [{ ApiKeyAuth: [] }],
              parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
              responses: {
                '200': { description: 'Secret rotated' },
                '404': { description: 'Webhook not found' },
              },
            },
          },
          '/api/v1/webhooks/{id}/test': {
            post: {
              tags: ['Webhooks'],
              summary: 'Queue a test delivery (admin only)',
              security: [{ ApiKeyAuth: [] }],
              parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
              responses: {
                '202': { description: 'Test delivery queued' },
                '404': { description: 'Webhook not found' },
              },
            },
          },
          '/api/v1/webhooks/deliveries/{deliveryId}/replay': {
            post: {
              tags: ['Webhooks'],
              summary: 'Queue a replay of a delivery (admin only)',
              security: [{ ApiKeyAuth: [] }],
              parameters: [{ in: 'path', name: 'deliveryId', required: true, schema: { type: 'string' } }],
              responses: {
                '200': { description: 'Replay queued' },
                '400': { description: 'Delivery record not found' },
              },
            },
          },
        },
        patch: {
          tags: ['Webhooks'],
          summary: 'Update a webhook (admin only)',
          security: [{ ApiKeyAuth: [] }],
          parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'string' }, description: 'Webhook ID' },
          ],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/WebhookInput' } } },
          },
          responses: {
            '200': { description: 'Webhook updated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Webhook' } } } },
            '400': { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '404': { description: 'Webhook not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
        delete: {
          tags: ['Webhooks'],
          summary: 'Delete a webhook (admin only)',
          security: [{ ApiKeyAuth: [] }],
          parameters: [
            { in: 'path', name: 'id', required: true, schema: { type: 'string' }, description: 'Webhook ID' },
          ],
          responses: {
            '200': { description: 'Webhook deleted', content: { 'application/json': { schema: { type: 'object', properties: { message: { type: 'string' }, id: { type: 'string' } } } } } },
            '401': { description: 'Unauthorized', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '404': { description: 'Webhook not found', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/v1/rwa/search': {
        get: {
          tags: ['Assets — v1 (versioned)'],
          summary: 'Full-text search across approved assets',
          description: 'Ranks approved assets by TF-IDF relevance across title, location and description, with optional faceted filters.',
          parameters: [
            { in: 'query', name: 'q', required: true, schema: { type: 'string' }, description: 'Search query' },
            { in: 'query', name: 'assetType', schema: { type: 'string' }, description: 'Filter by asset type (case-insensitive)' },
            { in: 'query', name: 'location', schema: { type: 'string' }, description: 'Filter by location substring' },
            { in: 'query', name: 'page', schema: { type: 'integer', default: 1 }, description: 'Page number' },
            { in: 'query', name: 'limit', schema: { type: 'integer', default: 20 }, description: 'Items per page (max 100)' },
          ],
          responses: {
            '200': {
              description: 'Ranked search results',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/PaginatedAssets' } } },
            },
            '400': { description: 'Missing or blank q parameter', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/admin/verify': {
        get: {
          tags: ['Admin'],
          summary: 'Verify admin API key',
          description: 'Checks whether the provided `x-api-key` is valid.',
          security: [{ ApiKeyAuth: [] }],
          responses: {
            '200': {
              description: 'Key is valid',
              content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } },
            },
            '401': {
              description: 'Invalid or missing key',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
            },
          },
        },
      },
    },
  },
  apis: [
    './src/routes/rwa.js',
    './src/routes/analytics.js',
    './src/routes/purchases.js',
    './src/routes/apiKeys.js',
    './src/routes/webhooks.js',
    './src/routes/flashLoanProtection.js',
  ],
};

export const swaggerSpec = options.definition;
