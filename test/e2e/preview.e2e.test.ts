import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { expect, test } from './vscodeFixture';
import { expectReadableFlowchart } from './diagramAssertions';

type ScrollProbeWindow = Window & {
  __omvScrollProbe?: {
    reads: number;
    original: typeof Element.prototype.getBoundingClientRect;
    previousToc: Element;
  };
};

test(
  'limits very large search results and restores original content',
  { tag: '@stress' },
  async ({ vscode }) => {
    await writeFile(
      join(vscode.workspace, 'journey.md'),
      '# Stress\n\n```text\n' + 'a '.repeat(200_000) + '\n```\n'
    );
    const preview = await vscode.openMarkdown('journey.md');
    const code = preview.locator('pre code');
    const original = await code.textContent();
    await preview.getByRole('searchbox', { name: 'Search preview' }).fill('a');
    await expect(preview.locator('.omv-meta')).toHaveText(
      '1 of 1,000+ matches (first 1,000 shown)'
    );
    await expect(preview.locator('mark.omv-search-hit')).toHaveCount(1_000);
    expect(
      await preview.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            requestAnimationFrame(() => resolve(true));
          })
      )
    ).toBe(true);
    await preview.getByRole('button', { name: 'Clear search' }).click();
    await expect(preview.locator('mark.omv-search-hit')).toHaveCount(0);
    expect(
      await code.evaluate(
        (element, expected) => element.textContent === expected,
        original
      )
    ).toBe(true);
  }
);

test('renders local Markdown, Mermaid, math, and images without remote image requests', async ({
  vscode
}, testInfo) => {
  const remoteRequests: string[] = [];
  await vscode.app
    .context()
    .route('https://offline-preview-e2e.invalid/**', async (route) => {
      remoteRequests.push(route.request().url());
      await route.abort();
    });
  const preview = await vscode.openMarkdown('journey.md');
  await expect(preview.locator('h1')).toContainText('Release Journey');
  await expect(preview.locator('.katex')).toHaveCount(2);
  await expect(preview.locator('.omv-mermaid svg')).toBeVisible();
  await expectReadableFlowchart(preview.locator('.omv-mermaid'));
  const image = preview.getByAltText('Local test image');
  await image.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      image.evaluate((element) => (element as HTMLImageElement).naturalWidth)
    )
    .toBeGreaterThan(0);
  await expect(
    preview.getByRole('button', { name: 'Download Image', exact: true })
  ).toHaveCount(2);
  await expect(preview.locator('body')).not.toHaveAttribute(
    'data-unsafe',
    'executed'
  );
  await expect(
    preview.locator(
      '.omv-preview script, .omv-preview [onerror], .omv-preview a[href^="javascript:"]'
    )
  ).toHaveCount(0);
  expect(remoteRequests).toEqual([]);
  await preview.locator('.omv-preview-scroll').evaluate((element) => {
    element.scrollTop = 0;
  });
  await vscode.page.screenshot({ path: testInfo.outputPath('preview.png') });
});

test('search crosses inline formatting and code spans with keyboard navigation', async ({
  vscode
}) => {
  const preview = await vscode.openMarkdown('journey.md');
  const search = preview.getByRole('searchbox', { name: 'Search preview' });
  const codeBefore = await preview.locator('pre code').innerHTML();
  await search.fill('cross format');
  await expect(preview.locator('.omv-meta')).toHaveText('1 of 3 matches');
  await search.press('Enter');
  await expect(preview.locator('.omv-meta')).toHaveText('2 of 3 matches');
  await search.press('Shift+Enter');
  await expect(preview.locator('.omv-meta')).toHaveText('1 of 3 matches');
  await search.fill('const searchableCode');
  await expect(preview.locator('.omv-meta')).toHaveText('1 of 1 matches');
  await expect(preview.locator('mark mark')).toHaveCount(0);
  // Start composition in the same task as a pending ordinary input debounce.
  // The composing value must not replace the current results before commit.
  await search.evaluate(async (element) => {
    const input = element as HTMLInputElement;
    input.value = 'pending search';
    input.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: 'pending search'
      })
    );
    input.dispatchEvent(
      new CompositionEvent('compositionstart', { bubbles: true })
    );
    input.value = 'cross format';
    input.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertCompositionText',
        data: 'cross format',
        isComposing: true
      })
    );
    // Deliberately outlast the 80 ms debounce to catch a timer that was not cancelled.
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  await expect(preview.locator('.omv-meta')).toHaveText('1 of 1 matches');
  await search.evaluate((element) =>
    element.dispatchEvent(
      new CompositionEvent('compositionend', {
        bubbles: true,
        data: 'cross format'
      })
    )
  );
  // Some IMEs emit no trailing non-composing input event after compositionend.
  await expect(preview.locator('.omv-meta')).toHaveText('1 of 3 matches');
  await preview.getByRole('button', { name: 'Clear search' }).click();
  await expect(preview.locator('pre code')).toHaveJSProperty(
    'innerHTML',
    codeBefore
  );
  await expect(preview.locator('mark.omv-search-hit')).toHaveCount(0);
  await search.fill('no matching phrase');
  await expect(preview.locator('.omv-meta')).toContainText(/no matches/i);
  await expect(preview.locator('[data-action="next"]')).toBeDisabled();
  await search.evaluate((element) =>
    element.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        isComposing: true
      })
    )
  );
  await expect(search).toBeVisible();
  await expect(search).toBeFocused();
  await search.press('Escape');
  await expect(search).toBeHidden();
  await expect(preview.locator('[data-ui-toggle="search"]')).toBeFocused();
});

