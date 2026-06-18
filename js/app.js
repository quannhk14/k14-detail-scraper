/**
 * ============================================================
 * K14 News Detail Content Reorder – app.js
 * Session 1.1: Core Crawl Engine & Data Isolation
 * ============================================================
 *
 * ARCHITECTURE: Data-UI Separation
 * ---------------------------------
 * Each block is stored as a plain JSON object with:
 *   - rawSource     : Absolute, unmodified .outerHTML string
 *   - textPreview   : Decoded inner text for UI mask display
 *   - imagePreviewSrc / videoPreviewThumb : Lightweight URLs
 *
 * The canvas NEVER renders the heavy raw HTML.
 * It only renders clean, lightweight "UI Mask" proxy cards.
 *
 * Plugin: k14-detail-scraper
 * Activates when URL contains "kenh14.vn"
 * Targets: h1.kbwc-title, div.detail-content
 * ============================================================
 */

'use strict';

// ============================================================
// SECTION 1: CONSTANTS & STATE
// ============================================================

/** Kenh14 scraper plugin config (from plugin.json + Kenh14ScraperSkill.md) */
const K14_PLUGIN = {
  domains:              ['kenh14.vn'],
  titleSelector:        'h1.kbwc-title',
  bodySelector:         'div.detail-content',
  // Type C: Video (div wrapper)
  videoSelector:        'div.VCSortableInPreviewMode[type="VideoStream"]',
  // Type D: Photo (figure wrapper)
  photoSelector:        'figure.VCSortableInPreviewMode[type="Photo"]',
  // Type E: Highlight content (div wrapper)
  highlightSelector:    'div.VCSortableInPreviewMode[type="content"]',
  headingTags:          ['h1', 'h2', 'h3', 'h4'],
  paragraphTag:         'p',
  // Caption selectors for media blocks
  photoCaptionSelectors: ['.PhotoCMS_Caption p', 'figcaption'],
  videoCaptionSelectors: ['.VideoCMS_Caption', '.VideoCMS_Caption p'],
};

/** Session storage key for recent history */
const STORAGE_KEY_RECENT = 'k14_recent_sessions';
const MAX_RECENT = 10;

/** Global application state */
const State = {
  /** Current session blocks: array of block objects (live, reorderable) */
  blocks: [],

  /**
   * masterBlocks: Frozen snapshot of the original crawl order.
   * Set once after a successful scrape; never mutated by reordering.
   * Used by Reset to restore pristine index order without a network request.
   */
  masterBlocks: [],

  /** Page title decoded */
  pageTitle: '',

  /** Current article URL */
  currentUrl: '',

  /** History stack for undo/redo (arrays of block-id-ordered arrays) */
  undoStack: [],
  redoStack: [],

  /** Recent sessions: [{url, title, timestamp}] */
  recentSessions: [],

  // ── Session 1.2: Multi-Selection & Sort ──────────────────────
  /** Set of currently selected block IDs */
  selectedBlockIds: new Set(),

  /**
   * Index of the last directly-clicked block in State.blocks[]
   * Used as the anchor for Shift-Click range selection.
   */
  lastAnchorIndex: -1,

  /**
   * Toggle direction for the index-based Sort button.
   * true  = Ascending  (lowest original index first)
   * false = Descending (highest original index first)
   */
  sortAscending: false,
  /** Unique Device ID from FingerprintJS */
  currentDeviceId: '',
};

/** Global variable for Device ID */
let currentDeviceId = '';

/** Global variable for the compiled HTML code payload */
let pristineCompiledHTML = '';

// ============================================================
// SECTION 2: UTILITY FUNCTIONS
// ============================================================

/**
 * Decode HTML entities to proper UTF-8 characters.
 * Uses a textarea sandbox to leverage the browser's native parser.
 * Critical for Vietnamese text (e.g. V&agrave;o l&uacute;c → Vào lúc).
 *
 * @param {string} encodedStr - Raw string potentially containing HTML entities
 * @returns {string} Decoded UTF-8 string
 */
function decodeHtmlEntities(encodedStr) {
  if (!encodedStr) return '';
  const sandbox = document.createElement('textarea');
  sandbox.innerHTML = encodedStr;
  return sandbox.value;
}

/**
 * Generate a unique block ID based on index.
 * @param {number} index - 1-based block index
 * @returns {string}
 */
function makeBlockId(index) {
  return `block-${index}`;
}

/**
 * Determine if a URL targets kenh14.vn.
 * @param {string} url
 * @returns {boolean}
 */
function isKenh14Url(url) {
  try {
    const hostname = new URL(url).hostname;
    return K14_PLUGIN.domains.some(domain => hostname.includes(domain));
  } catch {
    return false;
  }
}

/**
 * Escape HTML for safe display inside <pre>.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Load recent sessions from localStorage.
 * @returns {Array}
 */
function loadRecentSessions() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY_RECENT) || '[]');
  } catch {
    return [];
  }
}

/**
 * Save recent sessions to localStorage.
 * @param {Array} sessions
 */
function saveRecentSessions(sessions) {
  try {
    localStorage.setItem(STORAGE_KEY_RECENT, JSON.stringify(sessions));
  } catch {
    // Silent fail (storage full etc.)
  }
}

/**
 * Add a session entry to recent list, deduplicating by URL.
 * @param {string} url
 * @param {string} title
 */
function addToRecentSessions(url, title) {
  let sessions = loadRecentSessions();
  sessions = sessions.filter(s => s.url !== url);
  sessions.unshift({ url, title, timestamp: Date.now() });
  // Cap at MAX_RECENT
  sessions = sessions.slice(0, MAX_RECENT);
  saveRecentSessions(sessions);
  State.recentSessions = sessions;
  renderRecentSessions();
}

// ============================================================
// SECTION 1.5: INDEXEDDB ENGINE  (Dexie.js)
// ============================================================

/**
 * Load FingerprintJS dynamically from CDN (with CDN fallback pipeline)
 */
function loadFingerprintJS() {
  const cdns = [
    'https://cdn.jsdelivr.net/npm/@fingerprintjs/fingerprintjs@4/dist/fp.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/fingerprintjs/4.5.1/fp.min.js',
    'https://openfpcdn.com/fingerprintjs/v4'
  ];

  return new Promise((resolve, reject) => {
    if (window.FingerprintJS) {
      resolve(window.FingerprintJS);
      return;
    }

    let index = 0;

    function tryNext() {
      if (index >= cdns.length) {
        reject(new Error('Không thể tải FingerprintJS từ tất cả CDN'));
        return;
      }

      const src = cdns[index++];
      console.info(`[Fingerprint] Thử tải FingerprintJS từ: ${src}`);

      const script = document.createElement('script');
      script.src = src;
      script.onload = () => {
        if (window.FingerprintJS) {
          resolve(window.FingerprintJS);
        } else {
          tryNext();
        }
      };
      script.onerror = () => {
        console.warn(`[Fingerprint] Lỗi tải FingerprintJS từ: ${src}`);
        tryNext();
      };
      document.head.appendChild(script);
    }

    tryNext();
  });
}

/**
 * K14DB – Dexie-backed IndexedDB with two stores:
 *   sessions  – persists each session's block order by URL
 *   logs      – append-only log of milestone events isolated by deviceId
 *
 * Dexie is loaded via CDN before app.js; we guard with a typeof
 * check so the rest of the app degrades gracefully if offline.
 */
