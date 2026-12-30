// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createClient, MatrixEvent, Room as MatrixRoom } from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { applyAiText, prepareAiTarget } from '../composer/aiEdit/slateAiEdit';
import {
  getMsgDraftStorageKey,
  getRoomInputDraftKey,
  readStoredMsgDraft,
  restoreTextToDraft,
} from '../composer/roomInputDrafts';
import { ClientConfigProvider } from '../config/useClientConfig';
import { toPlainText } from '../editor/output';
import { createParagraphElement } from '../editor/utils';
import { threadForkDraftId } from '../event-store/threads/threadFork';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { AutoDiscoveryInfoProvider } from '../matrix/hooks/useAutoDiscoveryInfo';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { RoomProvider, useRoom } from '../matrix/hooks/useRoom';
import { destinationNoticeAtom } from '../navigation/destinationNotice';
import { createUnsavedAnswers, UnsavedAnswersContext } from '../navigation/unsavedMessageAnswers';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { secondThreadStorageKey } from '../preferences/accountStorageKeys';
import { settingsAtom } from '../preferences/settings';
import { useHistoryStackRecorder } from '../routes/historyStack';
import { getHomeRoomPath, withSearchParam } from '../routes/pathUtils';
import { withRoomThreadExitTargetState } from '../routes/roomNavigateState';
import { useStartThreadFork } from '../threads/fork/useStartThreadFork';
import type { RoomTimelineProps } from '../timeline/RoomTimeline';
import { Room } from './Room';

const ME = '@gardener:example.org';
const ROOM = '!greenhouse:example.org';
const REF = { threadId: '$greenhouse', eventId: '$reply' };
const NEXT_REPLY = '$potting-notes';
const OTHER = '$orchard';
const OTHER_ROOM = '!orchard:example.org';
const SPACE = '!gardeners:example.org';
const SENT_FORK = '$new-fork';
const QUOTE = 'The fern needs shade.\nMist the leaves.';
const editors = new Set<Editor>();

vi.mock('../editor/Editor', async (original) => {
  const real = await original<typeof import('../editor/Editor')>();
  return {
    ...real,
    CustomEditor: (props: Parameters<typeof real.CustomEditor>[0]) => {
      editors.add(props.editor);
      return <real.CustomEditor {...props} />;
    },
  };
});

