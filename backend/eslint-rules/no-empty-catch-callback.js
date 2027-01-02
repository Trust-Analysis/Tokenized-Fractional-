// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * eslint-rules/no-empty-catch-callback.js (issue #1261)
 *
 * Disallows promise rejection handlers that silently discard the error:
 *
 *   p.catch(() => {});            p.catch(function () {});
 *   p.catch(() => undefined);     p.catch(() => null);
 *   p.then(ok, () => {});
 *
 * Report the failure instead (src/utils/backgroundTask.js), or, when silence
 * is genuinely correct, say why with a comment inside the handler body:
 *
 *   p.catch(() => {
 *     // handled by load() callers
 *   });
 *
 * This mirrors core `no-empty`, which likewise accepts a block that contains
 * only a comment.
 *
 * Loaded with `eslint --rulesdir eslint-rules` (see package.json lint scripts).
 * This file is CommonJS because --rulesdir loads rules with require().
 */

'use strict';

function isFunction(node) {
  return node && (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression');
}

function propertyName(member) {
  if (member.type !== 'MemberExpression') return null;
  if (!member.computed && member.property.type === 'Identifier') return member.property.name;
  if (member.computed && member.property.type === 'Literal') return String(member.property.value);
  return null;
}

/** `undefined`, `null`, `void <anything>` */
function isNoopExpression(node) {
  if (!node) return false;
  if (node.type === 'Identifier' && node.name === 'undefined') return true;
  if (node.type === 'Literal' && node.value === null) return true;
  return node.type === 'UnaryExpression' && node.operator === 'void';
}

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow empty or no-op promise rejection handlers (.catch(() => {}))',
      recommended: true,
    },
    schema: [],
    messages: {
      emptyCatch:
        'Empty rejection handler silently discards errors. Log/report the failure '
        + '(see src/utils/backgroundTask.js) or explain the silence in a comment inside the handler.',
    },
  },

  create(context) {
    const sourceCode = context.sourceCode ?? context.getSourceCode();

    function isSilentHandler(fn) {
      if (!isFunction(fn)) return false;
      if (fn.body.type === 'BlockStatement') {
        return fn.body.body.length === 0 && sourceCode.getCommentsInside(fn.body).length === 0;
      }
      return isNoopExpression(fn.body);
    }

    return {
      CallExpression(node) {
        const name = propertyName(node.callee);
        let handler = null;
        if (name === 'catch') [handler] = node.arguments;
        else if (name === 'then' && node.arguments.length >= 2) [, handler] = node.arguments;

        if (handler && isSilentHandler(handler)) {
          context.report({ node: handler, messageId: 'emptyCatch' });
        }
      },
    };
  },
};
