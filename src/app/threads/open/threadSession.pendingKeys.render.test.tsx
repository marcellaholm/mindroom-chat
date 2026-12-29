import 'fake-indexeddb/auto';
import { useLayoutEffect, useMemo, useRef } from 'react';
import {
  createClient,
  EventType,
  KnownMembership,
  type MatrixEvent,
  MatrixEventEvent,
  RelationType,
  Room,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { Feature, ServerSupport } from 'matrix-js-sdk/lib/feature';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { getCacheProbeCounter } from '../../event-store/cache/cacheProbe';
import { saveThreadEventsToCacheCommitted } from '../../event-store/cache/db/cacheStoreSaves';
import * as threadReads from '../../event-store/cache/db/cacheStoreThreadReads';
import { peekThreadOpenSeedSnapshot } from '../../event-store/cache/threadOpenSeedCache';
import { createSyncEngine, scheduleReconcile } from '../../event-store/engine';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { useDecryptionRepaint } from '../../timeline/message-rendering/useDecryptionRepaint';
import { useThreadTimelineState } from '../../timeline/useThreadTimelineState';
import { deferred } from './test-utils/deferred';
import { createRendererCleanup, threadMessage } from './test-utils/threadOpenFixtures';
import type { ThreadOpenRuntime } from './threadSessionTypes';
import { useThreadSession } from './useThreadSession';

const exerciseThreadOpen = async (mode: 'latest' | 'permalink' | 'latest-interrupted') => {
  const interrupted = mode === 'latest-interrupted';
  const releaseRead = deferred<void>();
  const roomId = '!pending-open:example.org';
  const userId = '@reader:example.org';
  const threadId = '$root';
  const targeted = mode === 'permalink';
  const route = { roomId, threadId, ...(targeted && { eventId: '$recent' }) };
  const opens = targeted ? 4 : 2;
  const recent = threadMessage(roomId, '$recent', 3, { threadId }).event;
  const clear = threadMessage(roomId, '$older', 2, {
    threadId,
    sender: userId,
    body: 'Readable reply',
  }).event;
  const older = {
    ...clear,
    type: 'm.room.encrypted',
    unsigned: { transaction_id: 'confirmed-other-device' },
    content: {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'invented ciphertext',
      session_id: 'unavailable-session',
      'm.relates_to': clear.content?.['m.relates_to'],
    },
  };
  const root = threadMessage(roomId, threadId, 1, {
    unsigned: { 'm.relations': { 'm.thread': { count: 2, latest_event: recent } } },
  }).event;
  const firstPage = deferred<void>();
  const scanPage = Array.from({ length: opens }, () => deferred<void>());
  const attempts = targeted ? Array.from({ length: opens }, () => deferred<void>()) : [];
  let scanCount = 0;
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId,
    timelineSupport: true,
    fetchFn: async (input) => {
      const url = new URL(String(input));
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith(`/event/${threadId}`)) return Response.json(root);
      if (path.endsWith(`/relations/${threadId}/m.reference`)) return Response.json({ chunk: [] });
      if (path.endsWith(`/relations/${threadId}`)) {
        if (url.searchParams.get('from') === 'before-recent') {
          return Response.json({ chunk: [older] });
        }
        // Reconcile asks for 200; the SDK's normal first page has its own limit.
        if (url.searchParams.get('limit') === '200') {
          await scanPage[scanCount++]!.promise;
          return Response.json({ chunk: [recent, older] });
        }
        await firstPage.promise;
        return Response.json({ chunk: [recent], next_batch: 'before-recent' });
      }
      throw new Error(`Unexpected fixture request: ${path}`);
    },
  });
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  mx.store.storeRoom(room);
  room.updateMyMembership(KnownMembership.Join);
  const engine = createSyncEngine({ mx });
  const cleanup = createRendererCleanup();
  const support = Thread.hasServerSideSupport;
  const forwardSupport = Thread.hasServerSideFwdPaginationSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
  vi.stubGlobal('navigator', { onLine: true });
  try {
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    mx.canSupport.set(Feature.RelationsRecursion, ServerSupport.Stable);
    const pending = new Set<MatrixEvent>();
    let hasKey = false;
    let attempt = 0;
    const crypto = {
      decryptEvent: vi.fn(async (event: MatrixEvent) => {
        if (!hasKey) {
          pending.add(event);
          const gate = attempts[attempt++];
          if (gate) await gate.promise;
          throw new DecryptionError(
            DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID,
            'No key'
          );
        }
        pending.delete(event);
        return { clearEvent: clear };
      }),
    };
    vi.spyOn(mx, 'getCrypto').mockReturnValue(crypto as never);
    vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
      if (event.getId() === older.event_id && event.shouldAttemptDecryption()) {
        await event.attemptDecryption(crypto as never);
      }
    });
    const mapped = new Set<MatrixEvent>();
    let listenersAtMapping = 0;
    const listenerCount = (event: MatrixEvent) => event.listenerCount(MatrixEventEvent.Decrypted);
    const getMapper = mx.getEventMapper.bind(mx);
    vi.spyOn(mx, 'getEventMapper').mockImplementation((options) => {
      const map = getMapper(options);
      return (raw) => {
        const event = map(raw);
        if (event.getId() === older.event_id) {
          if (mapped.size === 0) listenersAtMapping = listenerCount(event);
          mapped.add(event);
        }
        return event;
      };
    });
    expect(
      await saveThreadEventsToCacheCommitted(
        engine.sessionId,
        roomId,
        threadId,
        [
          { ...older, unsigned: { ...older.unsigned, membership: KnownMembership.Join, age: 10 } },
          recent,
        ],
        root,
        null,
        true,
        true,
        2,
        true
      )
    ).toBe(true);
    room.processListedThreadRoots([mx.getEventMapper()(structuredClone(root))], true, [root]);
    const thread = room.getThread(threadId)!;
    expect(thread.getUnfilteredTimelineSet().relations === room.relations).toBe(true);
    expect(thread.initialEventsFetched).toBe(false);

    const reconcile = vi.fn<ThreadOpenRuntime['reconcile']>((args) =>
      scheduleReconcile({ ...args, mx, sessionId: engine.sessionId, scheduler: engine.scheduler })
    );
    const Row = ({ event }: { event: MatrixEvent }) => <span>{event.getContent().body}</span>;
    const Harness = () => {
      const session = useThreadSession(route);
      const { open } = session.snapshot;
      const {
        threadEvents,
        resetThreadRenderState,
        setSupplementalThreadEvents,
        getThreadRenderEvents,
      } = useThreadTimelineState({
        room,
        threadId,
        timelineRevision: session.snapshot.timelineRevision,
        threadInitialCacheHydrated: open.initialCacheHydrated,
        threadInitialSdkLoaded: open.sdkReady,
        threadFirstPaintHeld: open.firstPaintHeld,
      });
      const runtime = useMemo<ThreadOpenRuntime>(
        () => ({
          mx,
          room,
          reconcile,
          sessionId: engine.sessionId,
          beginCacheWrite: () => engine.persist.forRoom(room).persistThreadEventCache,
          render: {
            reset: resetThreadRenderState,
            append: setSupplementalThreadEvents,
            getEvents: getThreadRenderEvents,
          },
        }),
        [resetThreadRenderState, setSupplementalThreadEvents, getThreadRenderEvents]
      );
      useLayoutEffect(() => session.commands.startOpen(runtime), [session.commands, runtime]);
      const rendered = useRef(threadEvents);
      rendered.current = threadEvents;
      // Let the viewer repaint from the actual SDK Decrypted event on key arrival.
      useDecryptionRepaint(rendered, mx);
      return (
        <div data-ready={open.settled && open.sdkReady && !open.loadError}>
          {threadEvents.map((event) => (
            <Row key={event.getId()} event={event} />
          ))}
        </div>
      );
    };
    const mount = () => {
      let renderer!: ReactTestRenderer;
      act(() => {
        renderer = create(<Harness />);
      });
      const row = () =>
        renderer.root
          .findAllByType(Row)
          .find((node) => (node.props as { event: MatrixEvent }).event.getId() === older.event_id);
      return {
        row,
        event: () => (row()?.props as { event: MatrixEvent } | undefined)?.event,
        ready: () =>
          (renderer.root.findByType('div').props as { 'data-ready': boolean })['data-ready'],
        unmount: cleanup.track(renderer),
      };
    };
    const noDivergence = getCacheProbeCounter('reconcilesNoDivergence');
    const visit = async (view: ReturnType<typeof mount>, index: number) => {
      await act(async () => {
        await vi.waitFor(() => expect(scanCount).toBe(index + 1));
        if (index === 0) firstPage.resolve();
      });
      expect(view.ready()).toBe(true);
      const shown = view.event()!;
      const gate = attempts[index];
      if (gate) {
        // Keep the attempt running until after the real cache append and SDK aggregation.
        expect(shown.isBeingDecrypted()).toBe(true);
        await act(async () => {
          gate.resolve();
          await shown.getDecryptionPromise();
        });
      }
      expect(shown.isDecryptionFailure()).toBe(true);
      if (index === 0) {
        expect(shown.getUnsigned().transaction_id).toBe(older.unsigned.transaction_id);
        expect(shown.getMembershipAtEvent()).toBe(KnownMembership.Join);
      }
      expect(thread.initialEventsFetched).toBe(true);
      expect(thread.findEventById('$recent')).toBeDefined();
      await act(async () => {
        scanPage[index]!.resolve();
        expect(await reconcile.mock.results[index]?.value).toEqual({
          repaired: false,
          fetchedCount: 2,
          iterations: 1,
          aborted: false,
        });
      });
      expect(getCacheProbeCounter('reconcilesNoDivergence')).toBe(noDivergence + index + 1);
      expect(room.findEventById('$older')).toBeUndefined();
      expect(view.event() === shown).toBe(true);
      expect({ mapped: mapped.size, pending: pending.size, ownsRow: pending.has(shown) }).toEqual({
        mapped: 1,
        pending: 1,
        ownsRow: true,
      });
      return shown;
    };
    let reopened = mount();
    const shown = await visit(reopened, 0);
    const afterUnmount: number[] = [];
    for (let index = 1; index < opens; index++) {
      await reopened.unmount();
      afterUnmount.push(listenerCount(shown));
      if (interrupted) {
        const seed = () => peekThreadOpenSeedSnapshot(room, threadId);
        expect(seed()?.includes(shown)).toBe(true);
        const sdk = getThreadTimelineEvents(thread);
        const read = threadReads.readCachedThreadSnapshot;
        // Hold delivery of the real IndexedDB page, not the hydration or cancellation logic.
        vi.spyOn(threadReads, 'readCachedThreadSnapshot').mockImplementationOnce(
          async (...args) => {
            const page = await read(...args);
            await releaseRead.promise;
            return page;
          }
        );
        const before = getCacheProbeCounter('threadOpenSkipCacheFirstPostHydrateGuard');
        const stalled = mount();
        expect(stalled.event() === shown).toBe(true);
        await act(async () => {
          await vi.waitFor(() => expect(seed()?.includes(shown)).toBe(false));
        });
        const narrowed = seed();
        expect(narrowed?.length === sdk.length && narrowed.every((e, i) => e === sdk[i])).toBe(
          true
        );
        expect(stalled.ready()).toBe(false);
        await stalled.unmount();
        await act(async () => {
          releaseRead.resolve();
          await vi.waitFor(() =>
            expect(getCacheProbeCounter('threadOpenSkipCacheFirstPostHydrateGuard')).toBe(
              before + 1
            )
          );
        });
        expect(seed() === narrowed).toBe(true);
        expect(reconcile).toHaveBeenCalledTimes(1);
        expect(crypto.decryptEvent).toHaveBeenCalledTimes(1);
        expect(pending.has(shown)).toBe(true);
      }
      reopened = mount();
      if (!targeted && !interrupted) expect(reopened.event() === shown).toBe(true);
      expect((await visit(reopened, index)) === shown).toBe(true);
    }
    expect(crypto.decryptEvent).toHaveBeenCalledTimes(opens);
    expect(crypto.decryptEvent.mock.calls.every(([event]) => event === shown)).toBe(true);

    const isAggregated = () =>
      room.relations
        .getChildEventsForEvent(threadId, RelationType.Thread, EventType.RoomMessage)
        ?.getRelations()
        .includes(shown) ?? false;
    if (targeted) expect(isAggregated()).toBe(false);
    hasKey = true;
    await act(async () => {
      await Promise.all(
        [...pending].map((event) => event.attemptDecryption(crypto as never, { isRetry: true }))
      );
    });
    expect(reopened.event() === shown).toBe(true);
    expect(reopened.row()?.findByType('span').children).toEqual(['Readable reply']);
    expect(pending.size).toBe(0);
    if (targeted) {
      expect(isAggregated()).toBe(true);
      await reopened.unmount();
      expect(listenerCount(shown)).toBe(listenersAtMapping);
      expect(afterUnmount).toEqual(Array(opens - 1).fill(listenersAtMapping + 1));
    }
  } finally {
    cleanup.unmountAll();
    engine.scheduler.abortAll();
    firstPage.resolve();
    releaseRead.resolve();
    scanPage.forEach((page) => page.resolve());
    attempts.forEach((attempt) => attempt.resolve());
    Thread.hasServerSideSupport = support;
    Thread.hasServerSideFwdPaginationSupport = forwardSupport;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mx.stopClient();
  }
};

it.each(['latest', 'permalink'] as const)(
  'keeps one confirmed encrypted reply through Back and key arrival (%s)',
  exerciseThreadOpen
);

it('keeps one pending reply when Back interrupts cache hydration after latest refresh', () =>
  exerciseThreadOpen('latest-interrupted'));