test('live edits update the active preview and preserve scroll position', async ({
  vscode
}) => {
  const source = join(vscode.workspace, 'journey.md');
  const original = await readFile(source, 'utf8');
  await writeFile(
    source,
    original +
      '\n' +
      Array.from(
        { length: 80 },
        (_, i) => `## Section ${i}\n\nLong document paragraph ${i}.\n`
      ).join('\n')
  );
  const preview = await vscode.openMarkdown('journey.md');
  const heading = preview.locator(
    '.omv-toc button[data-heading-id="section-20"]'
  );
  await heading.focus();
  await heading.press('Enter');
  await expect(heading).toBeFocused();
  const scroller = preview.locator('.omv-preview-scroll');
  // Finish smooth heading navigation before establishing the live-edit baseline.
  let lastScrollTop = -1;
  let stableSamples = 0;
  await expect
    .poll(
      async () => {
        const scrollTop = await scroller.evaluate(
          (element) => element.scrollTop
        );
        stableSamples =
          scrollTop > 1000 && scrollTop === lastScrollTop
            ? stableSamples + 1
            : 0;
        lastScrollTop = scrollTop;
        return stableSamples;
      },
      { intervals: [50] }
    )
    .toBeGreaterThanOrEqual(3);
  await scroller.evaluate((element) => {
    element.scrollTop = 1400;
  });
  const before = await scroller.evaluate((element) => element.scrollTop);
  expect(before).toBeGreaterThan(1000);
  await writeFile(
    source,
    (await readFile(source, 'utf8')).replace(
      'Long document paragraph 79.',
      'Updated live document paragraph.'
    )
  );
  await expect(preview.locator('.omv-preview')).toContainText(
    'Updated live document paragraph.'
  );
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(before - 100);
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollTop))
    .toBeLessThan(before + 100);
});

