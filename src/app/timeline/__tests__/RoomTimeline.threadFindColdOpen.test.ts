// @vitest-environment jsdom
import React from 'react';
import { Direction } from 'matrix-js-sdk';
import { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hydrateCachedLongText } from '../../event-store/cache/attachmentRepository';
import { withLongTextSidecarMetadata } from '../../matrix/protocol/longText';
import { useFindTarget } from '../../shortcuts/findTarget';
import type { useTimelineFind } from '../find/useTimelineFind';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  makeEvent,
  makeRoom,
  makeThread,
  makeTimeline,
  matrixClientMock,
  roomTimelineVirtualizerState,
  scrollType,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';

vi.mock('../../shortcuts/findTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shortcuts/findTarget')>()),
  useFindTarget: vi.fn(),
}));

vi.mock(import('../../event-store/cache/attachmentRepository'), async (importOriginal) => ({
  ...(await importOriginal()),
  hydrateCachedLongText: vi.fn(),
}));

importBeforeTests(() => import('../RoomTimeline'));

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

let renderer: ReturnType<typeof create> | undefined;

afterEach(async () => {
  vi.useRealTimers();
  if (renderer) {
    await act(async () => {
      renderer?.unmount();
      await flushAsyncWork(2);
    });
  }
  renderer = undefined;
  delete (threadRenderStateMock as { loadedReplyCount?: number }).loadedReplyCount;
  vi.mocked(useFindTarget).mockClear();
});

