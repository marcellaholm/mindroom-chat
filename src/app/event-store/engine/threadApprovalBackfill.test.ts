import {
  ConnectionError,
  createClient,
  Direction,
  KnownMembership,
  MatrixEvent,
  RelationType,
  Room,
  type IEvent,
} from 'matrix-js-sdk';
import { DecryptionError, type CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { describe, expect, it, vi } from 'vitest';
import { createBackfillScheduler } from './backfillScheduler';
import { enqueueThreadApprovalBackfill } from './threadApprovalBackfill';
import { collectThreadApprovals } from '../../matrix/protocol/threadApprovalModel';
import { deferred } from '../../threads/open/test-utils/deferred';
import {
  clearRoomThreadOpenSeedSnapshots,
  saveThreadOpenSeedSnapshot,
} from '../cache/threadOpenSeedCache';

const roomId = '!room:example.org';
const threadId = '$thread';
const stoppedHistory = { events: [], repairedEventIds: [], error: 'unloadable' };
const original = {
  room_id: roomId,
  event_id: '$approval',
  sender: '@router:example.org',
  type: 'io.mindroom.tool_approval',
  origin_server_ts: 1,
  content: {
    approval_id: 'one',
    tool_name: 'invite',
    agent_name: 'assistant',
    arguments: { user: 'Jamie' },
    status: 'pending',
    requested_at: '2026-09-12T12:00:00Z',
    expires_at: '2999-09-12T12:00:00Z',
    thread_id: threadId,
  },
} as unknown as IEvent;
const cardOf = (type: string) => ({
  ...original,
  type,
  content: {
    ...original.content,
    'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId },
    ...(type === 'm.room.message' && { msgtype: 'm.notice', 'io.mindroom.tool_approval': true }),
  },
});
const decisionOf = (card: ReturnType<typeof cardOf>) => ({
  ...card,
  event_id: '$decision',
  origin_server_ts: 2,
  content: {
    'm.relates_to': { rel_type: RelationType.Replace, event_id: '$approval' },
    'm.new_content': { ...card.content, status: 'approved' },
  },
});
const setup = (fetchFn?: typeof fetch) => {
  const mx = createClient({ baseUrl: 'https://matrix.example.org', ...(fetchFn && { fetchFn }) });
  const room = new Room(roomId, mx, '@alice:example.org');
  mx.store.storeRoom(room);
  return { mx, room, scheduler: createBackfillScheduler({ mx }) };
};

const redacted = (value: typeof original) => ({
  ...value,
  content: {},
  unsigned: {
    redacted_because: {
      event_id: `$redact-${value.event_id}`,
      room_id: roomId,
      type: 'm.room.redaction',
      sender: value.sender,
      content: {},
      redacts: value.event_id,
    } as IEvent,
  },
});

it('gives a discovery asked while a repair of the thread runs its own result', async () => {
  const { mx, scheduler } = setup();
  vi.spyOn(mx, 'fetchRelations').mockImplementation(async (_roomId, target, _, type) => ({
    chunk: target === threadId && type === original.type ? [original] : [],
  }));

  // One provider of the thread repairs an approval it holds; another, mounting, discovers.
  const repair = enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId, [
    new MatrixEvent(original),
  ]);
  const discovery = enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);

  const [repaired, discovered] = await Promise.all([repair, discovery]);
  expect(repaired.events.map((event) => event.getId())).toEqual([]);
  expect(discovered.events.map((event) => event.getId())).toEqual(['$approval']);
});

it('refreshes an omitted retained origin to recover a missed redaction', async () => {
  const { mx, scheduler } = setup();
  const retained = new MatrixEvent(original);
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(redacted(original));
  const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId, undefined, [
    retained,
  ]);
  expect(fetch).toHaveBeenCalledWith(roomId, '$approval', {
    abortSignal: expect.any(AbortSignal),
  });
  expect(result.events[0]!.isRedacted()).toBe(true);
  expect(collectThreadApprovals([retained, ...result.events], roomId, threadId)).toEqual([]);
});

it('refreshes an omitted retained edit without fetching unrelated origins during targeted repair', async () => {
  const { mx, scheduler } = setup();
  const retained = new MatrixEvent(original);
  const rawEdit = {
    ...original,
    event_id: '$edit',
    content: {
      ...original.content,
      'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
      'm.new_content': { ...original.content, status: 'approved' },
    },
  };
  const edit = new MatrixEvent(rawEdit);
  retained.makeReplaced(edit);
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(redacted(rawEdit));
  const result = await enqueueThreadApprovalBackfill(
    mx,
    scheduler,
    roomId,
    threadId,
    [retained],
    [retained, edit]
  );
  expect(fetch.mock.calls.map(([room, id]) => [room, id])).toEqual([[roomId, '$edit']]);
  expect(
    collectThreadApprovals([retained, edit, ...result.events], roomId, threadId)[0]!.approval.status
  ).toBe('pending');
});

