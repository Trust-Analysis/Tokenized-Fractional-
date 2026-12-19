import { SoftDeleteService, RETENTION_POLICIES } from '../src/services/softDeleteService.js';

function createDb({ hasLegalHold = false, purgedCount = 0 } = {}) {
  const query = {
    whereNotNull: jest.fn(() => query),
    where: jest.fn((predicate) => {
      if (typeof predicate === 'function') {
        predicate({
          where: jest.fn(() => undefined),
          orWhereNull: jest.fn(() => undefined),
        });
      }
      return query;
    }),
    del: jest.fn().mockResolvedValue(purgedCount),
  };
  const db = jest.fn(() => query);
  db.schema = { hasColumn: jest.fn().mockResolvedValue(hasLegalHold) };
  return { db, query };
}

describe('SoftDeleteService retention cleanup', () => {
  test('uses the table retention policy, excludes legal holds, and audits purged count', async () => {
    const { db, query } = createDb({ hasLegalHold: true, purgedCount: 3 });
    const auditLog = { logAction: jest.fn().mockResolvedValue(undefined) };
    const service = new SoftDeleteService(db, console, { auditLog });

    await expect(service.runRetentionCleanup('transactions')).resolves.toEqual({
      tableName: 'transactions',
      purgedCount: 3,
    });

    expect(RETENTION_POLICIES.transactions).toBe(365);
    expect(db.schema.hasColumn).toHaveBeenCalledWith('transactions', 'legal_hold');
    expect(query.where).toHaveBeenCalledWith(expect.any(Function));
    expect(auditLog.logAction).toHaveBeenCalledWith('retention.cleanup', 'system', {
      tableName: 'transactions',
      retentionDays: 365,
      purgedCount: 3,
    });
  });

  test('rejects tables outside the purge allowlist without querying them', async () => {
    const { db } = createDb();
    const service = new SoftDeleteService(db, console);

    await expect(service.runRetentionCleanup('users')).rejects.toThrow(
      'Retention cleanup is not allowed for table: users',
    );
    expect(db).not.toHaveBeenCalled();
  });
});