const K14DB = (() => {
  if (typeof Dexie === 'undefined') {
    console.warn('[K14DB] Dexie not loaded – IndexedDB sync disabled.');
    // Return a no-op stub so call sites never throw
    return {
      saveSessionOrder: async () => {},
      logAction:        async () => {},
      getActionLog:     async () => [],
    };
  }

  const db = new Dexie('K14NewsStudio');
  db.version(2).stores({
    sessions:  'url, updatedAt, blockIds',
    logs:      '++id, deviceId, url, action, time',
  });

  return {
    /**
     * Persist the current block order for a session URL.
     * @param {string}   url
     * @param {string[]} blockIds - ordered array of block IDs
     */
    async saveSessionOrder(url, blockIds) {
      try {
        await db.sessions.put({ url, blockIds, updatedAt: Date.now() });
      } catch (err) {
        console.error('[K14DB] saveSessionOrder failed:', err);
      }
    },

    /**
     * Append a human-readable milestone to the action log.
     * @param {string} action - Description string
     * @param {string} [url]  - Optional source URL
     */
    async logAction(action, url = '') {
      try {
        await db.logs.add({
          deviceId: currentDeviceId || '',
          url,
          action,
          time: Date.now()
        });
        renderActionLog(); // refresh sidebar feed
      } catch (err) {
        console.error('[K14DB] logAction failed:', err);
      }
    },

    /**
     * Retrieve recent log entries, newest first, filtered by deviceId.
     * @param {number} [limit=30]
     * @returns {Promise<Array>}
     */
    async getActionLog(limit = 30) {
      try {
        if (!currentDeviceId) {
          // If deviceId is not yet loaded, return empty list (will re-render after init)
          return [];
        }
        return await db.logs
          .where('deviceId')
          .equals(currentDeviceId)
          .reverse()
          .limit(limit)
          .toArray();
      } catch (err) {
        console.error('[K14DB] getActionLog failed:', err);
        return [];
      }
    },
  };
})();

/**
 * Render the action log feed in the sidebar.
 * Looks for an element with id="action-log-list"; if not present in
 * the current HTML, the call is a safe no-op so no existing layout breaks.
 */
async function renderActionLog() {
  const container = document.getElementById('action-log-list');
  if (!container) return;

  const entries = await K14DB.getActionLog(30);
  container.innerHTML = '';

  if (!entries.length) {
    container.innerHTML = '<li style="color:#aaa;font-size:12px;padding:4px 0">Chưa có hành động nào</li>';
    return;
  }

  entries.forEach(entry => {
    const li = document.createElement('li');
    li.className = 'log-item';
    const time = new Date(entry.time).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    li.innerHTML = `<span class="log-item__time">${time}</span><span class="log-item__action">${escapeHtml(entry.action)}</span>`;
    container.appendChild(li);
  });
}

// ============================================================
// SECTION 3: K14 SCRAPER ENGINE
// ============================================================

/**
 * Proxy pipeline configuration.
 *
 * Two proxies are tried in order to resolve Access-Control-Allow-Origin
 * blocking when the tool is served from localhost or a file:// origin.
 *
 * PRIMARY  – corsproxy.io
 *   Endpoint : https://corsproxy.io/?url=<encoded>
 *   Response : plain text  → consumed with .text()
 *   Advantage: Fast, no JSON wrapping overhead, direct HTML string.
 *
 * FALLBACK – allorigins.win
 *   Endpoint : https://api.allorigins.win/get?url=<encoded>
 *   Response : JSON stream  → consumed with .json(), then .contents field
 *   Advantage: More reliable behind aggressive firewalls; different CDN.
 *
 * If both fail, a descriptive error is thrown to the UI.
 */
const PROXY_PIPELINE = [
  {
    name: 'corsproxy.io',
    buildUrl: (target) => `https://corsproxy.io/?url=${encodeURIComponent(target)}`,
    /**
     * Extract raw HTML from the fetch Response using plain .text().
     * @param {Response} response
     * @returns {Promise<string>}
     */
    async extract(response) {
      const text = await response.text();
      if (!text || !text.trim().startsWith('<')) {
        throw new Error('corsproxy.io trả về nội dung không hợp lệ.');
      }
      return text;
    },
  },
  {
    name: 'allorigins.win',
    buildUrl: (target) => `https://api.allorigins.win/get?url=${encodeURIComponent(target)}`,
    /**
     * Extract raw HTML from the JSON stream response via data.contents.
     * @param {Response} response
     * @returns {Promise<string>}
     */
    async extract(response) {
      const data = await response.json();
      const html = data && data.contents;
      if (!html) {
        throw new Error('allorigins.win: trường contents trống hoặc không tồn tại.');
      }
      return html;
    },
  },
];

/**
 * Main scraper entry point.
 * Activates the k14-detail-scraper pipeline for kenh14.vn URLs.
 *
 * Iterates PROXY_PIPELINE in order. On the first proxy that returns
 * a valid HTML string, parsing and extraction proceed immediately.
 * The next proxy is only attempted if the previous one throws or
 * returns a non-OK HTTP status.
 *
 * @param {string} url - The kenh14.vn article URL
 * @returns {Promise<{pageTitle: string, blocks: Array}>}
 */
async function runK14Scraper(url) {
  const errors = [];

  for (const proxy of PROXY_PIPELINE) {
    const proxyUrl = proxy.buildUrl(url);
    console.info(`[K14 Scraper] Thử proxy: ${proxy.name} → ${proxyUrl}`);

    let response;
    try {
      response = await fetch(proxyUrl);
    } catch (networkErr) {
      // Network-level failure (DNS, connection refused, etc.)
      const msg = `${proxy.name}: Lỗi mạng – ${networkErr.message}`;
      console.warn(`[K14 Scraper] ${msg}`);
      errors.push(msg);
      continue; // try next proxy
    }

    if (!response.ok) {
      const msg = `${proxy.name}: HTTP ${response.status} ${response.statusText}`;
      console.warn(`[K14 Scraper] ${msg}`);
      errors.push(msg);
      continue; // try next proxy
    }

    let rawHtml;
    try {
      rawHtml = await proxy.extract(response);
    } catch (extractErr) {
      const msg = `${proxy.name}: Lỗi phân tích phản hồi – ${extractErr.message}`;
      console.warn(`[K14 Scraper] ${msg}`);
      errors.push(msg);
      continue; // try next proxy
    }

    // ✅ Success – parse the raw HTML into a virtual DOM and extract blocks
    console.info(`[K14 Scraper] Thành công với proxy: ${proxy.name}`);
    const parser = new DOMParser();
    const doc = parser.parseFromString(rawHtml, 'text/html');
    return extractK14Blocks(doc, url);
  }

  // All proxies exhausted
  throw new Error(
    `Không thể tải bài viết. Tất cả proxy đều thất bại:\n` +
    errors.map((e, i) => `  ${i + 1}. ${e}`).join('\n')
  );
}

/**
 * K14 Extraction Pipeline (per k14-detail-scraper.md spec):
 *
 * Step 1: Extract page title from h1.kbwc-title
 * Step 2: Locate body container div.detail-content
 * Step 3: Iterate child elements, classify by type, build block objects
 *
 * Type mapping:
 *   A – Heading:    h1, h2, h3, h4
 *   B – Paragraph:  p
 *   C – Video:      div.VCSortableInPreviewMode[type="VideoStream"]
 *   D – Photo:      figure.VCSortableInPreviewMode[type="Photo"]
 *
 * @param {Document} doc - Parsed virtual DOM
 * @param {string}   url - Source URL (for error context)
 * @returns {{pageTitle: string, blocks: Array}}
 */