it('does not infer deletions or refresh omissions when discovery fails partway', async () => {
  const { mx, scheduler } = setup();
  vi.spyOn(mx, 'fetchRelations').mockRejectedValue(new Error('Offline'));
  const fetch = vi.spyOn(mx, 'fetchRoomEvent');
  const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId, undefined, [
    new MatrixEvent(original),
  ]);
  expect(result.error).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects without a connection, which is no history error but a wait for the connection', async () => {
  const { mx, scheduler } = setup();
  vi.spyOn(mx, 'fetchRelations').mockRejectedValue(new ConnectionError('fetch failed'));
  await expect(
    enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId)
  ).rejects.toBeInstanceOf(ConnectionError);
});

describe('thread approval backfill', () => {
  it.each(['io.mindroom.tool_approval', 'm.room.message'])(
    'discovers a %s card and repairs its decision outside the timeline',
    async (type) => {
      const { mx, scheduler } = setup();
      const card = cardOf(type);
      const plainReply = {
        ...card,
        event_id: '$text',
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'Plain reply' },
      };
      const fetch = vi
        .spyOn(mx, 'fetchRelations')
        .mockImplementation(async (_room, target, _, wire, opts) => {
          if (target === '$approval') return { chunk: [decisionOf(card)] };
          if (wire === 'm.room.message')
            return { chunk: type === wire ? [plainReply, card] : [plainReply] };
          if (!opts?.from) return { chunk: [], next_batch: 'next' };
          return { chunk: type === wire ? [card] : [] };
        });
      const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
      expect(result.error).toBeUndefined();
      expect(fetch.mock.calls.map((call) => [call[1], call[3], call[4]?.from])).toEqual([
        [threadId, 'io.mindroom.tool_approval', undefined],
        [threadId, 'm.room.message', undefined],
        [threadId, 'io.mindroom.tool_approval', 'next'],
        ['$approval', type, undefined],
      ]);
      expect(result.events.map((event) => event.getId())).toEqual(['$approval', '$decision']);
      expect(collectThreadApprovals(result.events, roomId, threadId)[0]!.approval.status).toBe(
        'approved'
      );
      expect(result.repairedEventIds).toEqual(['$approval']);
    }
  );

  it('requests only the newest 100 message replies even when the server offers another page', async () => {
    const { mx, scheduler } = setup();
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockImplementation(async (_room, _target, _, type) => ({
        chunk: [],
        ...(type === 'm.room.message' && { next_batch: 'older' }),
      }));
    const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
    expect(result.error).toBeUndefined();
    expect(fetch.mock.calls.filter((call) => call[3] === 'm.room.message')).toEqual([
      [
        roomId,
        threadId,
        RelationType.Thread,
        'm.room.message',
        {
          dir: Direction.Backward,
          limit: 100,
          abortSignal: expect.any(AbortSignal),
        },
      ],
    ]);
  });

  it.each(['io.mindroom.tool_approval', 'm.room.message'])(
    'settles a plaintext %s card with a decision encrypted after room encryption was enabled',
    async (type) => {
      const { mx, room, scheduler } = setup();
      vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
      const card = cardOf(type);
      const decision = decisionOf(card);
      const encrypted = {
        ...decision,
        type: 'm.room.encrypted',
        content: { 'm.relates_to': decision.content['m.relates_to'], ciphertext: 'test' },
      };
      const fetch = vi
        .spyOn(mx, 'fetchRelations')
        .mockImplementation(async (_room, target, _, wire) => ({
          chunk:
            target === threadId
              ? [card]
              : wire === 'm.room.encrypted'
                ? [
                    encrypted,
                    { ...encrypted, event_id: '$other-sender', sender: '@other:example.org' },
                    { ...encrypted, event_id: '$other-type' },
                    {
                      ...encrypted,
                      event_id: '$other-target',
                      content: {
                        ...encrypted.content,
                        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$wrong' },
                      },
                    },
                  ]
                : [],
        }));
      vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
        if (!event.isEncrypted()) return;
        await event.attemptDecryption({
          decryptEvent: async () => ({
            clearEvent: {
              type: event.getId() === '$other-type' ? 'm.reaction' : decision.type,
              content: decision.content,
            },
          }),
        } as unknown as CryptoBackend);
      });
      const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
      expect(fetch.mock.calls.map((call) => [call[1], call[3]])).toEqual([
        [threadId, null],
        ['$approval', type],
        ['$approval', 'm.room.encrypted'],
      ]);
      expect(result.events.map((event) => event.getId())).toEqual(['$approval', '$decision']);
      expect(result.events[1]!.getWireType()).toBe('m.room.encrypted');
      expect(result.repairedEventIds).toEqual(['$approval']);
      expect(collectThreadApprovals(result.events, roomId, threadId)[0]!.wireStatus).toBe(
        'approved'
      );
    }
  );

  it('retains undecrypted events for late-key recovery instead of silently discarding them', async () => {
    const { mx, room, scheduler } = setup();
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const encrypted = {
      ...original,
      type: 'm.room.encrypted',
      content: { ciphertext: 'waiting for keys' },
    };
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [encrypted] });
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue();
    const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]!.getType()).toBe('m.room.encrypted');
    expect(decrypt).toHaveBeenCalledWith(result.events[0]);
    expect(result.repairedEventIds).toEqual([]);
  });

  it.each([
    ['arrival in page 1', undefined, [['wide']], true],
    ['arrival in page 2', undefined, [[], ['wide']], true],
    ['narrowed in page 1', 'wide', [['narrow']], true],
    ['narrowed before page 2', 'wide', [['narrow'], []], true],
    ['narrowed in page 2', 'wide', [[], ['narrow']], true],
    ['wide between pages', 'narrow', [['wide'], ['narrow'], []], true],
    ['wide only within one fetch', 'narrow', [['wide', 'narrow'], []], true],
    ['readable then omitted', 'wide', [['readable'], ['narrow'], []], false],
    ['duplicate then omitted', 'wide', [['duplicate'], ['narrow'], []], false],
    ['transient contrary row', 'wide', [['conflict', 'narrow'], []], false],
    ['redaction then republish', 'wide', [['redacted'], ['wide'], []], false],
    ['transient redaction then republish', 'wide', [['redacted', 'wide']], false],
    ['cleared then reseeded narrow', 'wide', [['clear', 'narrow']], false],
    ['clear allows a new pending seed', 'wide', [['redacted', 'clear', 'wide']], true],
    ['other Room and thread', 'narrow', [['elsewhere']], false],
  ] as const)('uses the right seed: %s', async (_case, initial, transitions, reuse) => {
    const { mx, room, scheduler } = setup();
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const card = cardOf(original.type);
    const wire = {
      ...card,
      type: 'm.room.encrypted',
      unsigned: { transaction_id: 'confirmed-other-device' },
      content: {
        ciphertext: 'waiting for keys',
        session_id: 'fixture session',
        'm.relates_to': card.content['m.relates_to'],
      },
    };
    const reply = new MatrixEvent({
      ...structuredClone(wire),
      unsigned: { ...wire.unsigned, membership: KnownMembership.Join, age: 10 },
    });
    const decryptEvent = vi
      .fn<CryptoBackend['decryptEvent']>()
      .mockRejectedValueOnce(
        new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'No key')
      )
      .mockResolvedValue({ clearEvent: card });
    const crypto = { decryptEvent } as unknown as CryptoBackend;
    vi.spyOn(mx, 'getCrypto').mockReturnValue(crypto);
    vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
      if (event.shouldAttemptDecryption()) await event.attemptDecryption(crypto);
      else await event.getDecryptionPromise();
    });
    await reply.attemptDecryption(crypto);
    expect(reply.isDecryptionFailure()).toBe(true);

    const recentWire = {
      ...card,
      event_id: '$recent',
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Recent', 'm.relates_to': wire.content['m.relates_to'] },
    };
    const recent = new MatrixEvent(recentWire);
    const readable = new MatrixEvent(structuredClone(wire));
    await readable.attemptDecryption({
      decryptEvent: async () => ({ clearEvent: card }),
    } as unknown as CryptoBackend);
    const snapshots = {
      narrow: [recent],
      wide: [recent, reply],
      readable: [recent, readable],
      duplicate: [recent, reply, reply],
      conflict: [recent, new MatrixEvent(card)],
      redacted: [recent, new MatrixEvent(redacted(card).unsigned.redacted_because)],
    };
    if (initial) saveThreadOpenSeedSnapshot(room, threadId, snapshots[initial]);
    const pages = transitions.map(() => deferred<{ chunk: IEvent[]; next_batch?: string }>());
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockImplementation(async (_room, _target, relation, _type, opts) =>
        relation === RelationType.Thread ? pages[Number(opts?.from ?? 0)]!.promise : { chunk: [] }
      );
    const job = enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
    try {
      for (const [i, steps] of transitions.entries()) {
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(i + 1));
        for (const step of steps) {
          if (step === 'clear') clearRoomThreadOpenSeedSnapshots(room);
          else if (step === 'elsewhere') {
            const other = new Room(roomId, mx, '@alice:example.org');
            saveThreadOpenSeedSnapshot(other, threadId, snapshots.wide);
            saveThreadOpenSeedSnapshot(room, '$other', snapshots.wide);
          } else saveThreadOpenSeedSnapshot(room, threadId, snapshots[step]);
          await Promise.resolve();
        }
        pages[i]!.resolve(
          i + 1 === pages.length
            ? { chunk: [wire] }
            : { chunk: [{ ...recentWire, event_id: `$newer-${i}` }], next_batch: `${i + 1}` }
        );
      }
      const result = await job;
      expect(result.error).toBeUndefined();
      expect(result.events).toHaveLength(1);
      expect(result.events[0] === reply).toBe(reuse);
      expect(result.repairedEventIds).toEqual([original.event_id]);
      expect(decryptEvent).toHaveBeenCalledTimes(2);
      expect(decryptEvent.mock.calls[1]?.[0] === reply).toBe(reuse);
    } finally {
      for (const page of pages) page.resolve({ chunk: [] });
    }
  });

  it.each(['discovery page', 'repair', 'retained event', 'retained decryption'] as const)(
    'drops partial history when the Room is replaced during %s',
    async (stage) => {
      const { mx, room, scheduler } = setup();
      vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
      const card = cardOf(original.type);
      const retainedWire = { ...card, event_id: '$omitted' };
      const retained = new MatrixEvent(retainedWire);
      vi.spyOn(room, 'findEventById').mockImplementation((id) =>
        id === '$omitted' ? retained : undefined
      );
      const started = deferred<void>();
      const release = deferred<void>();
      const stall = async () => {
        started.resolve();
        await release.promise;
      };
      const relations = vi
        .spyOn(mx, 'fetchRelations')
        .mockResolvedValueOnce({
          chunk: [card],
          ...(stage === 'discovery page' && { next_batch: 'older' }),
        })
        .mockImplementation(async () => {
          if (stage === 'discovery page' || stage === 'repair') await stall();
          return { chunk: [decisionOf(card)] };
        });
      const byId = vi.spyOn(mx, 'fetchRoomEvent').mockImplementation(async () => {
        if (stage === 'retained event') await stall();
        return redacted(retainedWire);
      });
      const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
        if (stage === 'retained decryption' && event === retained) await stall();
      });
      const job = enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId, undefined, [
        retained,
      ]);
      try {
        await started.promise;
        mx.store.storeRoom(new Room(roomId, mx, '@alice:example.org'));
        release.resolve();
        await expect(job).resolves.toEqual(stoppedHistory);
        expect(relations).toHaveBeenCalledTimes(
          stage === 'discovery page' || stage === 'repair' ? 2 : 3
        );
        expect(byId).toHaveBeenCalledTimes(stage.startsWith('retained') ? 1 : 0);
        if (stage === 'retained event') {
          expect(retained.isRedacted()).toBe(false);
          expect(decrypt).not.toHaveBeenCalledWith(retained);
        }
      } finally {
        release.resolve();
      }
    }
  );

  it.each(['Back during decryption', 'completion', 'fetch error'] as const)(
    'unsubscribes from the seed on %s',
    async (exit) => {
      const { mx, room, scheduler } = setup();
      vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
      const page = deferred<{ chunk: IEvent[] }>();
      const decrypting = deferred<void>();
      const releaseDecrypt = deferred<void>();
      const fetch = vi.spyOn(mx, 'fetchRelations').mockReturnValue(page.promise);
      vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementationOnce(() => {
        decrypting.resolve();
        return releaseDecrypt.promise;
      });
      const job = enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId).catch(
        () => undefined
      );
      const reply = new MatrixEvent({ ...original, type: 'm.room.encrypted' });
      const visited = vi.spyOn(reply, 'isBeingDecrypted').mockImplementationOnce(() => {
        throw new Error('Only the seed subscriber reads this');
      });
      const publish = () => saveThreadOpenSeedSnapshot(room, threadId, [reply]);
      try {
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        expect(publish).not.toThrow();
        expect(visited).toHaveBeenCalledOnce();
        if (exit === 'Back during decryption') {
          page.resolve({ chunk: [original] });
          await decrypting.promise;
          expect(scheduler.abort(roomId, threadId, 'thread-approvals')).toBe(true);
        } else {
          if (exit === 'fetch error') page.reject(new Error('Unavailable'));
          else page.resolve({ chunk: [] });
          await job;
        }
        visited.mockClear();
        publish();
        expect(visited).not.toHaveBeenCalled();
      } finally {
        page.resolve({ chunk: [] });
        releaseDecrypt.resolve();
        await job;
      }
    }
  );

  it('returns partial history with an error and never loops on repeated pagination tokens', async () => {
    const { mx, room, scheduler } = setup();
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValue({ chunk: [original], next_batch: 'same' });
    const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
    expect(result.error).toBeTruthy();
    expect(result.events.length).toBeGreaterThan(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('reports unloadable history when an external abort interrupts partial discovery', async () => {
    const { mx, room, scheduler } = setup();
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const card = cardOf(original.type);
    const page = deferred<{ chunk: IEvent[]; next_batch?: string }>();
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [card], next_batch: 'more' })
      .mockReturnValue(page.promise);
    const job = enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
    try {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(scheduler.abort(roomId, threadId, 'thread-approvals')).toBe(true);
      page.resolve({ chunk: [], next_batch: 'older' });
      await expect(job).resolves.toEqual(stoppedHistory);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      page.resolve({ chunk: [] });
    }
  });

  it.each(['discovery', 'retained by ID'] as const)(
    'aborts a stalled %s request on Back so its queued replacement can run',
    async (stage) => {
      const byId = stage === 'retained by ID';
      const stalled = deferred<Response>();
      const fetch = vi.fn<typeof globalThis.fetch>();
      if (byId) fetch.mockImplementationOnce(async () => Response.json({ chunk: [] }));
      fetch
        .mockImplementationOnce(() => stalled.promise)
        .mockImplementation(async () => Response.json({ chunk: [] }));
      const { mx, room, scheduler } = setup(fetch);
      vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
      const relations = vi.spyOn(mx, 'fetchRelations');
      const roomEvent = vi.spyOn(mx, 'fetchRoomEvent');
      const first = enqueueThreadApprovalBackfill(
        mx,
        scheduler,
        roomId,
        threadId,
        undefined,
        byId ? [new MatrixEvent(original)] : []
      ).catch(() => undefined);
      let replacement: ReturnType<typeof enqueueThreadApprovalBackfill> | undefined;
      const beforeBack = byId ? 2 : 1;
      try {
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(beforeBack));
        const transportSignal = fetch.mock.calls[beforeBack - 1]?.[1]?.signal;
        const options = byId ? roomEvent.mock.calls[0]?.[2] : relations.mock.calls[0]?.[4];
        expect(scheduler.abort(roomId, threadId, 'thread-approvals')).toBe(true);
        replacement = enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
        // The real SDK must settle even if the transport never returned a response.
        await vi.waitFor(
          () =>
            expect({
              transportAborted: transportSignal?.aborted,
              schedulerAborted: options?.abortSignal?.aborted,
              timeout: options?.localTimeoutMs,
              requests: fetch.mock.calls.length,
            }).toEqual({
              transportAborted: true,
              schedulerAborted: true,
              timeout: undefined,
              requests: beforeBack + 1,
            }),
          { timeout: 500 }
        );
        await expect(first).resolves.toEqual(stoppedHistory);
        await expect(replacement).resolves.toEqual({ events: [], repairedEventIds: [] });
      } finally {
        stalled.resolve(Response.json(byId ? original : { chunk: [] }));
        await first;
        await replacement?.catch(() => undefined);
      }
    }
  );
});

it('retains the complete page when one unexpected decryption failure rejects', async () => {
  const { mx, room, scheduler } = setup();
  vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
  const encrypted = {
    ...original,
    event_id: '$encrypted',
    type: 'm.room.encrypted',
    content: { ciphertext: 'late keys' },
  };
  vi.spyOn(mx, 'fetchRelations')
    .mockResolvedValueOnce({ chunk: [original, encrypted] })
    .mockResolvedValue({ chunk: [] });
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    if (event.getId() === '$encrypted') throw new Error('Crypto unavailable');
  });
  const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId);
  expect(result.events.map((event) => event.getId())).toEqual(['$approval', '$encrypted']);
  expect(result.error).toContain('decrypt');
});

it('reports a missing room instead of claiming discovery or repair completed', async () => {
  const { mx, scheduler } = setup();
  vi.spyOn(mx, 'getRoom').mockReturnValue(null);
  const result = await enqueueThreadApprovalBackfill(mx, scheduler, roomId, threadId, [
    new MatrixEvent(original),
  ]);
  expect(result.repairedEventIds).toEqual([]);
  expect(result.error).toBeTruthy();
});
