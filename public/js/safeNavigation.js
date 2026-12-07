(function (root, factory) {
  'use strict';

  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AAUForumSafeNavigation = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Reject raw and percent-encoded forms of controls, whitespace, and backslashes.
  const FORBIDDEN_RAW_CHARS = /[\s\u0000-\u001f\u007f-\u009f]/;
  const FORBIDDEN_PERCENT_ESCAPE = /%(?:0[0-9a-f]|1[0-9a-f]|5c|7f|20|a0)/i;
  const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

  function safeLocalUrl(value) {
    if (value === '#') return '#';
    if (typeof value !== 'string') return null;
    if (value.length === 0 || value !== value.trim()) return null;
    if (!value.startsWith('/')) return null;
    if (value.startsWith('//')) return null;
    if (value.includes('\\')) return null;
    if (FORBIDDEN_RAW_CHARS.test(value)) return null;
    if (FORBIDDEN_PERCENT_ESCAPE.test(value)) return null;
    return value;
  }

  function safeImageUrl(value) {
    const safe = safeLocalUrl(value);
    return safe === null || safe === '#' ? null : safe;
  }

  function safeProfileHref(userId) {
    let id = '';
    if (typeof userId === 'string') id = userId;
    else if (userId && typeof userId.toString === 'function') {
      try { id = userId.toString(); } catch { id = ''; }
    }
    if (!OBJECT_ID_PATTERN.test(id)) return '#';
    return `/profile/${id}`;
  }

  return { safeLocalUrl, safeImageUrl, safeProfileHref };
});