function extractK14Blocks(doc, url) {
  // --- Step 1: Title ---
  const titleEl = doc.querySelector(K14_PLUGIN.titleSelector);
  const pageTitle = titleEl
    ? decodeHtmlEntities(titleEl.textContent.trim())
    : decodeHtmlEntities(doc.title || 'Bài viết không có tiêu đề');

  // --- Step 2: Body Container ---
  const bodyContainer = doc.querySelector(K14_PLUGIN.bodySelector);
  if (!bodyContainer) {
    throw new Error(
      `Không tìm thấy vùng nội dung (${K14_PLUGIN.bodySelector}). ` +
      `Đây có thể không phải bài viết dạng detail của Kenh14.`
    );
  }

  // --- Step 3: Element Fragmentation ---
  const blocks = [];
  let index = 1;

  // Iterate direct children of div.detail-content
  const children = Array.from(bodyContainer.children);

  for (const el of children) {
    const tagName = el.tagName.toLowerCase();
    const block = classifyElement(el, tagName, index);
    if (block) {
      blocks.push(block);
      index++;
    }
  }

  return { pageTitle, blocks };
}

/**
 * Classify a DOM element into the correct block type and
 * extract both raw storage data and lightweight UI mask data.
 *
 * @param {Element} el
 * @param {string}  tagName
 * @param {number}  index
 * @returns {Object|null} Block object or null if element should be skipped
 */
function classifyElement(el, tagName, index) {
  const id = makeBlockId(index);
  const isVCBlock = el.classList.contains('VCSortableInPreviewMode');
  const vcType = el.getAttribute('type');

  // ---- Type E: Highlight Content Block ----
  // Must be checked first among div-type VCBlocks to avoid collision
  if (tagName === 'div' && isVCBlock && vcType === 'content') {
    return buildHighlightContentBlock(el, id);
  }

  // ---- Type C: Video Block (div wrapper) ----
  if (tagName === 'div' && isVCBlock && vcType === 'VideoStream') {
    return buildVideoBlock(el, id);
  }

  // ---- Type D: Photo Block (figure wrapper) ----
  if (tagName === 'figure' && isVCBlock && vcType === 'Photo') {
    return buildPhotoBlock(el, id);
  }

  // ---- Type A: Heading ----
  if (K14_PLUGIN.headingTags.includes(tagName)) {
    return buildHeadingBlock(el, tagName, id);
  }

  // ---- Type B: Paragraph ----
  if (tagName === K14_PLUGIN.paragraphTag) {
    return buildParagraphBlock(el, id);
  }

  // Skip unknown/decorative elements (script, style, ins, etc.)
  return null;
}

/**
 * Build a HEADING block (Type A).
 * Schema per k14-detail-scraper.md:
 *   { id, type, tag, rawSource, textPreview }
 */
function buildHeadingBlock(el, tagName, id) {
  return {
    id,
    type:        'heading',
    tag:         tagName,
    rawSource:   el.outerHTML,                              // Absolute, unmodified
    textPreview: decodeHtmlEntities(el.textContent.trim()), // Decoded UTF-8 for UI
  };
}

/**
 * Build a PARAGRAPH block (Type B).
 * Schema: { id, type, tag, rawSource, textPreview }
 */
function buildParagraphBlock(el, id) {
  return {
    id,
    type:        'paragraph',
    tag:         'p',
    rawSource:   el.outerHTML,
    textPreview: decodeHtmlEntities(el.textContent.trim()),
  };
}

/**
 * Build a VIDEO block (Type C).
 * Extracts cover image from data-thumb attribute.
 * Also extracts caption text from .VideoCMS_Caption for the UI mask.
 * Schema: { id, type, tag, rawSource, videoPreviewThumb, videoCaption }
 *
 * IMPORTANT: rawSource is captured before any DOM queries — it is always
 * the absolute, unmodified .outerHTML of the element, intact for export.
 */
function buildVideoBlock(el, id) {
  // Snapshot rawSource first — guarantees no DOM mutation can corrupt it
  const rawSource         = el.outerHTML;
  const videoPreviewThumb = el.getAttribute('data-thumb') || '';

  // Extract caption text using the configured selector cascade
  let videoCaption = '';
  for (const sel of K14_PLUGIN.videoCaptionSelectors) {
    const captionEl = el.querySelector(sel);
    if (captionEl && captionEl.textContent.trim()) {
      videoCaption = decodeHtmlEntities(captionEl.textContent.trim());
      break;
    }
  }

  return {
    id,
    type:              'video',
    tag:               'div',
    rawSource,          // Absolute, unmodified
    videoPreviewThumb,
    videoCaption,
  };
}

/**
 * Build a PHOTO block (Type D).
 * Extracts high-res image URL from <img data-original> or <img src>.
 * Also extracts caption from .PhotoCMS_Caption p or figcaption.
 * Schema: { id, type, tag, rawSource, imagePreviewSrc, imageCaption }
 *
 * IMPORTANT: rawSource is the absolute, unmodified .outerHTML — untouched.
 */
function buildPhotoBlock(el, id) {
  const rawSource = el.outerHTML;
  const img       = el.querySelector('img');
  let imagePreviewSrc = '';

  if (img) {
    // Prefer data-original (lazy-loaded high-res), fallback to src
    imagePreviewSrc =
      img.getAttribute('data-original') ||
      img.getAttribute('data-src') ||
      img.getAttribute('src') ||
      '';
  }

  // Extract caption text using the configured selector cascade
  let imageCaption = '';
  for (const sel of K14_PLUGIN.photoCaptionSelectors) {
    const captionEl = el.querySelector(sel);
    if (captionEl && captionEl.textContent.trim()) {
      imageCaption = decodeHtmlEntities(captionEl.textContent.trim());
      break;
    }
  }

  return {
    id,
    type:            'photo',
    tag:             'figure',
    rawSource,       // Absolute, unmodified
    imagePreviewSrc,
    imageCaption,
  };
}

/**
 * Build a HIGHLIGHT CONTENT block (Type E).
 * Target: div.VCSortableInPreviewMode[type="content"]
 *
 * - rawSource   : Absolute, unmodified .outerHTML
 * - htmlPreview : Decoded .innerHTML text (entities → UTF-8 Vietnamese)
 *
 * Schema: { id, type, tag, rawSource, htmlPreview }
 */
function buildHighlightContentBlock(el, id) {
  const rawSource   = el.outerHTML;
  // Decode the innerHTML text through the textarea sandbox to resolve
  // Vietnamese entity encoding (e.g. &agrave; → à)
  const htmlPreview = decodeHtmlEntities(el.innerHTML);

  return {
    id,
    type:        'highlight_content',
    tag:         'div',
    rawSource,   // Absolute, unmodified
    htmlPreview,
  };
}

// ============================================================
// SECTION 4: UI MASK RENDERER
// ============================================================

/**
 * Render the UI Mask canvas.
 * Maps each block in State.blocks to a lightweight proxy DOM element.
 * NEVER renders rawSource into the live DOM.
 *
 * @param {Array} blocks - Array of block objects
 */
