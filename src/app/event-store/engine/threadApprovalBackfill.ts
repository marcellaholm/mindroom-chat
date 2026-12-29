import { ConnectionError, Direction, MatrixClient, MatrixEvent, RelationType } from 'matrix-js-sdk';
import {
  isToolApprovalContent,
  isToolApprovalEvent,
  isUndecryptedApprovalCandidate,
  MINDROOM_TOOL_APPROVAL_EVENT,
} from '../../matrix/protocol/toolApproval';
import { createPreferLiveEventMapper, createThreadSeedEventMapper } from '../cache/eventRepository';
import { holdThreadSeedRedactions } from '../cache/threadOpenSeedCache';
import type { BackfillJobKind, BackfillScheduler } from './backfillScheduler';

/** Why approval history is incomplete; the view names it in the app language. */
export type ThreadApprovalHistoryError = 'unavailable' | 'undecryptable' | 'unloadable';

/** The scheduler job of a discovery (no origins) or of a repair of `repairOrigins`. */
export const threadApprovalJobKind = (repairOrigins?: readonly MatrixEvent[]): BackfillJobKind =>
  repairOrigins ? 'thread-approval-repair' : 'thread-approvals';

export const enqueueThreadApprovalBackfill = (
  mx: MatrixClient,
  scheduler: BackfillScheduler,
  roomId: string,
  threadId: string,
  repairOrigins?: readonly MatrixEvent[],
  retainedEvents: readonly MatrixEvent[] = []
): Promise<{
  events: MatrixEvent[];
  repairedEventIds: string[];
  error?: ThreadApprovalHistoryError;
}> =>
  scheduler.enqueue({
    roomId,
    threadId,
    kind: threadApprovalJobKind(repairOrigins),
    priority: 0,
    execute: async (signal) => {
      const collected: MatrixEvent[] = [];
      const repairedEventIds: string[] = [];
      let decryptionFailed = false;
      const room = mx.getRoom(roomId);
      if (!room) return { events: collected, repairedEventIds, error: 'unavailable' };
      let roomReplaced = false;
      const shouldStop = () => signal.aborted || (roomReplaced ||= mx.getRoom(roomId) !== room);
      // The provider can still be mounted after external cancellation or Room replacement.
      const stopped = { events: [], repairedEventIds: [], error: 'unloadable' as const };
      const mapEvent = createPreferLiveEventMapper(room, mx.getEventMapper({ decrypt: false }));
      const encrypted = room.hasEncryptionStateEvent();
      const fetchPages = async (
        eventType: string | null,
        origin?: MatrixEvent,
        mapSameRoom = mapEvent
      ) => {
        const target = origin?.getId() ?? threadId;
        const relation = origin ? RelationType.Replace : RelationType.Thread;
        const onePage = !origin && eventType === 'm.room.message';
        let from: string | undefined;
        const seen = new Set<string>();
        do {
          if (shouldStop()) return;
          const page = await mx.fetchRelations(roomId, target, relation, eventType, {
            dir: Direction.Backward,
            limit: 100,
            abortSignal: signal,
            ...(from ? { from } : {}),
          });
          if (shouldStop()) return;
          const mapped = page.chunk
            .filter((raw) => !onePage || isToolApprovalContent(raw.type, raw.content ?? {}))
            .map((raw) => {
              const map =
                raw.room_id === undefined || raw.room_id === roomId ? mapSameRoom : mapEvent;
              return map({ ...raw, room_id: roomId });
            });
          const decryptions = await Promise.allSettled(
            mapped.map((event) => mx.decryptEventIfNeeded(event))
          );
          if (shouldStop()) return;
          decryptionFailed ||= decryptions.some((result) => result.status === 'rejected');
          // Keep unavailable ciphertext: the provider owns late-key subscriptions.
          const relevant = mapped.filter((event) => {
            if (
              origin &&
              (event.getSender() !== origin.getSender() ||
                event.getRelation()?.rel_type !== relation ||
                event.getRelation()?.event_id !== target)
            )
              return false;
            return (
              (isToolApprovalEvent(event) && (!origin || event.getType() === origin.getType())) ||
              isUndecryptedApprovalCandidate(event)
            );
          });
          collected.push(...relevant);
          from = onePage ? undefined : (page.next_batch ?? undefined);
          if (from && seen.has(from))
            throw new Error('Approval history pagination did not advance');
          if (from) seen.add(from);
        } while (from);
      };
      const discover = async () => {
        if (encrypted) {
          const release = holdThreadSeedRedactions(room, threadId);
          signal.addEventListener('abort', release, { once: true });
          try {
            await fetchPages(
              null,
              undefined,
              createThreadSeedEventMapper(mx, room, threadId, false)
            );
          } finally {
            signal.removeEventListener('abort', release);
            release();
          }
          return;
        }
        // New-format cards older than the newest 100 replies join the dock once their part loads.
        const results = await Promise.allSettled([
          fetchPages(MINDROOM_TOOL_APPROVAL_EVENT),
          fetchPages('m.room.message'),
        ]);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      };
      try {
        if (shouldStop()) return stopped;
        if (!repairOrigins) await discover();
        if (shouldStop()) return stopped;
        const origins = repairOrigins ?? [...collected];
        for (const event of origins) {
          const id = event.getId();
          const content = event.getOriginalContent();
          if (
            !id ||
            event.isRedacted() ||
            !isToolApprovalEvent(event) ||
            content.thread_id !== threadId
          )
            continue;
          if (content.status === 'pending' || content.auto_approval) {
            const wireType = event.getWireType();
            await fetchPages(wireType, event);
            if (shouldStop()) return stopped;
            // A decision can be encrypted even if its card predates room encryption.
            if (encrypted && wireType !== 'm.room.encrypted') {
              await fetchPages('m.room.encrypted', event);
              if (shouldStop()) return stopped;
            }
          }
          repairedEventIds.push(id);
        }
        // Relations omit redacted children. Refresh omitted retained events by ID
        // to learn explicit redactions without deleting concurrent live arrivals.
        const fetchedIds = new Set(collected.map((event) => event.getId()));
        const repairIds = repairOrigins && new Set(repairOrigins.map((event) => event.getId()));
        for (const retained of retainedEvents) {
          if (decryptionFailed) break;
          const id = retained.getId();
          const relation = retained.getRelation();
          if (!id || fetchedIds.has(id) || retained.isRedacted() || retained.isRedaction())
            continue;
          if (
            repairIds &&
            (relation?.rel_type !== RelationType.Replace || !repairIds.has(relation.event_id))
          )
            continue;
          const raw = await mx.fetchRoomEvent(roomId, id, { abortSignal: signal });
          if (shouldStop()) return stopped;
          const refreshed = mapEvent({ ...raw, room_id: roomId });
          await mx.decryptEventIfNeeded(refreshed);
          if (shouldStop()) return stopped;
          collected.push(refreshed);
        }
        return {
          events: collected,
          repairedEventIds,
          ...(decryptionFailed ? { error: 'undecryptable' as const } : {}),
        };
      } catch (error) {
        if (shouldStop()) return stopped;
        // Without a connection the history is not loaded yet rather than unloadable: the caller
        // asks again once the connection returns.
        if (error instanceof ConnectionError) throw error;
        return {
          events: collected,
          repairedEventIds,
          error: 'unloadable',
        };
      }
    },
  });