test('toggling scroll sync stops marker measurements and preserves heading navigation', async ({
  vscode
}) => {
  await writeFile(
    join(vscode.workspace, 'journey.md'),
    '# Scroll settings\n\n' + Array.from(
      { length: 80 },
      (_, i) => `## Section ${i}\n\nLong document paragraph ${i}.\n`
    ).join('\n')
  );
  const preview = await vscode.openMarkdown('journey.md');
  const tocButtons = preview.locator('.omv-toc button');
  await expect(tocButtons).toHaveCount(81);
  await preview.evaluate(() => {
    const probe = {
      reads: 0,
      original: Element.prototype.getBoundingClientRect,
      previousToc: document.querySelector('.omv-toc button')!
    };
    (window as ScrollProbeWindow).__omvScrollProbe = probe;
    Element.prototype.getBoundingClientRect = function () {
      if (this.hasAttribute('data-source-line')) probe.reads += 1;
      return probe.original.call(this);
    };
  });

  const measureScroll = () => preview.evaluate(async () => {
    const probe = (window as ScrollProbeWindow).__omvScrollProbe!;
    const scroller = document.querySelector<HTMLElement>('.omv-preview-scroll')!;
    probe.reads = 0;
    const start = performance.now();
    let moved = false;
    // Exercise successive scroll frames past the existing 200/300 ms feedback
    // suppression windows, so a temporary suppression cannot pass the off case.
    do {
      const before = scroller.scrollTop;
      scroller.scrollTop = before < 1000 ? 1400 : 400;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      moved ||= scroller.scrollTop !== before;
    } while (performance.now() - start < 350);
    // Deliver the final scroll event and its scheduled mapping.
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    return { reads: probe.reads, moved };
  });
  const toggleSync = async () => {
    await preview.evaluate(() => {
      (window as ScrollProbeWindow).__omvScrollProbe!.previousToc =
        document.querySelector('.omv-toc button')!;
    });
    await vscode.command('Offline Markdown Preview: Toggle Scroll Sync');
    // Configuration changes render the document again. Contents are replaced
    // only after enhancement finishes, so wait for that completed render.
    await expect.poll(() => preview.evaluate(() =>
      (window as ScrollProbeWindow).__omvScrollProbe!.previousToc.isConnected
    )).toBe(false);
    await expect(tocButtons).toHaveCount(81);
  };

  try {
    await expect.poll(async () => (await measureScroll()).reads).toBeGreaterThan(0);

    await toggleSync();
    expect(await measureScroll()).toEqual({ reads: 0, moved: true });

    const scroller = preview.locator('.omv-preview-scroll');
    const beforeHeading = await scroller.evaluate((element) => element.scrollTop);
    const heading = preview.locator('.omv-toc button[data-heading-id="section-60"]');
    await heading.focus();
    await heading.press('Enter');
    await expect(heading).toBeFocused();
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(beforeHeading + 500);

    await toggleSync();
    await expect.poll(async () => (await measureScroll()).reads).toBeGreaterThan(0);
  } finally {
    await preview.evaluate(() => {
      const probeWindow = window as ScrollProbeWindow;
      Element.prototype.getBoundingClientRect = probeWindow.__omvScrollProbe!.original;
      delete probeWindow.__omvScrollProbe;
    });
  }
});

test('diagram controls support named buttons and keyboard panning', async ({
  vscode
}) => {
  const preview = await vscode.openMarkdown('journey.md');
  const viewport = preview.getByRole('group', {
    name: /^Mermaid diagram viewer\./
  });
  await viewport.scrollIntoViewIfNeeded();
  await expect(
    preview.getByRole('button', { name: 'Zoom in', exact: true })
  ).toBeVisible();
  await expect(
    preview.getByRole('button', { name: 'Zoom out', exact: true })
  ).toBeVisible();
  await preview
    .getByRole('button', { name: 'Reset diagram to 100% size', exact: true })
    .click();
  for (let i = 0; i < 3; i++) {
    await preview.getByRole('button', { name: 'Zoom in', exact: true }).click();
  }
  const canvas = preview.locator('.omv-mermaid-canvas');
  const scale = () =>
    canvas.evaluate(
      (element) => new DOMMatrix(getComputedStyle(element).transform).a
    );
  await expect.poll(scale).toBeGreaterThan(1);
  const original = await canvas.getAttribute('style');
  await viewport.focus();
  await viewport.press('ArrowRight');
  await expect(viewport).toBeFocused();
  await expect(canvas).not.toHaveAttribute('style', original ?? '');
  const afterKeyboardPan = await canvas.getAttribute('style');
  await preview.getByRole('button', { name: 'Pan left', exact: true }).click();
  await expect(canvas).not.toHaveAttribute('style', afterKeyboardPan ?? '');
  await preview
    .getByRole('button', { name: 'Reset diagram to 100% size', exact: true })
    .click();
  await expect.poll(scale).toBe(1);
  await preview.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect.poll(scale).toBeGreaterThan(1);
  await preview
    .getByRole('button', { name: 'Fit diagram to viewport', exact: true })
    .click();
  await expect.poll(scale).toBeLessThanOrEqual(1);
  await expect(preview.locator('.omv-mermaid svg')).toBeVisible();
});

test('renders flowchart mathematics, sequence diagrams, and class diagrams', async ({
  vscode
}) => {
  const preview = await vscode.openMarkdown('diagrams.md');
  await expect(preview.locator('.omv-mermaid svg')).toHaveCount(3);
  await expect(preview.locator('.omv-mermaid-error')).toHaveCount(0);
  await expect(
    preview.locator('.omv-mermaid').first().locator('.katex')
  ).toHaveCount(1);
  // A live theme update must settle instead of repeatedly triggering its own
  // class MutationObserver and starving rendering/the browser event loop.
  const heartbeat = await preview.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        document.body.className = 'vscode-body vscode-light';
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
      })
  );
  expect(heartbeat).toBe(true);
  await expect(preview.locator('.omv-mermaid svg')).toHaveCount(3);
  await expect(preview.locator('.omv-mermaid-error')).toHaveCount(0);
});
