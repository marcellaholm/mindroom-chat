// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, NotificationCountType, Room } from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { expect, it } from 'vitest';
import { isRenderableEvent } from '../event-store/timeline/roomTimelineEvents';
import { roomToUnreadAtom } from '../matrix/state/roomToUnread';
import { ignoredThreadsAccountAtom } from '../preferences/roamingIgnoredThreads';
import {
  getRoomTimelineUnreadDestination,
  useRoomTimelineUnreadDestination,
} from './roomTimelineUnread';

const eligible = (room: Room) => (event: MatrixEvent) =>
  isRenderableEvent(event, room, undefined, new Set(), false, false, false);

it.each([true, false])(
  'keeps the Classic actions for ignored unread with inLiveTimeline=%s',
  (inLiveTimeline) => {
    const userId = '@reader:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId });
    const room = new Room('!room:example.org', mx, userId);
    room.updateMyMembership('join');
    const rootId = '$ignored';
    room.setThreadUnreadNotificationCount(rootId, NotificationCountType.Total, 1);
    const store = createStore();
    store.set(ignoredThreadsAccountAtom, {
      userId,
      rooms: { [room.roomId]: { [rootId]: { ignored_at: 2, watermark_ts: 1 } } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <Provider store={store}>{children}</Provider>
    );
    const unreadInfo = { readUptoEventId: '$read', inLiveTimeline, scrollTo: false };
    const { result, rerender } = renderHook(
      ({ classic }) =>
        useRoomTimelineUnreadDestination(mx, room, unreadInfo, classic, eligible(room)),
      { wrapper, initialProps: { classic: false } }
    );

    expect(result.current).toBeUndefined();
    rerender({ classic: true });
    expect(result.current).toBe(unreadInfo);

    act(() => room.setThreadUnreadNotificationCount(rootId, NotificationCountType.Total, 0));
    expect(result.current).toBeUndefined();
    expect(store.get(roomToUnreadAtom).has(room.roomId)).toBe(false);
  }
);

const makeRoom = async () => {
  const userId = '@reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room('!room:example.org', mx, userId);
  const message = (id: string, ts: number, relatesTo?: Record<string, string>) =>
    new MatrixEvent({
      event_id: id,
      room_id: room.roomId,
      sender: '@peer:example.org',
      origin_server_ts: ts,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: id, 'm.relates_to': relatesTo },
    });
  const add = (...events: MatrixEvent[]) => room.addLiveEvents(events, { addToState: false });
  const receipt = (id: string, ts: number, threadId?: string) =>
    room.addReceipt(
      new MatrixEvent({
        room_id: room.roomId,
        type: 'm.receipt',
        content: { [id]: { 'm.read': { [userId]: { ts, thread_id: threadId } } } },
      })
    );
  await add(message('$old', 1), message('$latest', 2));
  return { room, add, message, receipt };
};

const retained = { readUptoEventId: '$old', inLiveTimeline: true, scrollTo: false };

it('keeps a usable divider when an edit is the only main event after a remote receipt', async () => {
  const { room, add, message, receipt } = await makeRoom();
  await add(message('$edit', 3, { rel_type: 'm.replace', event_id: '$latest' }));
  receipt('$latest', 4, 'main');
  expect(getRoomTimelineUnreadDestination(room, retained, true, eligible(room))).toBe(retained);
  await add(message('$new', 5));
  expect(
    getRoomTimelineUnreadDestination(room, retained, true, eligible(room))?.readUptoEventId
  ).toBe('$latest');
});

it('keeps the main divider after an unthreaded receipt on an already-read reply', async () => {
  const { room, add, message, receipt } = await makeRoom();
  const root = message('$t1', 3);
  const reply = message('$r1', 4, { rel_type: 'm.thread', event_id: '$t1' });
  await add(root, message('$t2', 5));
  room.createThread('$t1', root, [reply], false);
  receipt('$r1', 6);
  await add(message('$r2', 7, { rel_type: 'm.thread', event_id: '$t2' }));
  expect(getRoomTimelineUnreadDestination(room, retained, true, eligible(room))).toBe(retained);
});

it('keeps an unloaded main-receipt target fetchable', async () => {
  const { room, receipt } = await makeRoom();
  receipt('$unloaded', 3, 'main');
  expect(getRoomTimelineUnreadDestination(room, retained, true, eligible(room))).toMatchObject({
    readUptoEventId: '$unloaded',
    inLiveTimeline: false,
  });
});
