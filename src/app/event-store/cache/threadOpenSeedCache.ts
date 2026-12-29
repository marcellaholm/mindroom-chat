import { type IEvent, type MatrixEvent, RelationType, type Room } from 'matrix-js-sdk';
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
  isKnownRedactedEventId,
} from '../../matrix/eventRevision';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { getReleasableEdits } from '../../matrix/room';
import { isStandaloneSameSenderReplace } from './eventCacheEditUtils';

type SeedSnapshot = {
  events: readonly MatrixEvent[];
  measurement?: { capture: symbol; bodyUnits: number };
};
type ReadFence = { count: number; redacted: Set<string> | null };
type Seed = Partial<SeedSnapshot> & {
  pending?: Map<string, WeakRef<MatrixEvent>>;
  readFence?: ReadFence;
};
let threadOpenSeedSnapshots = new WeakMap<Room, Map<string, Seed>>();
export const clearRoomThreadOpenSeedSnapshots = (room: Room): void => {
  const store = threadOpenSeedSnapshots.get(room);
  if (!store) return;
  for (const [id, { readFence }] of store) {
    if (readFence) {
      readFence.redacted = new Set();
      store.set(id, { readFence });
    } else store.delete(id);
  }
  if (store.size === 0) threadOpenSeedSnapshots.delete(room);
};

