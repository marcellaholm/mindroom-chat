import { MatrixEvent, Room } from 'matrix-js-sdk';
import { isDeepTraceRecording } from '../../diagnostics/deepTrace';
import { registerMemoryGauges } from '../../diagnostics/memorySampler';
import {
  getNativeResourceCapture,
  isNativeIOSDiagnosticsAvailable,
} from '../../diagnostics/nativeDiagnosticsBridge';
import {
  collectExplicitRedactedEventIds,
  collectKnownRedactedEventIds,
  createIsKnownRedacted,
} from '../../matrix/eventRevision';
import { getReleasableEdits } from '../../matrix/room';
import { isStandaloneSameSenderReplace } from './eventCacheEditUtils';

type Seed = {
  events: readonly MatrixEvent[];
  measurement?: { capture: symbol; bodyUnits: number };
};
type SeedListener = (events: readonly MatrixEvent[] | undefined) => void;
let threadOpenSeedSnapshots = new WeakMap<Room, Map<string, Seed>>();
const seedListeners = new WeakMap<Room, Map<string, Set<SeedListener>>>();
export const clearRoomThreadOpenSeedSnapshots = (room: Room): void => {
  threadOpenSeedSnapshots.delete(room);
  seedListeners.get(room)?.forEach((listeners) => {
    for (const listener of listeners) listener(undefined);
  });
};

/** Count the cached event slots for these rooms, without creating or copying any seeds. */
export const registerThreadSeedMemoryGauge = (getRooms: () => readonly Room[]): (() => void) =>
  registerMemoryGauges('thread_seed', () => {
    let count = 0;
    let bodyUnits: number | undefined;
    const capture = getNativeResourceCapture();
    for (const room of getRooms())
      threadOpenSeedSnapshots.get(room)?.forEach((seed) => {
        count += seed.events.length;
        if (seed.measurement?.capture === capture) {
          bodyUnits = (bodyUnits ?? 0) + seed.measurement.bodyUnits;
        }
      });
    return {
      thread_seed_events: count,
      thread_seed_body_utf16: isNativeIOSDiagnosticsAvailable()
        ? count === 0
          ? 0
          : bodyUnits
        : undefined,
    };
  });

const getRoomThreadOpenSeedStore = (room: Room): Map<string, Seed> => {
  let roomStore = threadOpenSeedSnapshots.get(room);
  if (!roomStore) {
    roomStore = new Map<string, Seed>();
    threadOpenSeedSnapshots.set(room, roomStore);
  }
  return roomStore;
};

/** Stable until the seed owner publishes or clears the snapshot. */
export const peekThreadOpenSeedSnapshot = (
  room: Room,
  threadId: string
): readonly MatrixEvent[] | undefined => threadOpenSeedSnapshots.get(room)?.get(threadId)?.events;

export const getThreadOpenSeedSnapshot = (room: Room, threadId: string): MatrixEvent[] =>
  peekThreadOpenSeedSnapshot(room, threadId)?.slice() ?? [];

const subscribeToThreadOpenSeed = (room: Room, threadId: string, listener: SeedListener) => {
  let byThread = seedListeners.get(room);
  if (!byThread) seedListeners.set(room, (byThread = new Map()));
  let listeners = byThread.get(threadId);
  if (!listeners) byThread.set(threadId, (listeners = new Set()));
  listeners.add(listener);
  listener(peekThreadOpenSeedSnapshot(room, threadId));
  return () => {
    const current = seedListeners.get(room);
    const active = current?.get(threadId);
    if (!current || !active?.delete(listener)) return;
    if (active.size === 0) current.delete(threadId);
    if (current.size === 0) seedListeners.delete(room);
  };
};

/** Track pending candidates while discovery runs, including seeds replaced within one request. */
export const createThreadOpenSeedPendingLookup = (
  room: Room,
  threadId: string,
  canReuse: (room: Room, event: MatrixEvent, id: string) => boolean
) => {
  const pending = new Map<string, MatrixEvent | null>();
  const unsubscribe = subscribeToThreadOpenSeed(room, threadId, (events) => {
    if (!events) {
      pending.clear();
      return;
    }
    try {
      // Explicit redaction is sticky until clear, even if a later seed republishes the ciphertext.
      for (const id of collectExplicitRedactedEventIds(events.map((event) => event.event))) {
        pending.set(id, null);
      }
      // Narrowing alone is not evidence against a pending reply; rows present in the seed are.
      const seen = new Set<string>();
      for (const event of events) {
        const id = event.getId();
        if (!id || pending.get(id) === null) continue;
        if (seen.has(id) || !canReuse(room, event, id)) pending.delete(id);
        else pending.set(id, event);
        seen.add(id);
      }
    } catch {
      // Borrowing is optional and must not break the seed writer or forget known tombstones.
      for (const [id, candidate] of pending) if (candidate !== null) pending.delete(id);
    }
  });
  return {
    find: (id: string) => pending.get(id) ?? undefined,
    unsubscribe: () => {
      unsubscribe();
      pending.clear();
    },
  };
};

const bodySize = (event: MatrixEvent): number => {
  const body: unknown = event.getContent().body;
  return typeof body === 'string' ? body.length : 0;
};

/**
 * Keep the events without the same-sender edits the app can no longer show or borrow from
 * (`getReleasableEdits`): a streamed reply leaves one edit per chunk, which the event cache folds
 * into its target (`isStandaloneSameSenderReplace`).
 */
const buildSeed = (room: Room, events: MatrixEvent[], capture: symbol | undefined): Seed => {
  const measurement = capture === undefined ? undefined : { capture, bodyUnits: 0 };
  const eventsById = new Map<string, MatrixEvent>();
  events.forEach((event) => {
    const eventId = event.getId();
    if (eventId) eventsById.set(eventId, event);
    // Reuse the edit index walk; the usual untraced write never reads bodies here.
    if (measurement) measurement.bodyUnits += bodySize(event);
  });
  const editsByTarget = new Map<MatrixEvent, MatrixEvent[]>();
  events.forEach((event) => {
    const target = eventsById.get(event.getRelation()?.event_id ?? '');
    if (!target || !isStandaloneSameSenderReplace(event, eventsById)) return;
    const edits = editsByTarget.get(target) ?? [];
    edits.push(event);
    editsByTarget.set(target, edits);
  });
  if (editsByTarget.size === 0) return { events: events.slice(), measurement };

  const isKnownRedacted = createIsKnownRedacted(
    room,
    collectKnownRedactedEventIds(
      room,
      events.map((event) => event.event)
    )
  );
  const dropped = new Set(
    [...editsByTarget.values()].flatMap((edits) => getReleasableEdits(edits, isKnownRedacted))
  );
  const kept = events.filter((event) => {
    if (!dropped.has(event)) return true;
    if (measurement) measurement.bodyUnits -= bodySize(event);
    return false;
  });
  return { events: kept, measurement };
};

export const saveThreadOpenSeedSnapshot = (
  room: Room,
  threadId: string,
  events: MatrixEvent[]
): void => {
  if (events.length === 0) return;
  const capture =
    isDeepTraceRecording() && isNativeIOSDiagnosticsAvailable()
      ? getNativeResourceCapture()
      : undefined;
  const seed = buildSeed(room, events, capture);
  getRoomThreadOpenSeedStore(room).set(threadId, seed);
  const listeners = seedListeners.get(room)?.get(threadId);
  if (listeners) for (const listener of listeners) listener(seed.events);
};

export const clearThreadOpenSeedSnapshotsForTests = (): void => {
  threadOpenSeedSnapshots = new WeakMap<Room, Map<string, Seed>>();
};