function renderBlockList(blocks) {
  const list = document.getElementById('block-list');
  list.innerHTML = '';

  const fragment = document.createDocumentFragment();

  blocks.forEach(block => {
    const li = document.createElement('li');
    li.dataset.id = block.id;

    switch (block.type) {
      case 'heading':
        li.innerHTML = renderHeadingMask(block);
        break;
      case 'paragraph':
        li.innerHTML = renderParagraphMask(block);
        break;
      case 'photo':
        li.innerHTML = renderPhotoMask(block);
        break;
      case 'video':
        li.innerHTML = renderVideoMask(block);
        break;
      case 'highlight_content':
        li.innerHTML = renderHighlightContentMask(block);
        break;
      default:
        return; // skip unknown
    }

    fragment.appendChild(li);
  });

  list.appendChild(fragment);
}

/**
 * Render a Heading block UI Mask.
 * @param {Object} block
 * @returns {string} HTML string
 */
function renderHeadingMask(block) {
  const preview = escapeHtml(block.textPreview || '(Tiêu đề trống)');
  return `
    <div class="scraped-item" type="heading" data-id="${block.id}">
      <div class="scraped-item__drag-handle">
        <svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <circle cx="5" cy="4" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="4" r="1.2" fill="currentColor"/>
          <circle cx="5" cy="8" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="8" r="1.2" fill="currentColor"/>
          <circle cx="5" cy="12" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="12" r="1.2" fill="currentColor"/>
        </svg>
      </div>
      <div class="scraped-item__text-preview">${preview}</div>
    </div>`.trim();
}

/**
 * Render a Paragraph block UI Mask.
 * @param {Object} block
 * @returns {string} HTML string
 */
function renderParagraphMask(block) {
  const preview = escapeHtml(block.textPreview || '(Đoạn văn trống)');
  return `
    <div class="scraped-item" type="paragraph" data-id="${block.id}">
      <div class="scraped-item__drag-handle">
        <svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <circle cx="5" cy="4" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="4" r="1.2" fill="currentColor"/>
          <circle cx="5" cy="8" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="8" r="1.2" fill="currentColor"/>
          <circle cx="5" cy="12" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="12" r="1.2" fill="currentColor"/>
        </svg>
      </div>
      <div class="scraped-item__text-preview">${preview}</div>
    </div>`.trim();
}

/**
 * Render a Photo block UI Mask.
 * @param {Object} block
 * @returns {string} HTML string
 */
function renderPhotoMask(block) {
  const imgSrc     = block.imagePreviewSrc ? escapeHtml(block.imagePreviewSrc) : '';
  const caption    = block.imageCaption    ? escapeHtml(block.imageCaption)    : 'Ảnh';
  const DRAG_DOTS  = `<div class="scraped-item__drag-handle">
          <svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
            <circle cx="5" cy="4" r="1.2" fill="currentColor"/>
            <circle cx="11" cy="4" r="1.2" fill="currentColor"/>
            <circle cx="5" cy="8" r="1.2" fill="currentColor"/>
            <circle cx="11" cy="8" r="1.2" fill="currentColor"/>
            <circle cx="5" cy="12" r="1.2" fill="currentColor"/>
            <circle cx="11" cy="12" r="1.2" fill="currentColor"/>
          </svg>
        </div>`;

  if (imgSrc) {
    return `
      <div class="scraped-item" type="photo" data-id="${block.id}">
        ${DRAG_DOTS}
        <img src="${imgSrc}" class="scraped-item__image" alt="Ảnh minh họa" loading="lazy" />
        <span class="scraped-item__media-label">${caption}</span>
      </div>`.trim();
  } else {
    return `
      <div class="scraped-item" type="photo" data-id="${block.id}">
        ${DRAG_DOTS}
        <span class="scraped-item__media-label">${caption || '[Ảnh – không tải được preview]'}</span>
      </div>`.trim();
  }
}

/**
 * Render a Video block UI Mask.
 * Spec: Extract cover from data-thumb, render inline SVG play icon overlay.
 * @param {Object} block
 * @returns {string} HTML string
 */
function renderVideoMask(block) {
  const thumbSrc = block.videoPreviewThumb ? escapeHtml(block.videoPreviewThumb) : '';
  const caption  = block.videoCaption      ? escapeHtml(block.videoCaption)      : 'Video';

  const thumbHtml = thumbSrc
    ? `<img src="${thumbSrc}" class="scraped-item__image" alt="Video thumbnail" loading="lazy" />`
    : `<div class="scraped-item__image" style="background:#eee;border-radius:4px;"></div>`;

  return `
    <div class="scraped-item scraped-item--video" type="video" data-id="${block.id}">
      <div class="scraped-item__drag-handle">
        <svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <circle cx="5" cy="4" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="4" r="1.2" fill="currentColor"/>
          <circle cx="5" cy="8" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="8" r="1.2" fill="currentColor"/>
          <circle cx="5" cy="12" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="12" r="1.2" fill="currentColor"/>
        </svg>
      </div>
      ${thumbHtml}
      <div class="scraped-item__video-icon">
        <svg viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
          <path d="M8 5.14V18.86a1 1 0 0 0 1.514.857l11-6.857a1 1 0 0 0 0-1.714l-11-6.857A1 1 0 0 0 8 5.14Z"/>
        </svg>
      </div>
      <span class="scraped-item__media-label">${caption}</span>
    </div>`.trim();
}

/**
 * Render a Highlight Content block UI Mask (Type E).
 * Target: div.VCSortableInPreviewMode[type="content"]
 *
 * Displays the decoded innerHTML as preview text inside a highlighted card.
 * rawSource is NEVER rendered here — only the decoded text preview is used.
 *
 * @param {Object} block - Block with htmlPreview property
 * @returns {string} HTML string
 */
function renderHighlightContentMask(block) {
  // Strip all HTML tags from the decoded innerHTML to get plain text preview
  const tmp = document.createElement('div');
  tmp.innerHTML = block.htmlPreview || '';
  const plainText = escapeHtml(tmp.textContent.trim() || '(Nội dung trống)');

  return `
    <div class="scraped-item scraped-item--highlight" type="highlight_content" data-id="${block.id}">
      <div class="scraped-item__drag-handle">
        <svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
          <circle cx="5" cy="4" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="4" r="1.2" fill="currentColor"/>
          <circle cx="5" cy="8" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="8" r="1.2" fill="currentColor"/>
          <circle cx="5" cy="12" r="1.2" fill="currentColor"/>
          <circle cx="11" cy="12" r="1.2" fill="currentColor"/>
        </svg>
      </div>
      <div class="scraped-item__highlight-preview">${plainText}</div>
    </div>`.trim();
}

// ============================================================
// SECTION 5: OUTPUT GENERATOR
// ============================================================

/**
 * Reconstruct the final HTML output from the current block order.
 * Joins rawSource values (fully unmodified) in the current display order.
 *
 * @returns {string} Concatenated rawSource HTML of all blocks in order
 */
function buildOutputHtml() {
  return State.blocks.map(block => block.rawSource).join('\n');
}

// ============================================================
// SECTION 6: VIEW MANAGER
// ============================================================

const Views = {
  WELCOME: 'view-welcome',
  LOADING: 'view-loading',
  FINDER:  'view-finder',
  ERROR:   'view-error',
};

/**
 * Show a specific view, hide all others.
 * @param {string} viewId
 */
function showView(viewId) {
  Object.values(Views).forEach(id => {
    const el = document.getElementById(id);
    if (el) el.hidden = (id !== viewId);
  });
}

// ============================================================
// SECTION 7: ACTION BAR STATE MANAGEMENT
// ============================================================

/**
 * Update enabled/disabled state of action bar buttons
 * based on current application state.
 */
