/**
 * Comprehensive Input Sanitization Service
 *
 * Handles HTML allowlisting via DOMPurify, plain-text validation, injection
 * heuristics (foundation for ML-based detection), and audit logging.
 *
 * ReDoS / false-positive hardening (issue #1257):
 * - Every string is capped to `maxStringLength` BEFORE any pattern or
 *   DOMPurify work, so a 1 MB request body costs the same as a 10 KB one.
 * - XSS detection no longer uses backtracking regexes such as
 *   `<script.*?>.*?<\/script>`. Markup is parsed by DOMPurify, and a string is
 *   flagged only when DOMPurify actually had to remove a dangerous element,
 *   an event-handler attribute or a script URL. Prose that merely mentions
 *   "onload=" or "<script>" as text stays unflagged.
 * - The remaining SQL signatures use bounded quantifiers only, and require
 *   SQL structure (`UNION SELECT`, `'; DROP TABLE`, `' OR 1=1`) instead of
 *   a lone keyword, so "please select a plan" is not an injection.
 * - MongoDB operator checks (`$where`, `$ne`, `$gt`, `$regex`) were removed:
 *   the store is PostgreSQL behind parameterised Knex queries, where those
 *   strings are inert data, and flagging them rejected legitimate values.
 *
 * All user-generated string inputs are sanitized here BEFORE they are
 * persisted to the database, closing the common stored-XSS attack surface.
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
  // Hard cap applied before any pattern matching or DOMPurify parsing.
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

/**
 * Elements whose removal by DOMPurify indicates an attempted script injection
 * (as opposed to harmless markup such as <div> that is simply not allowlisted).
 */
const DANGEROUS_ELEMENTS = new Set([
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'base', 'meta', 'link', 'style', 'form', 'svg', 'math', 'template',
]);

/** Attributes that carry URLs; their removal means a blocked script URL. */
const URL_ATTRIBUTES = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'srcdoc', 'data']);

/**
 * Bounded, non-nested SQL signatures. Each quantifier has a small fixed upper
 * bound and no group can match the same text two ways, so matching is linear
 * in the (already capped) input length.
 */
const SQL_SIGNATURES = [
  /\bunion\s{1,20}(?:all\s{1,20})?select\b/i,
  /;\s{0,20}(?:drop\s{1,20}(?:table|database|schema)|truncate\s{1,20}table|delete\s{1,20}from|insert\s{1,20}into|alter\s{1,20}table)\b/i,
  /['"]\s{0,10}(?:or|and)\s{0,10}['"]?\d{1,10}['"]?\s{0,10}=\s{0,10}['"]?\d{1,10}/i,
  /['"]\s{0,10}(?:--|\/\*)/,
  /\b(?:pg_sleep|sleep|benchmark|waitfor\s{1,10}delay)\s{0,5}\(\s{0,5}['"]?\d/i,
];

/** A whole value that is a script URL (e.g. an imageUrl field). Anchored. */
const SCRIPT_URL = /^[\s\u0000-\u001f]{0,32}(?:javascript|vbscript)\s{0,8}:|^\s{0,32}data\s{0,8}:\s{0,8}text\/html/i;

/**
 * Cheap "contains markup" test. `[^<>]*` cannot cross another "<", so every
 * character is examined at most twice: linear, unlike `<[a-z/][^>]*>`, which
 * is quadratic on input such as "<a<a<a<a...".
 */
const LOOKS_LIKE_HTML = /<[a-z/!][^<>]*>/i;

/** Truncate to the configured cap before any further processing. */
function capLength(input, max = SANITIZATION_RULES.maxStringLength) {
  return input.length > max ? input.slice(0, max) : input;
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

    const truncated = capLength(input);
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

    // Length validation
    const truncated = capLength(input, maxLength);

    // Encode special characters to prevent XSS in standard text fields
    return validator.escape(truncated);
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
   * Did DOMPurify have to remove something executable from `input`?
   *
   * Uses the same allowlist as sanitizeHtml and inspects DOMPurify.removed,
   * so detection follows the real HTML parser instead of a regex guess.
   */
  detectXss(input) {
    if (typeof input !== 'string') return false;
    const value = capLength(input);
    if (SCRIPT_URL.test(value)) return true;
    if (!value.includes('<')) return false;

    const purify = getDOMPurify();
    purify.sanitize(value, {
      ALLOWED_TAGS: SANITIZATION_RULES.allowlistedTags,
      ALLOWED_ATTR: SANITIZATION_RULES.allowlistedAttributes,
    });

    const isDangerousAttribute = (attr) => {
      const name = String(attr?.name || '').toLowerCase();
      if (name.startsWith('on')) return true;
      return URL_ATTRIBUTES.has(name) && SCRIPT_URL.test(String(attr.value || ''));
    };

    return (purify.removed || []).some((entry) => {
      if (entry.attribute) return isDangerousAttribute(entry.attribute);
      if (entry.element) {
        const el = entry.element;
        if (DANGEROUS_ELEMENTS.has(String(el.nodeName || '').toLowerCase())) return true;
        // A non-allowlisted element (e.g. <img>) is removed whole, so its
        // attributes never appear as separate entries: inspect them here.
        return Array.from(el.attributes || []).some(isDangerousAttribute);
      }
      return false;
    });
  }

  /** Structural SQL injection signatures (bounded, linear-time). */
  detectSqlInjection(input) {
    if (typeof input !== 'string') return false;
    const value = capLength(input);
    return SQL_SIGNATURES.some((re) => re.test(value));
  }

  /**
   * Heuristic/ML-Foundation Injection Detection
   * Analyzes payloads for SQLi and XSS signatures. The input is capped to
   * `maxStringLength` first, so cost is bounded regardless of payload size.
   */
  detectInjection(input) {
    if (typeof input !== 'string') return false;
    const value = capLength(input);
    return this.detectSqlInjection(value) || this.detectXss(value);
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

    const sanitizeRecursive = (obj) => {
      if (obj === null || obj === undefined) return obj;

      if (typeof obj === 'string') {
        // Cap first: nothing below ever sees more than maxStringLength chars.
        const value = capLength(obj);
        if (this.detectInjection(value)) {
          isSuspicious = true;
          this.logger.warn({ vector, payloadSnippet: value.substring(0, 50) }, 'Suspicious injection signature detected');
        }
        // Route HTML-shaped strings through DOMPurify to neutralise stored XSS.
        return LOOKS_LIKE_HTML.test(value) ? this.sanitizeHtml(value) : this.sanitizeString(value);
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
