# Comprehensive Input Sanitization Guide

To protect the RWA Marketplace against Cross-Site Scripting (XSS), SQL Injection, and Prototype Pollution, a centralized sanitization architecture has been implemented.

## 1. Parameterized Queries (SQL Injection Prevention)
The application utilizes **Knex.js** as its query builder. By default, Knex heavily relies on parameterized queries (`?` bindings in Postgres/SQLite). 
**Rule:** Never use `knex.raw()` with string concatenation. If raw queries are strictly required for complex aggregations, always use bindings: `knex.raw('SELECT * FROM users WHERE id = ?', [userId])`.

### SQL Injection Guard (Issue #356)

A dedicated SQL Injection Guard (`src/services/sqlInjectionGuard.js`) provides multi-layered protection:

- **Query Firewall**: Blocks dangerous DDL operations (DROP, TRUNCATE, ALTER, etc.)
- **Pattern Detection**: Identifies 10+ categories of SQL injection patterns (UNION-based, stacked, blind, time-based, etc.)
- **Complexity Analysis**: Scores queries and blocks overly complex constructions
- **Anomaly Detection**: Monitors query patterns for unusual activity (brute force, complexity spikes)
- **Audit Logging**: Records all queries for security monitoring

See [SQL Injection Prevention Guide](./SQL_INJECTION_PREVENTION.md) for full documentation.

## 2. HTTP Request Sanitization
The `requireSanitization` middleware intercepts all incoming HTTP traffic.
- It deeply traverses `req.body`, `req.query`, and `req.params`.
- Strips `__proto__` and `constructor` to prevent **Prototype Pollution**.
- HTML-shaped strings go through DOMPurify (`sanitizeHtml`) and are stored as allowlisted HTML.
- Plain-text strings go through `sanitizeString`, which normalizes to NFC, strips control and bidi-override characters (tab, LF and CR are kept) and enforces a maximum length (default 10,000 code points). The text is then **stored raw**. It is not HTML-escaped (issue #1256, see below).

### Plain text: store raw, encode on output (issue #1256)

Until #1256 this middleware ran `validator.escape()` on every plain-text string before it was stored. That corrupted data:

- `Smith & Sons` was stored as `Smith &amp; Sons`, and became `Smith &amp;amp; Sons` when the value was displayed in a form and saved again.
- URLs gained `&#x2F;`.
- Search queries containing `&` stopped matching.

Escaping is an output concern, and the correct encoding depends on where the text is written. Use the helpers in `backend/src/utils/outputEncoding.js`:

| Output context | What to do |
| --- | --- |
| JSON API response | Nothing. `JSON.stringify` is the encoder, and React escapes text when rendering. |
| HTML built on the server | `encodeHtml(value)` |
| CSV / spreadsheet export | `encodeCsvField(value)`: RFC 4180 quoting plus a guard against `=`/`+`/`-`/`@` formula injection |
| Handlebars email templates | `{{value}}`, which escapes. Never use `{{{value}}}` for user data. |

Use `sanitizationService.validatePlainText(value, { maxLength, allowNewlines, allowEmpty })` when a request should be rejected instead of silently cleaned.

**Migrating existing data.** Values stored before #1256 still contain entities. Repair them with:

```bash
cd backend
node scripts/backfill-unescape-plain-text.js                        # dry run: lists what would change
node scripts/backfill-unescape-plain-text.js --apply                # writes; backs up each JSON store first
node scripts/backfill-unescape-plain-text.js --apply --table webhooks:url,description
```

The script decodes only the entities `validator.escape` produced, including double encoding. It never touches strings that contain a literal `<` or `>` (DOMPurify rich text) or keys passed with `--skip-key` (default `bio`). Pass `--max-passes 1` to decode only one level, if users may legitimately have typed entity text such as `&amp;`. Database columns are migrated only when named with `--table`.

## 3. WebSocket & Non-HTTP Vectors
For WebSocket events, use the `sanitizationService.sanitizePayload(message, 'websocket')` directly within the event listeners before processing the payload.

## 4. Injection Detection & Audit Logging
The `SanitizationService` includes a `detectInjection` heuristic function. It evaluates inputs against SQL injection and XSS signatures.

Hardening against ReDoS and false positives (issue #1257):
- **Length is capped first.** Every string is truncated to `maxStringLength` (10,000 characters) before any pattern matching or DOMPurify parsing, so a 1 MB field costs the same as a 10 KB one. `__tests__/sanitizationRedos.test.js` benchmarks 1 MB adversarial inputs.
- **XSS detection uses DOMPurify, not regexes.** A value is flagged only when DOMPurify actually removes a dangerous element (`<script>`, `<iframe>`, `<svg>`...), an `on*` event handler or a `javascript:` / `vbscript:` URL, or when the whole value is a script URL. Prose that mentions `onload=` is not flagged. The old backtracking pattern `<script.*?>.*?<\/script>` was removed.
- **SQL signatures require structure** (`UNION SELECT`, `'; DROP TABLE`, `' OR 1=1`, a quote followed by `--`, `pg_sleep(`) and use bounded quantifiers only. A lone keyword in prose ("please select a plan") is not flagged.
- **NoSQL operator checks were removed.** The backing store is PostgreSQL behind parameterised Knex queries, where `$gt`, `$ne`, `$where` and `$regex` are inert data. Flagging them rejected legitimate values in strict mode.
- **The HTML check is linear.** It is `<[a-z/!][^<>]*>`, replacing `<[a-z/][^>]*>`, which was quadratic on input like `<a<a<a...`.


- **Performance Monitoring:** The service tracks execution time per payload. Payloads taking >50ms trigger a performance audit warning.
- **ML Foundation:** The heuristic flags currently output boolean risks. This structured logging acts as the labeled dataset foundation for future Machine Learning-based injection anomaly detection.

## 5. Strict Mode
By setting `STRICT_SANITIZATION=true` in `.env`, the middleware will automatically reject (HTTP 400) any payload that matches a heuristic injection signature, rather than only logging it.
