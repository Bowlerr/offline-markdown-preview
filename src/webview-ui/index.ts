import './assets/styles.css';
import 'katex/dist/katex.min.css';
import './assets/katex.min.css';

import type {
  ExtensionToWebviewMessage,
  RenderPayload
} from '../extension/messaging/protocol';
import { parseExtensionMessage } from '../extension/messaging/validate';
import { OMV_REMOTE_SRC_ATTR } from '../previewImageMetadata';
import { PreviewRenderer } from './app/renderer';
import { restoreRemoteImageExportVisibility } from './app/remoteImageAttrs';
import { PreviewSearch } from './app/search';
import { ScrollSyncController } from './app/scrollSync';
import { TocView } from './app/toc';
import { initTheme } from './app/theme';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  setState(data: unknown): void;
  getState(): unknown;
};

interface ViewState {
  activeHeadingId?: string;
  searchQuery?: string;
  lastRenderRequestId?: number;
  searchUiVisible?: boolean;
  tocVisible?: boolean;
}

interface BootData {
  platform?: string;
  styleNonce?: string;
  initialUiState?: {
    searchUiVisible?: boolean;
    tocVisible?: boolean;
  };
}

const CUSTOM_CSS_STYLE_SELECTOR = 'style[data-omv-custom-css="true"]';

const vscode = acquireVsCodeApi();
blockRemoteNetworking();

const root = requireElement<HTMLElement>('#app');

root.innerHTML = `
  <div class="omv-chrome">
    <div class="omv-chrome-actions">
      <button type="button" class="omv-chrome-btn" data-ui-toggle="toc" aria-controls="omv-toc" aria-expanded="true" aria-pressed="true">Contents</button>
      <button type="button" class="omv-chrome-btn" data-ui-toggle="search" aria-controls="omv-search-toolbar" aria-expanded="true" aria-pressed="true">Search</button>
      <button type="button" class="omv-chrome-btn" data-chrome-action="export">Export</button>
    </div>
    <span class="omv-meta" role="status" aria-live="polite" aria-atomic="true"></span>
  </div>
  <div class="omv-toolbar" id="omv-search-toolbar">
    <input type="search" placeholder="Search preview" aria-label="Search preview" />
    <button type="button" data-action="prev" aria-label="Previous match" disabled>Prev</button>
    <button type="button" data-action="next" aria-label="Next match" disabled>Next</button>
    <button type="button" data-action="clear" aria-label="Clear search">Clear</button>
  </div>
  <div class="omv-main" id="omv-main">
    <aside class="omv-toc" id="omv-toc" aria-label="Table of contents"></aside>
    <main class="omv-preview-scroll" tabindex="0" aria-label="Markdown preview">
      <article class="omv-preview"></article>
    </main>
  </div>
`;

const searchInput = requireElement<HTMLInputElement>('input[type="search"]', root);
const meta = requireElement<HTMLElement>('.omv-meta', root);
const tocEl = requireElement<HTMLElement>('.omv-toc', root);
const article = requireElement<HTMLElement>('.omv-preview', root);
const scroller = requireElement<HTMLElement>('.omv-preview-scroll', root);
const searchToolbar = requireElement<HTMLElement>('#omv-search-toolbar', root);
const mainLayout = requireElement<HTMLElement>('#omv-main', root);

const state = (vscode.getState() as ViewState | undefined) ?? {};
const boot = getBootData();

let lastRender: RenderPayload | undefined;
let lastCompletedRender: RenderPayload | undefined;
let pendingRender: RenderPayload | undefined;
let renderWork: Promise<void> | undefined;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let readingInteractionRevision = 0;
let searchUiVisible =
  state.searchUiVisible ?? boot.initialUiState?.searchUiVisible ?? true;
let tocVisible = state.tocVisible ?? boot.initialUiState?.tocVisible ?? true;

const renderer = new PreviewRenderer(article, {
  onOpenLink(href, kindHint) {
    vscode.postMessage({ type: 'openLink', href, kindHint });
  },
  onHeadingSelect(id) {
    renderer.setActiveHeading(id);
    toc.setActive(id);
    scrollSync.scrollHeadingIntoView(id);
    vscode.postMessage({ type: 'headingSelected', headingId: id });
    persistState();
  },
  onCopyHeadingLink(id) {
    vscode.postMessage({ type: 'copyHeadingLink', headingId: id });
  },
  onOpenImage(src) {
    vscode.postMessage({ type: 'openImage', src });
  },
  onDownloadRemoteImage(src) {
    vscode.postMessage({ type: 'downloadRemoteImage', src });
  }
});