function syncActionBarState() {
  const hasBlocks     = State.blocks.length > 0;
  const hasUrl        = Boolean(State.currentUrl);
  const canUndo       = State.undoStack.length > 0;
  const canRedo       = State.redoStack.length > 0;
  const multiSelected = State.selectedBlockIds.size >= 2;

  // Sort is ONLY enabled when 2+ blocks are selected (Session 1.2 spec)
  setButtonState('btn-sort',   multiSelected);
  setButtonState('btn-undo',   canUndo);
  setButtonState('btn-redo',   canRedo);
  setButtonState('btn-reset',  hasBlocks);
  setButtonState('btn-fetch',  hasUrl);
  setButtonState('btn-source', hasBlocks);

  // Reflect sort direction on the Sort button label
  const btnSort = document.getElementById('btn-sort');
  if (btnSort) {
    const span = btnSort.querySelector('span');
    if (span) span.textContent = State.sortAscending ? 'Sort ↑' : 'Sort ↓';
  }
}

/**
 * @param {string}  id      - Button element ID
 * @param {boolean} enabled
 */
function setButtonState(id, enabled) {
  const btn = document.getElementById(id);
  if (!btn) return;
  btn.disabled = !enabled;
}

// ============================================================
// SECTION 8: HISTORY (UNDO/REDO)
// ============================================================

/**
 * Push a snapshot of the current block order onto the undo stack.
 * Clears the redo stack on any new action.
 */
function pushHistory() {
  State.undoStack.push(State.blocks.map(b => b.id));
  State.redoStack = [];
  syncActionBarState();
}

/**
 * Undo last block reorder operation.
 */
function handleUndo() {
  if (!State.undoStack.length) return;
  State.redoStack.push(State.blocks.map(b => b.id));
  const prevOrder = State.undoStack.pop();
  applyBlockOrder(prevOrder);
  syncActionBarState();
}

/**
 * Redo last undone operation.
 */
function handleRedo() {
  if (!State.redoStack.length) return;
  State.undoStack.push(State.blocks.map(b => b.id));
  const nextOrder = State.redoStack.pop();
  applyBlockOrder(nextOrder);
  syncActionBarState();
}

/**
 * Re-order State.blocks according to an array of block IDs,
 * then re-render the list.
 * @param {string[]} orderedIds
 */
function applyBlockOrder(orderedIds) {
  const blockMap = Object.fromEntries(State.blocks.map(b => [b.id, b]));
  State.blocks = orderedIds.map(id => blockMap[id]).filter(Boolean);
  renderBlockList(State.blocks);
}

// ============================================================
// SECTION 9: DRAG-AND-DROP — SortableJS MultiDrag
// ============================================================

/** Reference to the active Sortable instance (re-created on each crawl) */
let _sortableInstance = null;

/**
 * Initialise SortableJS with the MultiDrag plugin on the block list.
 * Must be called AFTER renderBlockList() has populated the <ul>.
 *
 * SortableJS MultiDrag lets users drag multiple selected items as one unit.
 * The selectedClass must match the CSS class applied by our selection engine.
 */
function attachDragHandlers() {
  const list = document.getElementById('block-list');

  // Register MultiDrag plugin once (idempotent)
  if (typeof Sortable !== 'undefined' && Sortable.mount) {
    try { Sortable.mount(new MultiDrag()); } catch { /* already mounted */ }
  }

  // Destroy previous instance if any (guard for re-crawl)
  if (_sortableInstance) {
    try { _sortableInstance.destroy(); } catch { /* ok */ }
    _sortableInstance = null;
  }

  if (typeof Sortable === 'undefined') {
    console.warn('[DnD] SortableJS not loaded – drag-and-drop disabled.');
    return;
  }

  _sortableInstance = Sortable.create(list, {
    multiDrag:     true,
    selectedClass: 'scraped-item--selected', // must match SCSS + selection engine
    animation:     150,
    ghostClass:    'scraped-item--drag-ghost',
    chosenClass:   'scraped-item--chosen',

    /**
     * onEnd fires after a drop (single OR multi).
     * Read the current DOM order from <li data-id>, rebuild State.blocks[]
     * in that order, push to undo history, and persist to IndexedDB.
     */
    onEnd(evt) {
      // Flush the broken state container at the beginning of onEnd
      list.querySelectorAll('li[data-id]').forEach(li => {
        if (State.selectedBlockIds.has(li.dataset.id)) {
          Sortable.utils.deselect(li);
        }
      });

      // Snapshot pre-move order for undo
      pushHistory();

      // Re-derive block order from DOM
      const newOrder = Array.from(
        list.querySelectorAll('li[data-id]')
      ).map(li => li.dataset.id);

      const blockMap = Object.fromEntries(State.blocks.map(b => [b.id, b]));
      State.blocks = newOrder.map(id => blockMap[id]).filter(Boolean);
      State.masterBlocks = [...State.blocks]; // Keep masterBlocks synchronized

      // Re-render
      renderBlockList(State.blocks);

      // Re-register core selection via SortableJS native utilities
      list.querySelectorAll('li[data-id]').forEach(li => {
        const selected = State.selectedBlockIds.has(li.dataset.id);
        if (selected) {
          Sortable.utils.select(li);
        }
        // Also sync the inner card div so SCSS can style the border/background
        const card = li.querySelector('.scraped-item');
        if (card) {
          card.classList.toggle('scraped-item--selected', selected);
        }
      });
      syncActionBarState();

      // Persist to IndexedDB + log
      const ids = State.blocks.map(b => b.id);
      K14DB.saveSessionOrder(State.currentUrl, ids);
      K14DB.logAction(
        `Kéo thả: cập nhật thứ tự ${State.blocks.length} block`,
        State.currentUrl
      );
    },
  });
}

// ============================================================
// SECTION 9.5: MULTI-SELECTION ENGINE
// ============================================================

/**
 * Apply or remove the `scraped-item--selected` CSS class on every rendered
 * <li> based on State.selectedBlockIds, then sync the action bar.
 */
function syncSelectionClasses() {
  const list = document.getElementById('block-list');
  if (!list) return;
  list.querySelectorAll('li[data-id]').forEach(li => {
    const selected = State.selectedBlockIds.has(li.dataset.id);
    li.classList.toggle('scraped-item--selected', selected);
    // Also mark the inner card div so SCSS can style the border/background
    const card = li.querySelector('.scraped-item');
    if (card) card.classList.toggle('scraped-item--selected', selected);
  });
  syncActionBarState();
}

/**
 * Toggle a single block's selection state.
 * @param {string} blockId
 */
function toggleSelection(blockId) {
  if (State.selectedBlockIds.has(blockId)) {
    State.selectedBlockIds.delete(blockId);
  } else {
    State.selectedBlockIds.add(blockId);
  }
  syncSelectionClasses();
}

/**
 * Perform a Shift-Click range selection between the anchor index and
 * the clicked item index (inclusive), adding all items in between to
 * the selection set without clearing previously selected items outside
 * the range.
 *
 * @param {number} clickedIndex - Index inside State.blocks[]
 */
function shiftSelectRange(clickedIndex) {
  const anchor = State.lastAnchorIndex < 0 ? 0 : State.lastAnchorIndex;
  const lo = Math.min(anchor, clickedIndex);
  const hi = Math.max(anchor, clickedIndex);
  for (let i = lo; i <= hi; i++) {
    if (State.blocks[i]) State.selectedBlockIds.add(State.blocks[i].id);
  }
  syncSelectionClasses();
}

