import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hydrateCachedLongText } from '../event-store/cache/attachmentRepository';
import { clearLongTextHydrationCache, hydrateLongTextSource } from '../matrix/protocol/longText';
import { useThreadOpeningLongText } from './useThreadOpeningLongText';

vi.mock('../event-store/cache/attachmentRepository', async (original) => ({
  ...(await original<typeof import('../event-store/cache/attachmentRepository')>()),
  hydrateCachedLongText: vi.fn<typeof hydrateCachedLongText>(),
}));

const reply = (index: number, sidecar = false) =>
  new MatrixEvent({
    event_id: `$${index}`,
    room_id: '!room:example.org',
    type: 'm.room.message',
    content: {
      msgtype: sidecar ? 'm.file' : 'm.text',
      body: `Reply ${index}`,
      ...(sidecar && {
        url: `mxc://example.org/reply-${index}`,
        info: { mimetype: 'application/json' },
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      }),
    },
  });

const rows = [
  reply(0, true),
  ...Array.from({ length: 11 }, (_, index) => reply(index + 1, index === 0)),
];
const isHidden = (row: MatrixEvent) => !['$0', '$11'].includes(row.getId() ?? '');
const timelineSetFor = () => undefined;
const mx = {} as MatrixClient;

const setup = () => {
  let renderer: ReactTestRenderer | undefined;
  let held: boolean | undefined;
  function View(props: Partial<Parameters<typeof useThreadOpeningLongText>[0]>) {
    held = useThreadOpeningLongText({
      visit: 'thread',
      opensAtLatest: true,
      hasClosedTurns: true,
      firstPaint: { deadline: 600, wasTried: () => false },
      rows,
      mx,
      timelineSetFor,
      isHidden,
      revision: '0',
      ...props,
    });
    return null;
  }
  return {
    update: (props: Parameters<typeof View>[0] = {}) =>
      act(() => {
        if (renderer) renderer.update(<View {...props} />);
        else renderer = create(<View {...props} />);
      }),
    held: () => held,
    close: () => act(() => renderer?.unmount()),
  };
};

const hydrate = vi.mocked(hydrateCachedLongText);

describe('useThreadOpeningLongText', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    clearLongTextHydrationCache();
    hydrate.mockReset().mockReturnValue(new Promise(() => undefined));
  });

  afterEach(() => vi.useRealTimers());

  it('prepares the visible reply below the raw-tail cutoff but not the closed break body', async () => {
    let finish!: () => void;
    hydrate.mockImplementation((mx, source) =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }).then(() => hydrateLongTextSource(source, async () => '{"body":"Whole reply"}', mx))
    );
    const view = setup();
    try {
      view.update({ rows: [] });
      expect(view.held()).toBe(false);
      view.update();
      expect(view.held()).toBe(true);
      expect(hydrate.mock.calls.map(([, source]) => source.mxcUri)).toEqual([
        'mxc://example.org/reply-0',
      ]);
      await act(async () => finish());
      expect(view.held()).toBe(false);
      view.update({ visit: 'other', rows: [] });
      view.update();
      expect(view.held()).toBe(false);
      expect(hydrate).toHaveBeenCalledTimes(1);
    } finally {
      view.close();
    }
  });

  it('uses only the remaining open budget and bypasses the hold when there is another destination', () => {
    const view = setup();
    try {
      vi.advanceTimersByTime(450);
      view.update({ opensAtLatest: false });
      expect(view.held()).toBe(false);
      expect(hydrate).not.toHaveBeenCalled();
      view.update({ visit: 'at-latest' });
      expect(view.held()).toBe(true);
      act(() => {
        vi.advanceTimersByTime(149);
      });
      expect(view.held()).toBe(true);
      view.update({ visit: 'at-latest', opensAtLatest: false });
      expect(view.held()).toBe(false);
      view.update({ visit: 'new' });
      expect(view.held()).toBe(true);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(view.held()).toBe(false);
    } finally {
      view.close();
    }
  });
});