vi.mock('../event-store/engine/engineContext', () => ({
  useSyncEngine: () => ({ noteRoomFocused: () => undefined, clearRoomFocus: () => undefined }),
}));
vi.mock('../approvals/ThreadApprovalProvider', async (original) => ({
  ...(await original<typeof import('../approvals/ThreadApprovalProvider')>()),
  ThreadApprovalProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../matrix/createRoom', () => ({ ensureActiveRunsPowerLevel: async () => undefined }));
vi.mock('../navigation/useRoomViewMode', () => ({
  useRoomViewMode: () => ({ viewMode: 'threaded', setViewMode: () => undefined }),
}));
vi.mock('./RoomViewHeader', () => ({ RoomViewHeader: () => null }));
vi.mock('../timeline/RoomMessageAnnouncer', () => ({ RoomMessageAnnouncer: () => null }));
vi.mock('../timeline/RoomTimeline', () => ({ RoomTimeline: TestTimeline }));

function TestTimeline({ threadId, forkAt, threadHeader, onAskOnTheSide }: RoomTimelineProps) {
  const startFork = useStartThreadFork(useRoom());
  return (
    <>
      {threadHeader}
      {threadId && <p data-testid={forkAt ? 'fork-timeline' : 'live-timeline'}>{threadId}</p>}
      {threadId === REF.threadId && !forkAt && (
        <button type="button" onClick={() => startFork(REF)}>
          Fork from here
        </button>
      )}
      {threadId && onAskOnTheSide && (
        <>
          <button
            type="button"
            onClick={() =>
              onAskOnTheSide(
                { threadId, eventId: threadId === REF.threadId ? REF.eventId : threadId },
                QUOTE
              )
            }
          >
            Ask on the side
          </button>
        </>
      )}
    </>
  );
}

function Page() {
  useHistoryStackRecorder(undefined);
  return <Room />;
}

const composer = (pane: HTMLElement) =>
  pane.querySelector<HTMLElement>('[data-editable-name="RoomInput"]');

let router: ReturnType<typeof createBrowserRouter> | undefined;
async function openRoom({
  pick,
  pickRoom = ROOM,
  width = 1280,
  overview = false,
  encrypted = false,
}: {
  pick?: string;
  pickRoom?: string;
  width?: number;
  overview?: boolean;
  encrypted?: boolean;
} = {}) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  const sentMessages: unknown[] = [];
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: ME,
    accessToken: 'room-test-access-token',
    fetchFn: async (input, init) => {
      if (init?.method === 'PUT' && String(input).includes('/send/m.room.message/')) {
        sentMessages.push(JSON.parse(String(init.body)));
        return Response.json({ event_id: SENT_FORK });
      }
      return Response.json({ chunk: [] });
    },
  });
  const room = new MatrixRoom(ROOM, mx, ME);
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: ROOM,
      event_id: '$create',
      sender: ME,
      type: 'm.room.create',
      state_key: '',
      content: { creator: ME, room_version: '10' },
    }),
    ...(encrypted
      ? [
          new MatrixEvent({
            room_id: ROOM,
            event_id: '$encryption',
            sender: ME,
            type: 'm.room.encryption',
            state_key: '',
            content: { algorithm: 'm.megolm.v1.aes-sha2' },
          }),
        ]
      : []),
  ]);
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  expect(room.hasEncryptionStateEvent()).toBe(encrypted);
  for (const [id, body] of [
    [REF.threadId, 'Greenhouse plan'],
    [OTHER, 'Orchard plan'],
    [REF.eventId, QUOTE],
    [NEXT_REPLY, 'Use clay pots.'],
  ] as const) {
    room.addKnownEvent(
      new MatrixEvent({
        room_id: ROOM,
        event_id: id,
        sender: ME,
        type: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body,
          ...((id === REF.eventId || id === NEXT_REPLY) && {
            'm.relates_to': { rel_type: 'm.thread', event_id: REF.threadId },
          }),
        },
      })
    );
  }
  if (pick)
    localStorage.setItem(
      secondThreadStorageKey(ME),
      JSON.stringify({ roomId: pickRoom, rootId: pick })
    );
  window.history.replaceState(
    overview
      ? {
          usr: withRoomThreadExitTargetState(undefined, {
            roomId: ROOM,
            threadId: REF.threadId,
            exitPath: '/threads/',
            returnToOrigin: true,
          }),
        }
      : null,
    '',
    withSearchParam(getHomeRoomPath(ROOM), { threadId: REF.threadId })
  );
  const store = createStore();
  const keptRoom = new MatrixRoom(OTHER_ROOM, mx, ME);
  if (pickRoom === OTHER_ROOM) {
    keptRoom.updateMyMembership('join');
    mx.store.storeRoom(keptRoom);
    keptRoom.addKnownEvent(
      new MatrixEvent({
        room_id: OTHER_ROOM,
        event_id: OTHER,
        sender: ME,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'Orchard plan' },
      })
    );
    const space = new MatrixRoom(SPACE, mx, ME);
    space.updateMyMembership('join');
    space.currentState.setStateEvents([
      new MatrixEvent({
        room_id: SPACE,
        type: 'm.room.create',
        state_key: '',
        sender: ME,
        content: { type: 'm.space' },
      }),
    ]);
    mx.store.storeRoom(space);
    store.set(roomToParentsAtom, {
      type: 'PUT',
      parent: SPACE,
      children: [OTHER_ROOM],
      chatRoom: false,
    });
  }
  store.set(settingsAtom, { ...store.get(settingsAtom), isPeopleDrawer: false });
  restoreTextToDraft(store, getRoomInputDraftKey(ME, ROOM, REF.threadId), [
    createParagraphElement('Keep the original plan'),
  ]);
  restoreTextToDraft(store, getRoomInputDraftKey(ME, ROOM, threadForkDraftId(REF)), [
    createParagraphElement('Keep the ordinary fork'),
  ]);
  restoreTextToDraft(store, forkDraftKey, [createParagraphElement('Keep the unsent question')]);
  const nextRouter = createBrowserRouter([
    { path: '/home/:roomIdOrAlias/:eventId?', element: <Page /> },
    { path: '/threads/', element: <h1>All threads</h1> },
    {
      path: '/:spaceIdOrAlias/:roomIdOrAlias/:eventId?',
      element: (
        <RoomProvider value={keptRoom}>
          <Page />
        </RoomProvider>
      ),
    },
  ]);
  router = nextRouter;
  const unsaved = createUnsavedAnswers();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    render(
      <Provider store={store}>
        <UnsavedAnswersContext value={unsaved}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <MatrixClientProvider value={mx}>
              <RoomProvider value={room}>
                <ClientConfigProvider value={{}}>
                  <AutoDiscoveryInfoProvider
                    value={{ 'm.homeserver': { base_url: 'https://example.org' } }}
                  >
                    <QueryClientProvider client={queryClient}>
                      <RouterProvider router={nextRouter} />
                    </QueryClientProvider>
                  </AutoDiscoveryInfoProvider>
                </ClientConfigProvider>
              </RoomProvider>
            </MatrixClientProvider>
          </ScreenSizeProvider>
        </UnsavedAnswersContext>
      </Provider>
    )
  );
  return { sentMessages, store, unsaved };
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  cleanup();
  editors.clear();
  router?.dispose();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const search = () => new URLSearchParams(window.location.search);