/**
 * Lasso (Marquee) selection engine.
 *
 * On mousedown over the finder content area (but NOT on a block card),
 * a `.selection-lasso` overlay is spawned. As the mouse moves, the lasso
 * rectangle is updated and any block whose bounding rect overlaps the lasso
 * is added to / removed from State.selectedBlockIds in real-time.
 *
 * Auto-scroll: if the pointer reaches within AUTO_SCROLL_ZONE pixels of the
 * bottom of the scroll container, a rAF loop nudges scrollTop downward.
 *
 * @param {HTMLElement} canvas - The scrollable finder__content container
 */
function attachLassoHandlers(canvas) {
  const AUTO_SCROLL_ZONE = 60;  // px from bottom edge that triggers auto-scroll
  const AUTO_SCROLL_STEP = 8;   // px per animation frame

  let lasso       = null;
  let startX      = 0;
  let startY      = 0;   // relative to canvas
  let scrollStart = 0;
  let rafId       = null;
  let isLassoing  = false;

  function stopRaf() {
    if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
  }

  canvas.addEventListener('mousedown', e => {
    // Only activate on direct canvas background clicks (not on block cards)
    if (e.target.closest('.scraped-item') || e.target.closest('.action-bar')) return;
    if (e.button !== 0) return; // left button only

    isLassoing  = true;
    scrollStart = canvas.scrollTop;
    startX      = e.clientX;
    startY      = e.clientY + canvas.scrollTop - canvas.getBoundingClientRect().top;

    // Clear selection unless Shift is held
    if (!e.shiftKey) {
      State.selectedBlockIds.clear();
      syncSelectionClasses();
    }

    // Create the lasso overlay
    lasso = document.createElement('div');
    lasso.className = 'selection-lasso';
    lasso.style.cssText = `left:${e.clientX - canvas.getBoundingClientRect().left}px;top:${startY - canvas.scrollTop}px;width:0;height:0;`;
    canvas.appendChild(lasso);

    e.preventDefault();
  });

  canvas.addEventListener('mousemove', e => {
    if (!isLassoing || !lasso) return;

    const canvasRect = canvas.getBoundingClientRect();
    const curX       = e.clientX;
    const curY       = e.clientY + canvas.scrollTop - canvasRect.top;

    // Compute lasso rect in canvas-relative coordinates
    const lx = Math.min(startX, curX) - canvasRect.left;
    const ly = Math.min(startY, curY) - canvas.scrollTop;
    const lw = Math.abs(curX - startX);
    const lh = Math.abs(curY - startY);

    lasso.style.left   = `${lx}px`;
    lasso.style.top    = `${ly}px`;
    lasso.style.width  = `${lw}px`;
    lasso.style.height = `${lh}px`;

    // Geometric intersection: lasso vs each block <li>
    const lassoAbsRect = {
      top:    Math.min(startY, curY),
      bottom: Math.max(startY, curY),
      left:   Math.min(startX, curX) - canvasRect.left + canvas.scrollLeft,
      right:  Math.max(startX, curX) - canvasRect.left + canvas.scrollLeft,
    };

    const list = document.getElementById('block-list');
    if (list) {
      list.querySelectorAll('li[data-id]').forEach(li => {
        const r = li.getBoundingClientRect();
        const liTop    = r.top    - canvasRect.top + canvas.scrollTop;
        const liBottom = r.bottom - canvasRect.top + canvas.scrollTop;
        const liLeft   = r.left   - canvasRect.left;
        const liRight  = r.right  - canvasRect.left;

        const overlaps = (
          liTop    < lassoAbsRect.bottom &&
          liBottom > lassoAbsRect.top    &&
          liLeft   < lassoAbsRect.right  &&
          liRight  > lassoAbsRect.left
        );

        if (overlaps) {
          State.selectedBlockIds.add(li.dataset.id);
        } else if (!e.shiftKey) {
          State.selectedBlockIds.delete(li.dataset.id);
        }
      });
      syncSelectionClasses();
    }

    // Auto-scroll when pointer is near the bottom edge
    const distFromBottom = canvasRect.bottom - e.clientY;
    if (distFromBottom < AUTO_SCROLL_ZONE) {
      stopRaf();
      const scroll = () => {
        canvas.scrollTop += AUTO_SCROLL_STEP;
        if (isLassoing) rafId = requestAnimationFrame(scroll);
      };
      rafId = requestAnimationFrame(scroll);
    } else {
      stopRaf();
    }
  });

  function endLasso() {
    if (!isLassoing) return;
    isLassoing = false;
    stopRaf();
    if (lasso) { lasso.remove(); lasso = null; }
  }

  canvas.addEventListener('mouseup',    endLasso);
  canvas.addEventListener('mouseleave', endLasso);
}

/**
 * Attach click-selection listener on the block list.
 * - Plain click: toggle selection of the clicked item, update anchor.
 * - Shift + click: range-select from anchor to clicked item.
 *
 * @param {HTMLElement} list - The <ul id="block-list"> element
 */
function attachClickSelectionHandlers(list) {
  list.addEventListener('click', e => {
    // Only respond to clicks directly on a block card, not its children buttons
    const li = e.target.closest('li[data-id]');
    if (!li) return;

    // Ignore clicks on drag handle or media controls inside the card
    if (e.target.closest('.scraped-item__drag-handle')) return;

    const clickedId  = li.dataset.id;
    const blockIndex = State.blocks.findIndex(b => b.id === clickedId);

    if (e.shiftKey && State.lastAnchorIndex >= 0) {
      shiftSelectRange(blockIndex);
      // Do NOT update anchor on shift-click
    } else {
      toggleSelection(clickedId);
      State.lastAnchorIndex = blockIndex;
    }
  });
}

// ============================================================
// SECTION 10.5: TOGGLED INDEX-BASED SORT
// ============================================================

/**
 * Sort the currently selected blocks by their original crawl index
 * (the numeric suffix of their id, e.g. "block-3" → 3).
 *
 * Toggle each click between Ascending and Descending.
 *
 * The sorted group replaces the exact slot positions it previously occupied
 * in State.blocks[], preserving the position of all unselected blocks.
 */
function handleSort() {
  if (State.selectedBlockIds.size < 2) return;

  pushHistory();

  // Identify the slot positions (indices in State.blocks) that are selected
  const selectedIndices = [];
  State.blocks.forEach((block, idx) => {
    if (State.selectedBlockIds.has(block.id)) selectedIndices.push(idx);
  });

  // Extract the selected blocks
  const selectedBlocks = selectedIndices.map(i => State.blocks[i]);

  /**
   * Extract original index from block id ("block-7" → 7).
   * Falls back to 0 if the id format differs.
   */
  const originalIndex = b => {
    const m = b.id.match(/(\d+)$/);
    return m ? parseInt(m[1], 10) : 0;
  };

  // Sort selected blocks by original index in the toggled direction
  selectedBlocks.sort((a, b) =>
    State.sortAscending
      ? originalIndex(a) - originalIndex(b)
      : originalIndex(b) - originalIndex(a)
  );

  // Toggle direction for next click
  State.sortAscending = !State.sortAscending;

  // Place sorted blocks back into the same slot positions
  selectedIndices.forEach((slotIdx, i) => {
    State.blocks[slotIdx] = selectedBlocks[i];
  });

  renderBlockList(State.blocks);
  syncSelectionClasses();
  syncActionBarState();

  // Persist to IndexedDB + log
  const ids       = State.blocks.map(b => b.id);
  const direction = State.sortAscending ? 'DESC' : 'ASC'; // was toggled above
  K14DB.saveSessionOrder(State.currentUrl, ids);
  K14DB.logAction(
    `Sorted ${selectedBlocks.length} items via toggled INDEX order (${direction})`,
    State.currentUrl
  );
}

