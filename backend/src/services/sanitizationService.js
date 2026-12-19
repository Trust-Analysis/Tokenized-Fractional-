/**
 * Comprehensive Input Sanitization Service
 *
 * Handles HTML allowlisting via DOMPurify, plain-text validation, injection
 * heuristics (foundation for ML-based detection), and audit logging.
 *
 * Two kinds of string input, two rules (issue #1256):
 *
 *   Rich text (HTML)  sanitizeHtml(): DOMPurify allowlist; the stored value
 *                     IS HTML and is rendered as HTML.
 *   Plain text        sanitizeString(): validated and normalised, then stored
 *                     RAW. It is never HTML-escaped on input. Escaping on
 *                     input corrupted data (`Smith & Sons` became
 *                     `Smith &amp; Sons`, then `&amp;amp;` on re-save, and
 *                     URLs gained `&#x2F;`). Encode on output instead, for
 *                     the output context: see src/utils/outputEncoding.js.
 *
 * Legacy rows escaped by the old behaviour are repaired by
 * scripts/backfill-unescape-plain-text.js.
 */

import { performance } from 'perf_hooks';
import { JSDOM } from 'jsdom';
import createDOMPurify from 'dompurify';

// Sanitization Rule Configuration
const SANITIZATION_RULES = {
  maxStringLength: 10000,
  allowlistedTags: ['b', 'i', 'em', 'strong', 'a', 'p', 'br', 'ul', 'li', 'ol'],
  allowlistedAttributes: ['href', 'title', 'target'],
  // Overrides applied on top of DOMPurify defaults to lock down attributes.
  hookOverrides: {
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i,
  },
};

// C0 controls except TAB/LF/CR, DEL, and C1 controls.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
// Bidirectional override/isolate controls (Trojan Source style spoofing).
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;

/** Truncate to at most `max` code points without splitting a surrogate pair. */
function truncateCodePoints(str, max) {
  if (str.length <= max) return str;
  return Array.from(str).slice(0, max).join('');
}

// Lazily initialise the DOMPurify instance. JSDOM provides the `window`
// environment required by DOMPurify on the backend; it is created once and
// reused across all sanitization calls for performance.
let dompurifyInstance = null;