const click = (pane: HTMLElement, name: string) =>
  act(async () => fireEvent.click(within(pane).getByRole('button', { name })));

it.each([undefined, OTHER])(
  'asks in the main column without changing the pin (%s)',
  async (pick) => {
    await openRoom({ pick });
    const main = screen.getByTestId('thread-column');
    const saved = localStorage.getItem(secondThreadStorageKey(ME));
    const side = screen.queryByTestId('second-thread-panel');
    await click(main, 'Ask on the side');
    expect(search().get('forkAt')).toBe(REF.eventId);
    const draft = composer(main);
    expect(
      Array.from(draft?.querySelectorAll('blockquote > p') ?? [], (line) => line.textContent)
    ).toEqual(QUOTE.split('\n'));
    expect(draft?.textContent).toContain('Keep the unsent question');
    expect(draft?.textContent).not.toContain('Keep the ordinary fork');
    await waitFor(() => expect(document.activeElement).toBe(draft));
    expect(screen.queryByTestId('second-thread-panel')).toBe(side);
    expect(localStorage.getItem(secondThreadStorageKey(ME))).toBe(saved);
    if (side) expect(within(side).getByTestId('live-timeline').textContent).toBe(pick);
  }
);

it.each([
  { pin: 'its hidden source', pick: REF.threadId, shown: undefined },
  { pin: 'an unrelated thread', pick: OTHER, shown: OTHER },
])('leaves the side pane alone with $pin pinned, also after sending', async ({ pick, shown }) => {
  await openRoom({ pick });
  const main = screen.getByTestId('thread-column');
  const saved = localStorage.getItem(secondThreadStorageKey(ME));
  const expectPane = () => {
    const pane = screen.queryByTestId('second-thread-panel');
    expect(pane && within(pane).getByTestId('live-timeline').textContent).toBe(shown ?? null);
    expect(localStorage.getItem(secondThreadStorageKey(ME))).toBe(saved);
  };
  expectPane();
  await click(main, 'Ask on the side');
  expect(search().get('forkAt')).toBe(REF.eventId);
  expectPane();
  await click(main, 'Send message');
  await waitFor(() => expect(search().get('threadId')).toBe(SENT_FORK));
  expectPane();
  // A question about the question still has the same thread hidden.
  await click(main, 'Ask on the side');
  expect(search().get('forkAt')).toBe(SENT_FORK);
  expectPane();
});

it('checks unsaved edits before inserting the quote', async () => {
  const { store, unsaved } = await openRoom({ width: 480 });
  const main = screen.getByTestId('thread-column');
  store.set(unsaved, [{ id: 'edit', kind: 'transient' }]);
  await click(main, 'Ask on the side');
  expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
  expect(search().has('forkAt')).toBe(false);
  expect(toPlainText(readStoredMsgDraft(forkDraftKey))).toBe('Keep the unsent question');
});

it.each([false, true])('returns to the parent after Ask (sent: %s)', async (send) => {
  const { sentMessages } = await openRoom({ overview: true, width: 480 });
  const main = screen.getByTestId('thread-column');
  const before = window.location.href;
  await click(main, 'Ask on the side');
  if (send) {
    await click(main, 'Send message');
    await waitFor(() => expect(search().get('threadId')).toBe(SENT_FORK));
    expect(sentMessages).toEqual([
      expect.objectContaining({
        'io.mindroom.fork': { thread_id: REF.threadId, event_id: REF.eventId, kind: 'side' },
      }),
    ]);
  }
  await click(main, 'Back');
  await waitFor(() => expect(window.location.href).toBe(before));
  expect(composer(main)?.textContent).toBe('Keep the original plan');
});