// ============================================================
// SECTION 10: RECENT SESSIONS RENDERER
// ============================================================

/**
 * Render the recent session list in the sidebar.
 */
function renderRecentSessions() {
  const listEl = document.getElementById('recent-list');
  const sessions = loadRecentSessions();
  listEl.innerHTML = '';

  if (!sessions.length) {
    listEl.innerHTML = `<li style="color:#aaa;font-size:13px;padding:4px 0;">Chưa có session nào</li>`;
    return;
  }

  sessions.forEach(session => {
    const li = document.createElement('li');
    li.className = 'recent-item';
    li.dataset.url = session.url;
    li.innerHTML = `
      <span class="recent-item__title" title="${escapeHtml(session.title || session.url)}">${escapeHtml(session.title || session.url)}</span>
      <button class="recent-item__delete" data-url="${escapeHtml(session.url)}" title="Xoá khỏi lịch sử" type="button">
        <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M3 6H5H21M8 6V4C8 3.44772 8.44772 3 9 3H15C15.5523 3 16 3.44772 16 4V6M19 6L18.1305 19.0586C18.0573 20.1447 17.155 21 16.0664 21H7.93357C6.84504 21 5.94273 20.1447 5.86951 19.0586L5 6H19Z" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </button>
    `;
    listEl.appendChild(li);
  });
}

// ============================================================
// SECTION 11: MAIN CRAWL WORKFLOW
// ============================================================

/**
 * Re-Fetch / Update: Re-trigger the CORS proxy pipeline for the
 * currently active URL (State.currentUrl), wipe the block memory,
 * run the full extraction pipeline (including the new highlight_content
 * rules), and refresh the Canvas viewport with fresh UI masks.
 *
 * History log entry is recorded in localStorage under the key
 * 'k14_refetch_log' so the sidebar can surface it.
 * (DexieJS IndexedDB integration can replace this in a future session.)
 */
async function handleReFetch() {
  const url = State.currentUrl;
  if (!url) {
    console.warn('[K14 ReFetch] No active URL in state.');
    return;
  }

  // Log the re-fetch event to localStorage history feed
  try {
    const log = JSON.parse(localStorage.getItem('k14_refetch_log') || '[]');
    log.unshift({
      url,
      action: 'Re-fetched and updated block layout data',
      timestamp: Date.now(),
    });
    localStorage.setItem('k14_refetch_log', JSON.stringify(log.slice(0, 50)));
  } catch { /* silent */ }

  // Wipe active memory — history stacks are cleared for a clean state
  State.blocks    = [];
  State.undoStack = [];
  State.redoStack = [];

  showView(Views.LOADING);

  try {
    const { pageTitle, blocks } = await runK14Scraper(url);

    State.pageTitle    = pageTitle;
    State.blocks       = blocks;
    State.masterBlocks = [...blocks]; // refresh master snapshot
    State.selectedBlockIds.clear();
    State.lastAnchorIndex = -1;
    State.sortAscending   = false;

    document.getElementById('finder-title').textContent = pageTitle;

    // Render fresh UI masks and re-attach selection engines
    renderBlockList(blocks);
    attachSelectionEngines();

    // Update sidebar recent list (title may have changed on re-fetch)
    addToRecentSessions(url, pageTitle);
    K14DB.saveSessionOrder(url, blocks.map(b => b.id));
    K14DB.logAction('Re-fetched and updated block layout data', url);

    showView(Views.FINDER);
    syncActionBarState();

    console.info(`[K14 ReFetch] Completed. ${blocks.length} blocks loaded from: ${url}`);
  } catch (err) {
    console.error('[K14 ReFetch] Error:', err);
    showError(err.message || 'Đã xảy ra lỗi khi re-fetch.');
  }
}

/**
 * Kick off the full crawl workflow for a given URL.
 * @param {string} url
 */
async function startCrawl(url) {
  url = url.trim();
  if (!url) return;

  // Validate URL format
  try { new URL(url); }
  catch {
    showError('URL không hợp lệ. Vui lòng nhập đúng định dạng (https://...).');
    return;
  }

  // Only kenh14.vn is supported in Session 1.1
  if (!isKenh14Url(url)) {
    showError(
      `URL này không thuộc Kenh14.vn.\n` +
      `Plugin k14-detail-scraper chỉ hỗ trợ kenh14.vn trong Session 1.1.`
    );
    return;
  }

  // Reset state
  State.blocks = [];
  State.undoStack = [];
  State.redoStack = [];
  State.currentUrl = url;

  showView(Views.LOADING);

  try {
    const { pageTitle, blocks } = await runK14Scraper(url);

    State.pageTitle    = pageTitle;
    State.blocks       = blocks;
    // Freeze the original order as the immutable master snapshot
    State.masterBlocks = [...blocks];
    // Clear any leftover selection from a previous session
    State.selectedBlockIds.clear();
    State.lastAnchorIndex = -1;
    State.sortAscending   = false;

    // Update finder title
    document.getElementById('finder-title').textContent = pageTitle;

    // Render UI Mask
    renderBlockList(blocks);

    // Wire selection engines onto the freshly populated list
    attachSelectionEngines();

    // Reset URL input for sidebar convenience
    document.getElementById('url-input').value = '';

    // Save to recent + persist initial order to IndexedDB
    addToRecentSessions(url, pageTitle);
    K14DB.saveSessionOrder(url, blocks.map(b => b.id));
    K14DB.logAction(`Crawled ${blocks.length} blocks`, url);

    showView(Views.FINDER);
    syncActionBarState();

  } catch (err) {
    console.error('[K14 Scraper] Error:', err);
    showError(err.message || 'Đã xảy ra lỗi không xác định.');
  }
}

/**
 * Show the error view with a message.
 * @param {string} message
 */
function showError(message) {
  document.getElementById('error-message').textContent = message;
  showView(Views.ERROR);
}

// ============================================================
// SECTION 12: SOURCE MODAL
// ============================================================

/** Open the source code modal with generated HTML. */
function openSourceModal() {
  const list = document.getElementById('block-list');
  if (!list) return;

  // Loop sequentially through visual sequence of active .scraped-item UI masks on canvas
  const items = Array.from(list.querySelectorAll('.scraped-item'));
  const blockIds = items.map(item => item.dataset.id);
  const blockMap = Object.fromEntries(State.blocks.map(b => [b.id, b]));

  pristineCompiledHTML = blockIds
    .map(id => blockMap[id]?.rawSource)
    .filter(Boolean)
    .join('\n');

  // Query the target container element on the UI matching your class .source-modal__code
  const codeContainer = document.querySelector('.source-modal__code');
  if (codeContainer) {
    codeContainer.textContent = pristineCompiledHTML;
    codeContainer.classList.add('language-html'); // CRITICAL FOR PRISMJS COLORING

    // Trigger PrismJS syntax highlight
    if (typeof Prism !== 'undefined' && Prism.highlightElement) {
      Prism.highlightElement(codeContainer);
    }
  }

  const modal = document.getElementById('source-modal');
  if (modal) {
    modal.hidden = false;
  }

  const label = document.getElementById('copy-btn-label');
  if (label) {
    label.textContent = 'Sao chép';
  }

  // Log export operation
  K14DB.logAction('Xem mã nguồn (Export)', State.currentUrl);
}

