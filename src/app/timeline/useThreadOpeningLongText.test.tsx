import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { useLayoutEffect } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { hydrateCachedLongText } from '../event-store/cache/attachmentRepository';
import type { ThreadOpening } from '../threads/open/threadSessionTypes';
import { useThreadOpeningLongText } from './useThreadOpeningLongText';

vi.mock('../event-store/cache/attachmentRepository', async (original) => ({
  ...(await original<typeof import('../event-store/cache/attachmentRepository')>()),
  hydrateCachedLongText: vi.fn(() => new Promise(() => undefined)),
}));

it('cancels holds across visits and admits replacement paint without hiding shown rows', () => {
  const mx = {} as MatrixClient;
  const runtime = { mx } as ThreadOpening['runtime'];
  const admit = vi.fn();
  const paint = { deadline: Date.now() + 600, admit };
  const rows = [
    new MatrixEvent({
      event_id: '$reply',
      type: 'm.room.message',
      content: {
        msgtype: 'm.file',
        body: 'Preview',
        url: 'mxc://example.org/long',
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      },
    }),
  ];
  const visible = () => false;
  const timelineSetFor = () => undefined;
  function View({ visit, opening }: { visit: string; opening?: ThreadOpening }) {
    const { held, present } = useThreadOpeningLongText({
      visit,
      opening,
      opensAtLatest: true,
      mx,
      rows,
      timelineSetFor,
      isHidden: visible,
      revision: '0',
    });
    useLayoutEffect(() => {
      if (!held) present();
    }, [held, present]);
    return <div>{held ? 'held' : 'admitted'}</div>;
  }
  let renderer!: ReactTestRenderer;
  const hydrate = vi.mocked(hydrateCachedLongText);
  act(() => {
    renderer = create(<View visit="thread" />);
  });
  try {
    expect(renderer.root.findByType('div').children).toEqual(['held']);
    expect(hydrate).not.toHaveBeenCalled();
    act(() =>
      renderer.update(<View visit="thread" opening={{ runtime, paint, historyPending: false }} />)
    );
    const signal = hydrate.mock.calls[0]?.[2];
    expect(signal?.aborted).toBe(false);
    act(() => renderer.update(<View visit="thread|fork" />));
    expect(signal?.aborted).toBe(true);
    expect(renderer.root.findByType('div').children).toEqual(['held']);
    const firstAdmit = vi.fn();
    act(() =>
      renderer.update(
        <View
          visit="thread|fork"
          opening={{ runtime, paint: { deadline: 0, admit: firstAdmit }, historyPending: false }}
        />
      )
    );
    expect(renderer.root.findByType('div').children).toEqual(['admitted']);
    expect(firstAdmit).toHaveBeenCalledOnce();
    expect(hydrate).toHaveBeenCalledOnce();
    expect(admit).not.toHaveBeenCalled();

    const replacementAdmit = vi.fn();
    act(() =>
      renderer.update(
        <View
          visit="thread|fork"
          opening={{ runtime, paint: { ...paint, admit: replacementAdmit }, historyPending: true }}
        />
      )
    );
    expect(replacementAdmit).toHaveBeenCalledOnce();
    expect(renderer.root.findByType('div').children).toEqual(['admitted']);
    act(() => renderer.update(<View visit="thread|fork" />));
    expect(renderer.root.findByType('div').children).toEqual(['admitted']);
  } finally {
    act(() => renderer.unmount());
  }
});