describe('ThreadTimeline Find during cold open', () => {
  it('waits for initialBackwardLoading instead of stopping auto-pagination when the first SDK page replaces the live timeline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame'] });
    const { RoomTimeline } = await import('../RoomTimeline');
    const { TimelineViewport } = await import('../TimelineViewport');

    const threadId = '$root';
    const root = makeEvent(threadId, {
      ts: 1,
      isThreadRoot: true,
      content: { msgtype: 'm.text', body: 'thread root' },
    });
    Object.assign(root, {
      getServerAggregatedRelation: (type: string) =>
        type === 'm.thread' ? { count: 3 } : undefined,
    });
    const olderNeedle = makeEvent('$reply-1', {
      ts: 2,
      threadRootId: threadId,
      relation: { rel_type: 'm.thread', event_id: threadId },
      content: { msgtype: 'm.text', body: 'hidden needle in older page' },
    });
    const middleReply = makeEvent('$reply-2', {
      ts: 3,
      threadRootId: threadId,
      relation: { rel_type: 'm.thread', event_id: threadId },
      content: { msgtype: 'm.text', body: 'middle reply' },
    });
    const latestReply = makeEvent('$reply-3', {
      ts: 4,
      threadRootId: threadId,
      relation: { rel_type: 'm.thread', event_id: threadId },
      content: { msgtype: 'm.text', body: 'latest reply' },
    });

    const syncRenderEvents = (events: ReturnType<typeof makeEvent>[]) => {
      threadRenderStateMock.threadEvents = events;
      threadRenderStateMock.ownThreadEvents = events;
      threadRenderStateMock.threadEventIndexMapRef.current = new Map(
        events.map((event, index) => [event.getId(), index])
      );
      (threadRenderStateMock as { loadedReplyCount?: number }).loadedReplyCount = Math.max(
        0,
        events.length - 1
      );
    };

    const initialLiveTimeline = makeTimeline([latestReply], { backwardToken: null });
    const replacementLiveTimeline = makeTimeline([middleReply, latestReply], {
      backwardToken: 'tok-page-2',
    });
    let activeLiveTimeline = initialLiveTimeline;

    const threadTimelineSet = {
      getLiveTimeline: () => activeLiveTimeline,
      getTimelines: () => [activeLiveTimeline],
      getTimelineForEvent: (id: string) =>
        activeLiveTimeline.getEvents().some((event) => event.getId() === id)
          ? activeLiveTimeline
          : undefined,
    };
    Object.assign(initialLiveTimeline, { getTimelineSet: () => threadTimelineSet });
    Object.assign(replacementLiveTimeline, { getTimelineSet: () => threadTimelineSet });

    const initDeferred = deferred<void>();
    const thread = {
      id: threadId,
      rootEvent: root,
      events: [latestReply],
      initialEventsFetched: false,
      initialize: vi.fn(() => initDeferred.promise),
      replayEvents: null as ReturnType<typeof makeEvent>[] | null,
      get timeline() {
        return activeLiveTimeline.getEvents();
      },
      length: 3,
      setEventMetadata: vi.fn(),
      flushPendingTimelineReset: vi.fn(),
      getUnfilteredTimelineSet: () => threadTimelineSet,
      lastReply: () => latestReply,
      on: vi.fn(),
      removeListener: vi.fn(),
    };

    syncRenderEvents([root, latestReply]);
    const room = makeRoom({ liveEvents: [root], threads: [thread] });

    matrixClientMock.paginateEventTimeline.mockImplementation(async (timeline) => {
      if (timeline === initialLiveTimeline) {
        // Simulates joining the SDK's in-flight first-page initialization which replaces liveTimeline.
        await initDeferred.promise;
        return true;
      }
      if (timeline === replacementLiveTimeline) {
        replacementLiveTimeline.getEvents().unshift(olderNeedle);
        thread.events = [olderNeedle, middleReply, latestReply];
        replacementLiveTimeline.setPaginationToken(null, Direction.Backward);
        syncRenderEvents([root, olderNeedle, middleReply, latestReply]);
        return false;
      }
      return false;
    });

    const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
    await act(async () => {
      renderer = create(
        React.createElement(ControlledRoomTimeline, {
          room,
          threadId,
          extraProps: { findEnabled: true },
        })
      );
      await flushAsyncWork(10);
    });

    const getFind = () =>
      renderer!.root.findByType(TimelineViewport).props.find as ReturnType<
        typeof useTimelineFind
      >;

    // Open Find and enter a query while initialBackwardLoading is still true.
    const target = vi.mocked(useFindTarget).mock.lastCall?.[0];
    act(() => {
      expect(target?.handlers.open()).toBe(true);
    });
    act(() => {
      getFind().bar.onQueryChange('needle');
    });

    // Advance past useFindOlderHistory's 80ms debounce while the first SDK page is still in flight.
    await act(async () => {
      vi.advanceTimersByTime(150);
      getFind().bar.onLoadOlder?.();
      await flushAsyncWork(5);
    });

    expect(getFind().bar.searchingOlder).toBe(true);
    expect(getFind().bar.loadingOlder).toBe(true);
    expect(matrixClientMock.paginateEventTimeline).not.toHaveBeenCalled();

    // First SDK page finishes: SDK replaces the live EventTimeline and exposes a backward cursor.
    await act(async () => {
      activeLiveTimeline = replacementLiveTimeline;
      thread.initialEventsFetched = true;
      thread.events = [middleReply, latestReply];
      syncRenderEvents([root, middleReply, latestReply]);
      initDeferred.resolve();
      await flushAsyncWork(15);
    });

    // Auto-pagination must continue into page 2 and locate the older match.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
      await flushAsyncWork(15);
    });

    expect(matrixClientMock.paginateEventTimeline).toHaveBeenCalledTimes(1);
    expect(matrixClientMock.paginateEventTimeline).toHaveBeenCalledWith(
      replacementLiveTimeline,
      expect.objectContaining({ backwards: true })
    );
    expect(getFind().bar.matchCount).toBe(1);
    expect(getFind().revealRequest?.eventId).toBe('$reply-1');
    expect(getFind().bar.searchingOlder).toBe(false);
    expect(getFind().bar.loadingOlder).toBe(false);
  });

  it('jumps to an offscreen match entered while the opening sidecar holds the rows', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { TimelineViewport } = await import('../TimelineViewport');
    vi.useFakeTimers();

    const threadId = '$root';
    const root = makeEvent(threadId, { ts: 1, isThreadRoot: true });
    const replies = Array.from({ length: 21 }, (_, i) =>
      makeEvent(`$reply-${i}`, {
        ts: i + 2,
        threadRootId: threadId,
        relation: { rel_type: 'm.thread', event_id: threadId },
        content:
          i === 20
            ? withLongTextSidecarMetadata(
                { body: 'latest preview', msgtype: 'm.file', url: 'mxc://example.org/find-tail' },
                50_000
              )
            : { body: i === 0 ? 'offscreen needle' : 'reply', msgtype: 'm.text' },
      })
    );
    const thread = makeThread(threadId, root, replies);
    thread.initialEventsFetched = true;
    const room = makeRoom({ liveEvents: [root], threads: [thread] });
    const rows = [root, ...replies];
    threadRenderStateMock.threadEvents = rows;
    threadRenderStateMock.threadEventIndexMapRef.current = new Map(
      rows.map((event, index) => [event.getId(), index])
    );

    const sidecar = deferred<Record<string, unknown>>();
    vi.mocked(hydrateCachedLongText).mockReturnValueOnce(sidecar.promise);
    const { scrollToIndexMock } = roomTimelineVirtualizerState;
    roomTimelineVirtualizerState.virtualIndexes = [rows.length - 2, rows.length - 1];
    const scroller = document.createElement('div');
    const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
    await act(async () => {
      renderer = create(
        React.createElement(ControlledRoomTimeline, {
          room,
          threadId,
          extraProps: { findEnabled: true },
        }),
        { createNodeMock: (element) => (element.type === scrollType ? scroller : null) }
      );
      await flushAsyncWork(10);
    });
    const getFind = () =>
      renderer!.root.findByType(TimelineViewport).props.find as ReturnType<typeof useTimelineFind>;

    expect(hydrateCachedLongText).toHaveBeenCalledOnce();
    expect(roomTimelineVirtualizerState.lastOptions?.count).toBe(0);
    act(() => {
      expect(vi.mocked(useFindTarget).mock.lastCall?.[0].handlers.open()).toBe(true);
    });
    act(() => getFind().bar.onQueryChange('needle'));

    expect(getFind().bar.matchCount).toBe(0);
    expect(getFind().revealRequest).toBeUndefined();
    expect(scrollToIndexMock).not.toHaveBeenCalled();

    await act(async () => {
      sidecar.resolve({ body: 'latest full text', msgtype: 'm.text' });
      await flushAsyncWork(10);
    });
    expect(roomTimelineVirtualizerState.lastOptions?.count).toBe(rows.length);
    expect(getFind().bar.matchCount).toBe(1);
    expect(getFind().revealRequest?.eventId).toBe('$reply-0');
    expect(scrollToIndexMock).toHaveBeenCalledExactlyOnceWith(1, { align: 'center' });
  });
});
