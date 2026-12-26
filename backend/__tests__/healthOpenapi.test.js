import { swaggerSpec } from '../docs.js';

describe('health OpenAPI contract', () => {
  test('documents one health response schema for health and readiness probes', () => {
    const schema = swaggerSpec.components.schemas.HealthResponse;

    expect(swaggerSpec.paths['/health'].get.responses['503']).toBeDefined();
    expect(swaggerSpec.paths['/livez'].get.responses['200']).toBeDefined();
    expect(swaggerSpec.paths['/ready'].get.responses['503']).toBeDefined();
    expect(schema.required).toEqual(
      expect.arrayContaining(['status', 'liveness', 'readiness', 'timestamp', 'service', 'dependencies']),
    );
    expect(schema.properties.dependencies.required).toEqual(['storage', 'redis']);
  });
});
