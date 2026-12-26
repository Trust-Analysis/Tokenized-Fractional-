/**
 * Multi-Tenancy Middleware
 * 
 * Extracts the tenant identifier from the request (headers or JWT token)
 * and sets the PostgreSQL session context to enforce Row-Level Security.
 */

import { setTenantContext } from '../services/database.js';

export function tenantContextMiddleware(db) {
  return async (req, res, next) => {
    try {
      // 1. Identify Tenant
      // Preference: JWT payload > Custom Header > Fallback for backward compatibility
      let tenantId = req.headers['x-tenant-id'];
      
      if (req.user && req.user.tenantId) {
        tenantId = req.user.tenantId;
      }

      // If no tenant is specified the behaviour depends on MULTI_TENANT_STRICT.
      // It defaults to true in production, where requests without a tenant are
      // rejected. When strict mode is off, the default tenant is used for
      // backward compatibility on public routes such as health checks.
      if (!tenantId) {
        const strict = process.env.MULTI_TENANT_STRICT !== undefined
          ? process.env.MULTI_TENANT_STRICT !== 'false'
          : process.env.NODE_ENV === 'production';

        if (strict) {
          return res.status(400).json({
            error: 'Tenant identifier is required',
            code: 'TENANT_REQUIRED',
            requestId: req.requestId,
          });
        }

        // Fallback for system admin or backward compatibility when not strict
        tenantId = process.env.DEFAULT_TENANT_ID || 'default_tenant';
      }

      req.tenantId = tenantId;

      // 2. Set Context in Postgres (if using Postgres)
      // We wrap the request handler in a Knex transaction where the local session variable is set
      if (db.client.config.client === 'pg') {
        req.db = await db.transaction();
        // Use identical tenant-context-setting logic across all database paths
        await setTenantContext(req.db, tenantId);
        
        // We must commit or rollback the transaction at the end of the request
        res.on('finish', () => {
          if (!req.db.isCompleted()) {
             req.db.commit();
          }
        });
        
        res.on('error', () => {
          if (!req.db.isCompleted()) {
             req.db.rollback();
          }
        });
      } else {
        // SQLite fallback for local development (RLS is handled in application logic)
        req.db = db; 
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}