it('asks from the kept thread without moving or replacing it', async () => {
  await openRoom({ pick: OTHER });
  const side = screen.getByTestId('second-thread-panel');
  const liveComposer = composer(side);
  const ask = within(side).getByRole('button', { name: 'Ask on the side' });
  await act(async () => fireEvent.click(ask));
  expect(new URLSearchParams(window.location.search).get('forkAt')).toBe(OTHER);
  const draft = composer(screen.getByTestId('thread-column'));
  expect(draft?.querySelector('blockquote')?.textContent).toContain('The fern needs shade.');
  expect(composer(side)).toBe(liveComposer);
  await waitFor(() => expect(document.activeElement).toBe(draft));
});

it('hides Ask in a different-room kept thread while a fork with staged work is open', async () => {
  await openRoom({ overview: true, pick: OTHER, pickRoom: OTHER_ROOM });
  const main = screen.getByTestId('thread-column');
  const side = screen.getByTestId('second-thread-panel');
  expect(within(side).getByTestId('live-timeline').textContent).toBe(OTHER);
  expect(within(side).getByRole('button', { name: 'Ask on the side' })).toBeTruthy();

  await act(async () =>
    fireEvent.click(within(main).getByRole('button', { name: 'Ask on the side' }))
  );
  const file = new File(['Water after repotting.'], 'fern-notes.txt', { type: 'text/plain' });
  await act(async () =>
    fireEvent.drop(main.querySelector('[data-room-area]')!, {
      dataTransfer: { types: ['Files'], files: [file] },
    })
  );
  expect(await within(main).findByTitle(file.name, {}, { timeout: 3000 })).toBeTruthy();
  expect(within(side).queryByRole('button', { name: 'Ask on the side' })).toBeNull();
});

const forkDraftKey = getRoomInputDraftKey(ME, ROOM, threadForkDraftId({ ...REF, kind: 'side' }));

async function askInComposer(encrypted: boolean) {
  await openRoom({ encrypted });
  const main = screen.getByTestId('thread-column');
  await act(async () =>
    fireEvent.click(within(main).getByRole('button', { name: 'Ask on the side' }))
  );
  const input = composer(main)!;
  expect(input.querySelector('blockquote')?.textContent).toBe(QUOTE.replace('\n', ''));
  return { input, editor: editorFor(input) };
}

const editorFor = (input: HTMLElement) =>
  [...editors].findLast((candidate) => {
    try {
      return ReactEditor.toDOMNode(candidate, candidate) === input;
    } catch {
      return false;
    }
  })!;

it('stores nothing when replacing a selection from an own line into an encrypted quote', async () => {
  const { input, editor } = await askInComposer(true);
  await act(async () => {
    Transforms.select(editor, {
      anchor: { path: [0, 0], offset: 'Keep the '.length },
      focus: { path: [1, 0, 0], offset: 'The fern '.length },
    });
    Editor.insertText(editor, 'a new note ');
  });
  expect(input.textContent).toContain('a new note');
  expect(input.textContent).toContain('needs shade.');
  expect(localStorage.getItem(getMsgDraftStorageKey(forkDraftKey))).toBeNull();
});

it('keeps the edited note in memory while the encrypted quote remains', async () => {
  const { input, editor } = await askInComposer(true);
  expect(prepareAiTarget(editor, Editor.range(editor, [1, 0]))).toEqual({
    problem: 'uneditable',
  });
  await act(async () => {
    Transforms.select(editor, Editor.end(editor, []));
    Editor.insertText(editor, 'rough note');
    const range = Editor.range(editor, [editor.children.length - 1]);
    const target = prepareAiTarget(editor, range);
    if (target.problem) throw new Error(target.problem);
    expect(target.text.context_before.trim()).toBe('Keep the unsent question');
    applyAiText(editor, target.range, 'Clearer note');
  });
  expect(input.querySelector('blockquote')?.textContent).toBe(QUOTE.replace('\n', ''));
  expect(input.textContent).toContain('Clearer note');
  expect(localStorage.getItem(getMsgDraftStorageKey(forkDraftKey))).toBeNull();
});