const search = new PreviewSearch(
  renderer.getContentElement(),
  (count, index, truncated) => {
    meta.textContent = count === 0
      ? (searchInput.value.trim() ? 'No matches' : '')
      : truncated
        ? `${index + 1} of ${count.toLocaleString('en-US')}+ matches (first ${count.toLocaleString('en-US')} shown)`
        : `${index + 1} of ${count} matches`;
    for (const button of root.querySelectorAll<HTMLButtonElement>('[data-action="prev"], [data-action="next"]')) {
      button.disabled = count === 0;
    }
  }
);

const scrollSync = new ScrollSyncController(
  scroller,
  renderer.getContentElement(),
  {
    postPreviewScroll(percent, line) {
      vscode.postMessage({ type: 'previewScroll', percent, line });
    }
  }
);

const toc = new TocView(tocEl, (item) => {
  renderer.setActiveHeading(item.id);
  toc.setActive(item.id);
  scrollSync.scrollHeadingIntoView(item.id);
  vscode.postMessage({ type: 'headingSelected', headingId: item.id });
  persistState();
});

initTheme(() => {
  if (lastRender) void queueRender(lastRender);
});

for (const event of ['wheel', 'pointerdown', 'touchstart', 'keydown']) {
  scroller.addEventListener(event, () => { readingInteractionRevision += 1; }, { passive: true });
}

searchInput.value = state.searchQuery ?? '';
applyUiVisibility();
searchInput.addEventListener('input', (event) => {
  if ((event as InputEvent).isComposing) {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = undefined;
    return;
  }
  scheduleSearch();
});
searchInput.addEventListener('compositionend', scheduleSearch);

for (const btn of root.querySelectorAll<HTMLButtonElement>(
  'button[data-ui-toggle]'
)) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.uiToggle;
    if (target === 'search') {
      setSearchUiVisible(!searchUiVisible, {
        focus: searchUiVisible ? false : true,
        persistPreference: true
      });
    }
    if (target === 'toc') {
      setTocVisible(!tocVisible);
    }
    persistState();
  });
}

for (const btn of root.querySelectorAll<HTMLButtonElement>(
  'button[data-chrome-action]'
)) {
  btn.addEventListener('click', () => {
    const action = btn.dataset.chromeAction;
    if (action === 'export') {
      vscode.postMessage({ type: 'requestExport' });
    }
  });
}

searchInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    flushSearch();
    if (event.shiftKey) search.prev();
    else search.next();
  }
});

for (const btn of root.querySelectorAll<HTMLButtonElement>(
  'button[data-action]'
)) {
  btn.addEventListener('click', () => {
    const action = btn.dataset.action;
    flushSearch();
    if (action === 'next') search.next();
    if (action === 'prev') search.prev();
    if (action === 'clear') {
      searchInput.value = '';
      search.clear();
      searchInput.focus();
    }
    persistState();
  });
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  let message: ExtensionToWebviewMessage;
  try {
    message = parseExtensionMessage(event.data);
  } catch {
    return;
  }

  void handleMessage(message);
});

window.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Escape' && searchUiVisible) {
    event.preventDefault();
    setSearchUiVisible(false, { persistPreference: true });
    root.querySelector<HTMLButtonElement>('[data-ui-toggle="search"]')?.focus();
    persistState();
    return;
  }
  if (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    event.key.toLowerCase() === 'f'
  ) {
    event.preventDefault();
    setSearchUiVisible(true, {
      focus: true,
      select: true,
      persistPreference: true
    });
    persistState();
  }
});

vscode.postMessage({ type: 'ready' });

async function handleMessage(
  message: ExtensionToWebviewMessage
): Promise<void> {
  switch (message.type) {
    case 'updateCustomCss': {
      applyCustomCss(message.cssTexts);
      if (lastRender) await queueRender(lastRender);
      break;
    }
    case 'render': {
      await queueRender(message);
      break;
    }
    case 'editorScroll': {
      readingInteractionRevision += 1;
      scrollSync.applyEditorScroll(message.percent, message.line);
      break;
    }
    case 'notify': {
      meta.textContent = message.message;
      break;
    }
    case 'searchCommand': {
      flushSearch();
      if (message.action === 'open') {
        setSearchUiVisible(true, {
          focus: true,
          select: true,
          persistPreference: true
        });
      } else if (message.action === 'next') {
        search.next();
      } else if (message.action === 'prev') {
        search.prev();
      } else {
        searchInput.value = '';
        search.clear();
      }
      persistState();
      break;
    }
    case 'exportPdf': {
      try {
        window.print();
        vscode.postMessage({ type: 'pdfExportResult', ok: true });
      } catch (error) {
        vscode.postMessage({
          type: 'pdfExportResult',
          ok: false,
          error: String(error)
        });
      }
      break;
    }
    case 'requestHtmlExportSnapshot': {
      await waitForRender();
      const completed = lastCompletedRender;
      if (!completed || completed.requestId !== message.renderRequestId || completed.documentUri !== message.documentUri || completed.version !== message.version) {
        vscode.postMessage({
          type: 'htmlExportSnapshot',
          requestId: message.requestId,
          documentUri: completed?.documentUri ?? message.documentUri,
          version: completed?.version ?? message.version,
          renderRequestId: completed?.requestId ?? message.renderRequestId,
          html: '',
          error: 'The document changed before the preview finished rendering. Retry the export.'
        });
        break;
      }
      const snapshot = buildRenderedHtmlExportSnapshot();
      vscode.postMessage({
        type: 'htmlExportSnapshot',
        requestId: message.requestId,
        documentUri: completed.documentUri,
        version: completed.version,
        renderRequestId: completed.requestId,
        html: snapshot.html,
        themeVariables: snapshot.themeVariables
      });
      break;
    }
  }
}