function getDOMPurify() {
  if (dompurifyInstance) return dompurifyInstance;

  const { window } = new JSDOM('<!DOCTYPE html><html><body></body></html>');
  const purify = createDOMPurify(window);

  // Keep hook overrides in sync with the allowlisted configuration.
  purify.setConfig({
    ADD_TAGS: [],
    ADD_ATTR: [],
    FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select'],
    FORBID_ATTR: ['style', 'onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'formaction', 'srcdoc', 'xlink:href', 'data', 'dynsrc'],
    ALLOW_DATA_ATTR: false,
  });

  purify.addHook('uponSanitizeAttribute', (node, data) => {
    if (data.attrName === 'href' || data.attrName === 'src') {
      // Strip javascript:, data:, and vbscript: URIs explicitly.
      if (!SANITIZATION_RULES.hookOverrides.ALLOWED_URI_REGEXP.test(data.attrValue || '')) {
        data.keepAttr = false;
      }
    }
  });

  dompurifyInstance = purify;
  return purify;
}

export class SanitizationService {
  constructor(logger) {
    this.logger = logger || console;
  }

  /**
   * DOMPurify HTML Sanitization.
   *
   * Sanitizes rich-text / HTML user-generated content (profile bios, forum
   * posts, comments, display names) by stripping disallowed tags and
   * attributes while preserving safe formatting tags.
   */
  sanitizeHtml(input, options = {}) {
    if (typeof input !== 'string') return input;

    const truncated = input.substring(0, SANITIZATION_RULES.maxStringLength);
    const purify = getDOMPurify();

    const result = purify.sanitize(truncated, {
      ALLOWED_TAGS: SANITIZATION_RULES.allowlistedTags,
      ALLOWED_ATTR: SANITIZATION_RULES.allowlistedAttributes,
      ...options,
    });

    // Normalise empty results so we never persist an "undefined" string.
    return typeof result === 'string' ? result.trim() : '';
  }

  /**
   * Plain-text normalisation (issue #1256).
   *
   * Used for plain-text fields: names, titles, URLs, wallet addresses, IDs.
   * The result is the raw text, safe to store, and NOT HTML-escaped:
   *   - Unicode NFC normalisation (one stored form per visible string),
   *   - control characters removed (TAB, LF and CR are kept),
   *   - bidi override/isolate characters removed,
   *   - truncated to `maxLength` code points.
   * `&`, `<`, `>` and quotes are preserved exactly; encode them when the
   * value is written to an HTML or CSV context (src/utils/outputEncoding.js).
   */
  sanitizeString(input, maxLength = SANITIZATION_RULES.maxStringLength) {
    if (typeof input !== 'string') return input;
    const cleaned = input.normalize('NFC').replace(CONTROL_CHARS, '').replace(BIDI_CONTROLS, '');
    return truncateCodePoints(cleaned, maxLength);
  }

  /**
   * Validate (without changing) a plain-text value. Use this where a request
   * should be rejected instead of silently cleaned.
   *
   * @returns {{ valid: boolean, errors: string[], value: string|undefined }}
   *   errors: 'not_string' | 'empty' | 'too_long' | 'control_characters' | 'newlines'
   *   value: the normalised value (sanitizeString) when valid.
   */
  validatePlainText(
    input,
    { maxLength = SANITIZATION_RULES.maxStringLength, allowNewlines = true, allowEmpty = true } = {},
  ) {
    if (typeof input !== 'string') return { valid: false, errors: ['not_string'], value: undefined };
    const errors = [];
    if (!allowEmpty && input.trim() === '') errors.push('empty');
    if (Array.from(input).length > maxLength) errors.push('too_long');
    if (new RegExp(CONTROL_CHARS.source).test(input) || new RegExp(BIDI_CONTROLS.source).test(input)) {
      errors.push('control_characters');
    }
    if (!allowNewlines && /[\r\n]/.test(input)) errors.push('newlines');
    return {
      valid: errors.length === 0,
      errors,
      value: errors.length === 0 ? this.sanitizeString(input, maxLength) : undefined,
    };
  }

  /**
   * Heuristic/ML-Foundation Injection Detection
   * Analyzes payloads for SQLi, XSS, or NoSQL injection signatures.
   */
  detectInjection(input) {
    if (typeof input !== 'string') return false;

    // Heuristic signatures (Foundation for ML model feature extraction)
    const sqlInjectionPatterns = /(\b(SELECT|UPDATE|DELETE|INSERT|DROP|UNION)\b)|(['"]\s*OR\s*['"]\d['"]\s*=\s*['"]\d)/i;
    const xssPatterns = /(<script.*?>.*?<\/script>)|(javascript:)|(onerror=)|(onload=)/i;
    const noSqlPatterns = /(\$where)|(\$ne)|(\$gt)|(\$regex)/i;

    return sqlInjectionPatterns.test(input) ||
           xssPatterns.test(input) ||
           noSqlPatterns.test(input);
  }

  /**
   * Deep object sanitization for HTTP bodies, WebSocket messages, and
   * any structured payload destined for the database.
   *
   * Strings that contain HTML markup are routed through DOMPurify
   * (sanitizeHtml); all other strings are normalised plain text, stored raw
   * (sanitizeString; not HTML-escaped, see issue #1256).
   */
  sanitizePayload(payload, vector = 'http') {
    const startTime = performance.now();
    let isSuspicious = false;

    const looksLikeHtml = (str) => /<[a-z/][^>]*>/i.test(str);

    const sanitizeRecursive = (obj) => {
      if (obj === null || obj === undefined) return obj;

      if (typeof obj === 'string') {
        if (this.detectInjection(obj)) {
          isSuspicious = true;
          this.logger.warn({ vector, payloadSnippet: obj.substring(0, 50) }, 'Suspicious injection signature detected');
        }
        // Route HTML-shaped strings through DOMPurify to neutralise stored XSS.
        return looksLikeHtml(obj) ? this.sanitizeHtml(obj) : this.sanitizeString(obj);
      }

      if (Array.isArray(obj)) {
        return obj.map(item => sanitizeRecursive(item));
      }

      if (typeof obj === 'object') {
        const sanitizedObj = {};
        for (const [key, value] of Object.entries(obj)) {
          // Prevent prototype pollution
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
          sanitizedObj[key] = sanitizeRecursive(value);
        }
        return sanitizedObj;
      }

      return obj;
    };

    const sanitized = sanitizeRecursive(payload);
    const executionTime = performance.now() - startTime;

    // Performance Monitoring & Audit Logging
    if (executionTime > 50) {
      this.logger.warn({ vector, executionTime }, 'Sanitization performance degraded');
    }

    if (isSuspicious) {
      this.logger.warn({ vector, executionTime }, 'Sanitization audit: High-risk payload processed');
    }

    return { sanitized, isSuspicious };
  }
}

export const sanitizationService = new SanitizationService();