/** Close the source code modal. */
function closeSourceModal() {
  const modal = document.getElementById('source-modal');
  if (modal) {
    modal.hidden = true;
  }

  // Cleanly reset memory state and display container
  pristineCompiledHTML = '';
  const codeContainer = document.querySelector('.source-modal__code');
  if (codeContainer) {
    codeContainer.textContent = '';
  }
  const label = document.getElementById('copy-btn-label');
  if (label) {
    label.textContent = 'Sao chép';
  }
}

/** Copy source code to clipboard. */
async function copySourceToClipboard() {
  try {
    // Write pristine raw master string directly from JS memory state variable
    await navigator.clipboard.writeText(pristineCompiledHTML);
    const label = document.getElementById('copy-btn-label');
    if (label) {
      label.textContent = 'Đã sao chép!';
      setTimeout(() => { label.textContent = 'Sao chép'; }, 2000);
    }
  } catch (err) {
    // Fallback for browsers without clipboard API
    const textarea = document.createElement('textarea');
    textarea.value = pristineCompiledHTML;
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    document.body.removeChild(textarea);
    const label = document.getElementById('copy-btn-label');
    if (label) {
      label.textContent = 'Đã sao chép!';
      setTimeout(() => { label.textContent = 'Sao chép'; }, 2000);
    }
  }

  // Log export operation
  K14DB.logAction('Sao chép mã nguồn (Export)', State.currentUrl);
}

// ============================================================
// SECTION 13: NEW SESSION
// ============================================================

/**
 * Reset state and return to welcome screen.
 */
function startNewSession() {
  State.blocks = [];
  State.undoStack = [];
  State.redoStack = [];
  State.pageTitle = '';
  State.currentUrl = '';

  document.getElementById('finder-title').textContent = '';
  document.getElementById('block-list').innerHTML = '';
  document.getElementById('url-input').value = '';

  showView(Views.WELCOME);
  syncActionBarState();
}

// ============================================================
// SECTION 14: EVENT WIRING
// ============================================================

/**
 * Wire all UI event listeners.
 * Called once on DOMContentLoaded.
 */
function initEventListeners() {

  // --- URL Submit ---
  const urlInput   = document.getElementById('url-input');
  const btnSubmit  = document.getElementById('btn-submit-url');

  btnSubmit.addEventListener('click', () => {
    startCrawl(urlInput.value);
  });

  urlInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') startCrawl(urlInput.value);
  });

  // --- New Session ---
  document.getElementById('btn-new-session').addEventListener('click', startNewSession);

  // --- Undo / Redo ---
  document.getElementById('btn-undo').addEventListener('click', handleUndo);
  document.getElementById('btn-redo').addEventListener('click', handleRedo);

  // --- Sort: index-based toggle sort of selected blocks ---
  const btnSort = document.getElementById('btn-sort');
  if (btnSort) {
    btnSort.addEventListener('click', handleSort);
  }

  // --- Reset: revert to the pristine crawl order (NO network request) ---
  const btnReset = document.getElementById('btn-reset');
  if (btnReset) {
    btnReset.addEventListener('click', () => {
      if (!State.masterBlocks.length) return;

      pushHistory();

      // Restore the original crawl order from the frozen masterBlocks snapshot
      State.blocks         = [...State.masterBlocks];
      State.selectedBlockIds.clear();
      State.lastAnchorIndex = -1;
      State.sortAscending   = false;

      renderBlockList(State.blocks);
      syncSelectionClasses();
      syncActionBarState();

      // Persist the reset order to IndexedDB
      const ids = State.blocks.map(b => b.id);
      K14DB.saveSessionOrder(State.currentUrl, ids);
      K14DB.logAction('Reset session index order', State.currentUrl);
    });
  }

  // --- Fetch (Re-Fetch): pull a fresh copy from the active URL ---
  const btnFetch = document.getElementById('btn-fetch');
  if (btnFetch) {
    btnFetch.addEventListener('click', handleReFetch);
  }

  // Keyboard shortcuts
  document.addEventListener('keydown', e => {
    const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
    const ctrl  = isMac ? e.metaKey : e.ctrlKey;

    if (ctrl && !e.shiftKey && e.key === 'z') { e.preventDefault(); handleUndo(); }
    if (ctrl &&  e.shiftKey && e.key === 'z') { e.preventDefault(); handleRedo(); }
    if (ctrl && e.key === 'y') { e.preventDefault(); handleRedo(); }
    if (e.key === 'Escape') closeSourceModal();
  });

  // --- Source Modal ---
  document.getElementById('btn-source').addEventListener('click', openSourceModal);
  document.getElementById('btn-close-source').addEventListener('click', closeSourceModal);
  document.getElementById('source-modal-backdrop').addEventListener('click', closeSourceModal);
  document.getElementById('btn-copy-source').addEventListener('click', copySourceToClipboard);

  // --- Error Retry ---
  document.getElementById('btn-retry').addEventListener('click', () => {
    showView(Views.WELCOME);
  });

  // --- Recent Session List (delegated) ---
  document.getElementById('recent-list').addEventListener('click', e => {
    // Delete button
    const deleteBtn = e.target.closest('.recent-item__delete');
    if (deleteBtn) {
      e.stopPropagation();
      const urlToRemove = deleteBtn.dataset.url;
      const sessions = loadRecentSessions().filter(s => s.url !== urlToRemove);
      saveRecentSessions(sessions);
      renderRecentSessions();
      return;
    }

    // Clicking the item loads it
    const item = e.target.closest('.recent-item');
    if (item && item.dataset.url) {
      startCrawl(item.dataset.url);
    }
  });

  // Selection + lasso are wired per-crawl in startCrawl / handleReFetch
  // after the block list is populated. See attachSelectionEngines().
}

/**
 * Attach all selection-related engines to the current block list and canvas.
 * Called after every renderBlockList() that follows a successful crawl/refetch,
 * so the engines always see the freshly populated DOM.
 */
function attachSelectionEngines() {
  const list   = document.getElementById('block-list');
  const canvas = document.getElementById('finder-content');
  if (!list || !canvas) return;

  attachClickSelectionHandlers(list);
  attachLassoHandlers(canvas);
  attachDragHandlers();
}

// ============================================================
// SECTION 15: BOOTSTRAP
// ============================================================

document.addEventListener('DOMContentLoaded', async () => {
  initEventListeners();
  renderRecentSessions();
  showView(Views.WELCOME);
  syncActionBarState();

  // Initialize FingerprintJS to generate unique hash string
  try {
    const FingerprintJS = await loadFingerprintJS();
    const fp = await FingerprintJS.load();
    const result = await fp.get();
    currentDeviceId = result.visitorId;
    State.currentDeviceId = result.visitorId;
    console.log('[Fingerprint] Device ID initialized:', currentDeviceId);
  } catch (err) {
    console.error('[Fingerprint] Error loading fingerprint:', err);
    // Fallback device ID
    let fallbackId = localStorage.getItem('k14_fallback_device_id');
    if (!fallbackId) {
      fallbackId = 'fallback-' + Math.random().toString(36).substring(2, 15);
      localStorage.setItem('k14_fallback_device_id', fallbackId);
    }
    currentDeviceId = fallbackId;
    State.currentDeviceId = fallbackId;
  }

  // Query logs and render Action Log feed after device ID is resolved
  renderActionLog();
});