function scheduleSearch(): void {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 80);
}

function runSearch(): void {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = undefined;
  const query = searchInput.value;
  search.query(query);
  vscode.postMessage({ type: 'search', action: 'query', query });
  persistState();
}

function flushSearch(): void {
  if (searchTimer) runSearch();
}

function queueRender(message: RenderPayload): Promise<void> {
  lastRender = message;
  scrollSync.setEnabled(message.settings.scrollSync);
  pendingRender = message;
  if (!renderWork) {
    renderWork = renderPending().finally(() => { renderWork = undefined; });
  }
  return renderWork;
}

async function waitForRender(): Promise<void> {
  while (renderWork) await renderWork;
}

async function renderPending(): Promise<void> {
  while (pendingRender) {
    const message = pendingRender;
    pendingRender = undefined;
    const sameDocument = lastCompletedRender?.documentUri === message.documentUri;
    const previousScrollTop = scroller.scrollTop;
    const interactionRevision = readingInteractionRevision;
    if (!sameDocument || !message.toc.some((item) => item.id === renderer.getActiveHeadingId())) {
      renderer.setActiveHeading(undefined);
    }
    // Mark snapshots unavailable until all math/diagram enhancement has finished.
    lastCompletedRender = undefined;
    try {
      await renderer.render(message);
      lastCompletedRender = message;
      if (interactionRevision === readingInteractionRevision) {
        scroller.scrollTop = sameDocument ? previousScrollTop : 0;
      }
      // A newer edit has already arrived: finish only the latest requested document.
      if (pendingRender) continue;
      toc.render(message.toc, renderer.getActiveHeadingId());
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = undefined;
      search.query(searchInput.value, { reveal: false, preserveIndex: sameDocument });
      state.lastRenderRequestId = message.requestId;
      persistState();
    } catch {
      meta.textContent = 'The preview could not finish rendering. Edit the document to retry.';
    }
  }
}

function requireElement<T extends Element>(selector: string, parent: ParentNode = document): T {
  const element = parent.querySelector<T>(selector);
  if (!element) throw new Error(`Missing preview element: ${selector}`);
  return element;
}

function applyCustomCss(cssTexts: string[]): void {
  const existing = Array.from(
    document.head.querySelectorAll<HTMLStyleElement>(CUSTOM_CSS_STYLE_SELECTOR)
  );
  const styleNonce = getBootStyleNonce();

  cssTexts.forEach((cssText, index) => {
    let styleEl = existing[index];
    if (!(styleEl instanceof HTMLStyleElement)) {
      styleEl = document.createElement('style');
      document.head.append(styleEl);
    }

    styleEl.id = `omv-custom-css-${index}`;
    styleEl.setAttribute('data-omv-custom-css', 'true');
    if (styleNonce) {
      styleEl.setAttribute('nonce', styleNonce);
    }
    styleEl.textContent = cssText;
  });

  existing.slice(cssTexts.length).forEach((styleEl) => styleEl.remove());
}

function getBootStyleNonce(): string | undefined {
  const boot = getBootData();
  return boot?.styleNonce;
}

function getBootData(): BootData {
  return ((window as Window & { __OMV_BOOT__?: BootData }).__OMV_BOOT__ ??
    {}) as BootData;
}

function persistState(): void {
  state.activeHeadingId = renderer.getActiveHeadingId();
  state.searchQuery = searchInput.value;
  state.searchUiVisible = searchUiVisible;
  state.tocVisible = tocVisible;
  vscode.setState(state);
}

function setSearchUiVisible(
  visible: boolean,
  options: { focus?: boolean; select?: boolean; persistPreference?: boolean } = {}
): void {
  if (searchUiVisible !== visible) {
    searchUiVisible = visible;
    applyUiVisibility();
    if (options.persistPreference) {
      persistUiPreference();
    }
  }
  if (visible && options.focus) {
    searchInput.focus();
    if (options.select) {
      searchInput.select();
    }
  }
}

