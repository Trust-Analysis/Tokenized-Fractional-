/**
 * Soft Delete Service
 * Manages soft delete queries, restoration/recovery, audit logging, 
 * and automated retention cleanup jobs.
 */
import { createAuditLogService } from './auditLogService.js';

export const RETENTION_POLICIES = Object.freeze({
  assets: 30,
  api_keys: 90,
  transactions: 365,
});

export class SoftDeleteService {
  constructor(db, logger, options = {}) {
    this.db = db;
    this.logger = logger || console;
    this.auditLog = options.auditLog || createAuditLogService(db);
  }

  /**
   * Query builder helper that automatically excludes soft-deleted records by default
   */
  activeQuery(tableName, includeDeleted = false) {
    const query = this.db(tableName);
    if (!includeDeleted) {
      query.whereNull(`${tableName}.deleted_at`);
    }
    return query;
  }

  /**
   * Soft delete a record by ID
   */
  async softDelete(tableName, idColumn, id, userId = 'system') {
    const timestamp = new Date().toISOString();
    
    const updatedRows = await this.db(tableName)
      .where({ [idColumn]: id })
      .whereNull('deleted_at')
      .update({ deleted_at: timestamp });

    if (updatedRows === 0) {
      throw new Error(`Record not found or already deleted in ${tableName}`);
    }

    this.logger.info({ tableName, id, userId, timestamp }, 'Record soft deleted');
    return { success: true, id, deletedAt: timestamp };
  }

  /**
   * Restore (recover) a soft-deleted record
   */
  async restore(tableName, idColumn, id, userId = 'system') {
    const restoredRows = await this.db(tableName)
      .where({ [idColumn]: id })
      .whereNotNull('deleted_at')
      .update({ deleted_at: null });

    if (restoredRows === 0) {
      throw new Error(`Soft-deleted record not found in ${tableName}`);
    }

    this.logger.info({ tableName, id, userId }, 'Record restored from soft delete');
    return { success: true, id, restored: true };
  }

  /** Permanently delete eligible soft-deleted records under the table's policy. */
  async runRetentionCleanup(tableName) {
    const retentionDays = RETENTION_POLICIES[tableName];
    if (!retentionDays) {
      throw new Error(`Retention cleanup is not allowed for table: ${tableName}`);
    }

    const thresholdDate = new Date();
    thresholdDate.setDate(thresholdDate.getDate() - retentionDays);

    let query = this.db(tableName)
      .whereNotNull('deleted_at')
      .where('deleted_at', '<', thresholdDate.toISOString());

    if (await this.db.schema.hasColumn(tableName, 'legal_hold')) {
      query = query.where((builder) => {
        builder.where('legal_hold', false).orWhereNull('legal_hold');
      });
    }

    const deletedCount = await query.del();

    const auditDetails = { tableName, retentionDays, purgedCount: deletedCount };
    if (this.auditLog) {
      await this.auditLog.logAction('retention.cleanup', 'system', auditDetails);
    }

    this.logger.info(auditDetails, 'Retention cleanup completed');
    return { tableName, purgedCount: deletedCount };
  }
}
