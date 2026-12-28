import { afterEach, describe, expect, it, vi } from 'vitest';

import { ScrollSyncController } from '../../src/webview-ui/app/scrollSync';

function createScrollFixture() {
  let nextFrame = 1;
  const frames = new Map<number, FrameRequestCallback>();
  const requestFrame = vi.fn((callback: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  });
  const cancelFrame = vi.fn((id: number) => frames.delete(id));
  vi.stubGlobal('requestAnimationFrame', requestFrame);
  vi.stubGlobal('cancelAnimationFrame', cancelFrame);
  vi.stubGlobal('performance', { now: () => 1000 });
  vi.stubGlobal('MutationObserver', class {
    observe() {}
  });
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    matchMedia: () => ({ matches: false })
  }));
  vi.stubGlobal('CSS', { escape: (id: string) => id });

  const heading = { scrollIntoView: vi.fn() };
  const scroller = Object.assign(new EventTarget(), {
    scrollHeight: 500,
    clientHeight: 100,
    scrollTop: 100,
    getBoundingClientRect: vi.fn(() => ({ top: 0 })),
    querySelector: vi.fn(() => heading)
  });
  const marker = {
    getAttribute: (name: string) => name === 'data-source-line' ? '0' : '20',
    getBoundingClientRect: vi.fn(() => ({ top: -scroller.scrollTop, height: 400 }))
  };
  const markerRoot = { querySelectorAll: vi.fn(() => [marker]) };
  const postPreviewScroll = vi.fn();
  const controller = new ScrollSyncController(
    scroller as unknown as HTMLElement,
    markerRoot as unknown as HTMLElement,
    { postPreviewScroll }
  );

  return {
    controller, scroller, marker, markerRoot, heading,
    requestFrame, cancelFrame, frames, postPreviewScroll,
    scroll() { scroller.dispatchEvent(new Event('scroll')); },
    flushFrame() {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(1000);
    }
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ScrollSyncController', () => {
  it('does no preview-scroll scheduling or geometry work before sync is enabled', () => {
    const fixture = createScrollFixture();

    for (let i = 0; i < 60; i += 1) fixture.scroll();
    fixture.flushFrame();

    expect(fixture.requestFrame).not.toHaveBeenCalled();
    expect(fixture.markerRoot.querySelectorAll).not.toHaveBeenCalled();
    expect(fixture.scroller.getBoundingClientRect).not.toHaveBeenCalled();
    expect(fixture.marker.getBoundingClientRect).not.toHaveBeenCalled();
    expect(fixture.scroller.scrollTop).toBe(100);
    expect(fixture.postPreviewScroll).not.toHaveBeenCalled();
  });

  it('cancels a pending scroll frame when sync is disabled', () => {
    const fixture = createScrollFixture();
    fixture.controller.setEnabled(true);
    fixture.scroll();
    expect(fixture.frames.size).toBe(1);

    fixture.controller.setEnabled(false);
    fixture.scroll();
    fixture.flushFrame();

    expect(fixture.cancelFrame).toHaveBeenCalledWith(1);
    expect(fixture.frames.size).toBe(0);
    expect(fixture.requestFrame).toHaveBeenCalledTimes(1);
    expect(fixture.markerRoot.querySelectorAll).not.toHaveBeenCalled();
    expect(fixture.scroller.getBoundingClientRect).not.toHaveBeenCalled();
    expect(fixture.marker.getBoundingClientRect).not.toHaveBeenCalled();
    expect(fixture.scroller.scrollTop).toBe(100);
    expect(fixture.postPreviewScroll).not.toHaveBeenCalled();
  });

  it('accepts host-approved editor scrolling before the rendered setting enables sync', () => {
    const fixture = createScrollFixture();
    fixture.controller.setEnabled(false);

    fixture.controller.applyEditorScroll(0.9, 10);

    expect(fixture.scroller.scrollTop).toBe(200);
    expect(fixture.marker.getBoundingClientRect).toHaveBeenCalledTimes(1);
    fixture.scroll();
    fixture.flushFrame();
    expect(fixture.requestFrame).not.toHaveBeenCalled();
    expect(fixture.postPreviewScroll).not.toHaveBeenCalled();

    fixture.controller.setEnabled(true);
    expect(fixture.scroller.scrollTop).toBe(200);
    expect(fixture.marker.getBoundingClientRect).toHaveBeenCalledTimes(1);
  });

  it('resumes source-line mapping after sync is re-enabled', () => {
    const fixture = createScrollFixture();
    fixture.controller.setEnabled(true);
    fixture.scroll();
    fixture.flushFrame();
    expect(fixture.postPreviewScroll).toHaveBeenLastCalledWith(0.25, 5);

    fixture.controller.setEnabled(false);
    fixture.scroller.scrollTop = 200;
    fixture.scroll();
    fixture.flushFrame();
    expect(fixture.marker.getBoundingClientRect).toHaveBeenCalledTimes(1);
    expect(fixture.postPreviewScroll).toHaveBeenCalledTimes(1);

    fixture.controller.setEnabled(true);
    fixture.scroll();
    fixture.flushFrame();
    expect(fixture.postPreviewScroll).toHaveBeenLastCalledWith(0.5, 10);
    expect(fixture.postPreviewScroll).toHaveBeenCalledTimes(2);
    expect(fixture.cancelFrame).not.toHaveBeenCalled();

    fixture.controller.applyEditorScroll(0.9, 15);
    expect(fixture.scroller.scrollTop).toBe(300);
  });

  it('keeps explicit heading navigation available with sync disabled', () => {
    const fixture = createScrollFixture();

    fixture.controller.scrollHeadingIntoView('section');

    expect(fixture.scroller.querySelector).toHaveBeenCalledWith('#section');
    expect(fixture.heading.scrollIntoView).toHaveBeenCalledWith({
      block: 'start', behavior: 'smooth'
    });
    expect(fixture.markerRoot.querySelectorAll).not.toHaveBeenCalled();
    expect(fixture.postPreviewScroll).not.toHaveBeenCalled();
  });
});