function setTocVisible(visible: boolean): void {
  if (tocVisible !== visible) {
    tocVisible = visible;
    applyUiVisibility();
    persistUiPreference();
  }
}

function persistUiPreference(): void {
  vscode.postMessage({
    type: 'uiStateChanged',
    searchUiVisible,
    tocVisible
  });
}

function applyUiVisibility(): void {
  searchToolbar.hidden = !searchUiVisible;
  mainLayout.classList.toggle('omv-toc-collapsed', !tocVisible);
  tocEl.hidden = !tocVisible;

  for (const btn of root.querySelectorAll<HTMLButtonElement>(
    'button[data-ui-toggle="search"]'
  )) {
    btn.setAttribute('aria-expanded', String(searchUiVisible));
    btn.setAttribute('aria-pressed', String(searchUiVisible));
    btn.classList.toggle('is-active', searchUiVisible);
  }
  for (const btn of root.querySelectorAll<HTMLButtonElement>(
    'button[data-ui-toggle="toc"]'
  )) {
    btn.setAttribute('aria-expanded', String(tocVisible));
    btn.setAttribute('aria-pressed', String(tocVisible));
    btn.classList.toggle('is-active', tocVisible);
  }
}

function buildRenderedHtmlExportSnapshot(): {
  html: string;
  themeVariables: Record<string, string>;
} {
  const clone = renderer.getContentElement().cloneNode(true) as HTMLElement;

  // Remove transient search highlights/selection state.
  for (const mark of clone.querySelectorAll<HTMLElement>(
    'mark.omv-search-hit'
  )) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
  }

  // Export Mermaid as static SVG content (no preview toolbar/pan-zoom controls).
  for (const interactive of clone.querySelectorAll<HTMLElement>(
    '.omv-mermaid-interactive'
  )) {
    const svg = interactive.querySelector<SVGSVGElement>('svg');
    if (svg) {
      interactive.replaceWith(svg.cloneNode(true));
    } else {
      interactive.remove();
    }
  }

  for (const block of clone.querySelectorAll<HTMLElement>('.omv-remote-image')) {
    block.remove();
  }

  for (const anchor of clone.querySelectorAll('.omv-heading-anchor')) anchor.remove();
  for (const img of clone.querySelectorAll('[data-omv-image-action]')) {
    img.removeAttribute('data-omv-image-action');
    img.removeAttribute('role');
    img.removeAttribute('tabindex');
    img.removeAttribute('aria-label');
  }

  for (const img of clone.querySelectorAll<HTMLImageElement>(
    `img[${OMV_REMOTE_SRC_ATTR}]`
  )) {
    restoreRemoteImageExportVisibility(img);
  }

  // Remove preview-only state attrs.
  for (const el of clone.querySelectorAll<HTMLElement>(
    '[aria-current],[aria-busy]'
  )) {
    el.removeAttribute('aria-current');
    el.removeAttribute('aria-busy');
  }

  clone.normalize();
  return {
    html: clone.innerHTML,
    themeVariables: renderer.getComputedThemeVariables()
  };
}

function blockRemoteNetworking(): void {
  const isRemote = (input: string) => /^https?:\/\//i.test(input);

  // Defense-in-depth: CSP already denies outbound connections, but we also fail fast at runtime.
  const originalFetch = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (isRemote(url)) {
      throw new Error(
        `Remote fetch blocked in Offline Markdown Preview: ${url}`
      );
    }
    return originalFetch(input, init);
  }) as typeof window.fetch;

  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function patchedOpen(
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ) {
    const target = typeof url === 'string' ? url : url.href;
    if (isRemote(target)) {
      throw new Error(
        `Remote XHR blocked in Offline Markdown Preview: ${target}`
      );
    }
    return (originalOpen as unknown as (...args: unknown[]) => unknown).apply(
      this,
      [method, url, ...rest]
    ) as void;
  };

  const WebSocketCtor = window.WebSocket;
  class BlockedWebSocket extends WebSocketCtor {
    constructor(url: string | URL, protocols?: string | string[]) {
      const href = typeof url === 'string' ? url : url.href;
      if (/^wss?:\/\//i.test(href)) {
        throw new Error(
          `WebSocket blocked in Offline Markdown Preview: ${href}`
        );
      }
      super(url, protocols);
    }
  }
  window.WebSocket = BlockedWebSocket as typeof WebSocket;

  if ('EventSource' in window) {
    const ES = window.EventSource;
    window.EventSource = class extends ES {
      constructor(url: string | URL, eventSourceInitDict?: EventSourceInit) {
        const href = typeof url === 'string' ? url : url.href;
        if (isRemote(href)) {
          throw new Error(
            `EventSource blocked in Offline Markdown Preview: ${href}`
          );
        }
        super(url, eventSourceInitDict);
      }
    } as typeof EventSource;
  }
}