/** Count the cached event slots for these rooms, without creating or copying any seeds. */
export const registerThreadSeedMemoryGauge = (getRooms: () => readonly Room[]): (() => void) =>
  registerMemoryGauges('thread_seed', () => {
    let count = 0;
    let bodyUnits: number | undefined;
    const capture = getNativeResourceCapture();
    for (const room of getRooms())
      threadOpenSeedSnapshots.get(room)?.forEach(({ events, measurement }) => {
        count += events?.length ?? 0;
        if (measurement && measurement.capture === capture) {
          bodyUnits = (bodyUnits ?? 0) + measurement.bodyUnits;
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

const getSeed = (room: Room, threadId: string): Seed | undefined =>
  threadOpenSeedSnapshots.get(room)?.get(threadId);

const ensureSeed = (room: Room, threadId: string): Seed => {
  let store = threadOpenSeedSnapshots.get(room);
  if (!store) threadOpenSeedSnapshots.set(room, (store = new Map()));
  let seed = store.get(threadId);
  if (!seed) store.set(threadId, (seed = {}));
  return seed;
};

/** Stable until the seed owner publishes or clears the snapshot. */
export const peekThreadOpenSeedSnapshot = (room: Room, threadId: string) =>
  getSeed(room, threadId)?.events;

export const getThreadOpenSeedSnapshot = (room: Room, threadId: string): MatrixEvent[] =>
  peekThreadOpenSeedSnapshot(room, threadId)?.slice() ?? [];

export const isReusableEncryptedWire = (
  raw: Partial<IEvent>,
  roomId: string,
  threadId?: string
): boolean => {
  const relation = raw.content?.['m.relates_to'];
  const transactionId = raw.unsigned?.transaction_id;
  return (
    raw.type === 'm.room.encrypted' &&
    raw.room_id === roomId &&
    typeof raw.sender === 'string' &&
    Number.isFinite(raw.origin_server_ts) &&
    raw.state_key === undefined &&
    raw.redacts === undefined &&
    raw.txn_id === undefined &&
    // A confirmed history event may carry the sender's transaction ID on another device.
    (transactionId === undefined ||
      (typeof transactionId === 'string' && transactionId.length > 0)) &&
    raw.unsigned?.redacted_because === undefined &&
    raw.unsigned?.['m.relations']?.[RelationType.Replace] === undefined &&
    (relation === undefined ||
      (relation?.rel_type === RelationType.Thread &&
        (threadId === undefined || relation.event_id === threadId))) &&
    typeof raw.content?.ciphertext === 'string' &&
    typeof raw.content.session_id === 'string'
  );
};

export const canReusePendingEncryptedEvent = (
  room: Room,
  event: MatrixEvent,
  id: string,
  threadId?: string
): boolean =>
  id.startsWith('$') &&
  event.getId() === id &&
  isReusableEncryptedWire(event.event, room.roomId, threadId) &&
  (event.isBeingDecrypted() || event.isDecryptionFailure()) &&
  !event.status &&
  !event.isRedacted() &&
  !room.redactedBundledEdits?.has(id) &&
  !getAppliedEdit(event);

const readBlocks = (fence: ReadFence | undefined, id: string) =>
  fence?.redacted === null || fence?.redacted?.has(id);

export const findPendingThreadSeedEvent = (room: Room, threadId: string, id: string) => {
  const { pending, readFence } = getSeed(room, threadId) ?? {};
  const event = pending?.get(id)?.deref();
  if (
    event &&
    !readBlocks(readFence, id) &&
    canReusePendingEncryptedEvent(room, event, id, threadId)
  )
    return event;
  pending?.delete(id);
  return undefined;
};

// A hung discovery must not accumulate redaction evidence indefinitely. On overflow, stop borrowing.
const MAX_READ_REDACTIONS = 1024;
const rememberRedactions = (fence: ReadFence | undefined, ids: ReadonlySet<string>) => {
  if (!fence?.redacted) return;
  for (const id of ids) {
    fence.redacted.add(id);
    if (fence.redacted.size > MAX_READ_REDACTIONS) {
      fence.redacted = null;
      break;
    }
  }
};

/** Fence stale copies only while discovery is outstanding, including across publications. */
export const holdThreadSeedRedactions = (room: Room, threadId: string) => {
  const seed = ensureSeed(room, threadId);
  const fence = (seed.readFence ??= { count: 0, redacted: new Set() });
  if (fence.count++ === 0) {
    try {
      rememberRedactions(
        fence,
        collectExplicitRedactedEventIds(seed.events?.map((e) => e.event) ?? [])
      );
    } catch {
      fence.redacted = null;
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--fence.count > 0) return;
    fence.redacted?.clear();
    const current = getSeed(room, threadId);
    if (current?.readFence !== fence) return;
    delete current.readFence;
    if (!current.events) threadOpenSeedSnapshots.get(room)?.delete(threadId);
  };
};

const updatePendingReplies = (room: Room, threadId: string, seed: Seed, events: MatrixEvent[]) => {
  if (!seed.pending && !seed.readFence && !events.some((event) => event.isEncrypted())) return;
  const pending = seed.pending ?? new Map<string, WeakRef<MatrixEvent>>();
  const { readFence } = seed;
  const explicit = collectExplicitRedactedEventIds(events.map((e) => e.event));
  rememberRedactions(readFence, explicit);
  const blocked = (id: string) =>
    readBlocks(readFence, id) || explicit.has(id) || isKnownRedactedEventId(room, id);

  // Omission is not contrary evidence, but the retry owner must still hold the omitted object.
  for (const [id, ref] of pending) {
    const event = ref.deref();
    if (!event || blocked(id) || !canReusePendingEncryptedEvent(room, event, id, threadId))
      pending.delete(id);
  }
  const seen = new Set<string>();
  for (const event of events) {
    const id = event.getId();
    if (!id) continue;
    if (seen.has(id) || !canReusePendingEncryptedEvent(room, event, id, threadId) || blocked(id))
      pending.delete(id);
    else if (pending.get(id)?.deref() !== event) pending.set(id, new WeakRef(event));
    seen.add(id);
  }
  seed.pending = pending.size ? pending : undefined;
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
const buildSeed = (
  room: Room,
  events: MatrixEvent[],
  capture: symbol | undefined
): SeedSnapshot => {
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
  const seed = Object.assign(ensureSeed(room, threadId), buildSeed(room, events, capture));
  try {
    updatePendingReplies(room, threadId, seed, events);
  } catch {
    // An invalid candidate must not keep the published UI snapshot from updating.
    seed.pending = undefined;
    if (seed.readFence) seed.readFence.redacted = null;
  }
};

export const clearThreadOpenSeedSnapshotsForTests = (): void => {
  threadOpenSeedSnapshots = new WeakMap<Room, Map<string, Seed>>();
};
