import {
  expect,
  test,
  type Browser,
  type Page,
  type Request,
  type Response,
} from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  joinRoom,
  matrixFetch,
  postReadReceipt,
  seedRoomOverviewState,
  sendMessageEdit,
  sendRoomMessage,
  sendStateEvent,
  type MatrixSession,
} from '../helpers/matrix';
import { deferred } from '../helpers/threadHistory';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  CHROMIUM_WITH_SCROLLBARS,
} from '../helpers/disposableAccounts';

// Returning to a focused room at its live edge reads the main timeline through its newest message.
// The New Messages line still shows where to catch up, above the first message that arrived while away.
// The open room's sidebar badge equals the server's count, including when the room holds threads or reloads.
// The reader never sends after the room has unread messages, since a send resets the sender's counts.
// Thread counts need a homeserver that lists every thread count in each /sync that carries the room
// (mindroom-tuwunel v1.9.4-mindroom.21 and later).
// Each case runs in Chromium and, when PLAYWRIGHT_WEBKIT_EXECUTABLE names Playwright's WebKit, in WebKit.
// The spec registers its own accounts on the disposable homeserver of `just hs-up` or an e2e slot.
// Set OPEN_ROOM_READ_SHOTS=<directory> to save screenshots of the line and badge checks.
const SHOTS = process.env.OPEN_ROOM_READ_SHOTS;
const PASSWORD = 'open-room-read-state-spec-password';
const RUN = Date.now().toString(36);
const VIEWPORT = { width: 1440, height: 900 };
const HISTORY = 30;

test.use({
  viewport: VIEWPORT,
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
  serviceWorkers: 'block',
});
test.describe.configure({ timeout: 300_000 });

type Account = MatrixSession & { username: string };

const registerAndLogin = (name: string): Promise<Account> =>
  registerDisposableUser(`orrs_${name}_${RUN}`, PASSWORD);

/** A message of a few lines, as people write them. */
const message = (title: string) => ({
  msgtype: 'm.text',
  body: [
    `${title}: the morning tide came in at the usual height.`,
    'Crane two loaded the containers for berth four.',
  ].join('\n'),
});

const answerIn = (rootId: string, body: string) => ({
  msgtype: 'm.text',
  body,
  'm.relates_to': {
    rel_type: 'm.thread',
    event_id: rootId,
    is_falling_back: true,
    'm.in_reply_to': { event_id: rootId },
  },
});

/** A message in the timeline (a notification may show its text too). */
const inTimeline = (page: Page, text: string) =>
  page.getByTestId('room-virtual-inner').getByText(text, { exact: false }).first();

/** Moves within the app without reloading it, as its own links do. */
const openPath = (page: Page, path: string) =>
  page.evaluate((target) => {
    window.history.pushState({}, '', target);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);

/** Takes the window's focus away, as when the reader switches to another application. */
const blurWindow = (page: Page) =>
  page.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event('blur'));
  });

/** Gives the window its focus back. */
const refocusWindow = (page: Page, duplicate = false) =>
  page.evaluate((duplicate) => {
    delete (document as { hasFocus?: () => boolean }).hasFocus;
    window.dispatchEvent(new Event('focus'));
    if (duplicate) window.dispatchEvent(new Event('focus'));
  }, duplicate);

/** The timeline's scroll area: its size, where it is, and how far it is above its bottom. */
const scrollArea = (page: Page) =>
  page.evaluate(() => {
    let element = document.querySelector<HTMLElement>(
      '[data-testid="room-virtual-inner"]'
    )?.parentElement;
    while (element && !/auto|scroll/.test(getComputedStyle(element).overflowY)) {
      element = element.parentElement;
    }
    if (!element) throw new Error('Timeline scroller missing');
    const { top, bottom, left, width, height } = element.getBoundingClientRect();
    const gap = Math.round(element.scrollHeight - element.clientHeight - element.scrollTop);
    return { top, bottom, height, x: left + width / 2, y: top + height / 2, gap };
  });

/** The reader turns the wheel down until the timeline is at its bottom. */
const backToBottom = async (page: Page) => {
  await expect
    .poll(
      async () => {
        const area = await scrollArea(page);
        if (area.gap > 2) {
          await page.mouse.move(area.x, area.y);
          await page.mouse.wheel(0, 1_200);
          await page.waitForTimeout(120);
        }
        return area.gap;
      },
      { timeout: 30_000 }
    )
    .toBeLessThanOrEqual(2);
};

/** The text of the row each "New Messages" line stands above. */
const unreadLineRows = (page: Page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('[role="separator"]'))
      .filter((separator) => separator.textContent?.includes('New Messages'))
      .map((separator) => (separator.parentElement?.textContent ?? '').replace('New Messages', ''))
  );

/** Whether the "New Messages" line is inside the scroll area's visible part. */
const unreadLineInView = async (page: Page) => {
  const area = await scrollArea(page);
  return page.evaluate(({ top, bottom }) => {
    const line = Array.from(document.querySelectorAll<HTMLElement>('[role="separator"]')).find(
      (separator) => separator.textContent?.includes('New Messages')
    );
    if (!line) return false;
    const rect = line.getBoundingClientRect();
    return rect.bottom > top && rect.top < bottom;
  }, area);
};

type Receipt = { type: string; event: string; thread?: unknown };

/** The read receipts the page sends, as labels. */
const recordReceipts = (page: Page, label: (eventId: string) => string): Receipt[] => {
  const receipts: Receipt[] = [];
  page.on('request', (request: Request) => {
    const { pathname } = new URL(request.url());
    const receipt = /\/receipt\/([^/]+)\/([^/?]+)$/.exec(pathname);
    if (!receipt || request.method() !== 'POST') return;
    const body = request.postDataJSON() as { thread_id?: unknown } | null;
    receipts.push({
      type: decodeURIComponent(receipt[1] ?? ''),
      event: label(decodeURIComponent(receipt[2] ?? '')),
      thread: body?.thread_id,
    });
  });
  return receipts;
};

/** Keep idle sync barriers short without changing startup or already-short polls. */
const shortenSyncPolls = (page: Page) =>
  page.route(
    (url) => url.pathname.endsWith('/sync') && Number(url.searchParams.get('timeout')) > 1_000,
    (route) => {
      const url = new URL(route.request().url());
      url.searchParams.set('timeout', '1000');
      return route.continue({ url: url.href });
    }
  );

/** Resolves after `count` more of the page's /sync requests have come back. */
const syncRoundTrips = async (page: Page, count = 2) => {
  for (let index = 0; index < count; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await page.waitForResponse(
      (response: Response) => new URL(response.url()).pathname.endsWith('/sync'),
      { timeout: 60_000 }
    );
  }
};

type RoomSync = {
  unread_notifications?: { notification_count?: number };
  unread_thread_notifications?: Record<string, { notification_count?: number }>;
  ephemeral?: {
    events?: {
      type: string;
      content: Record<string, { 'm.read'?: Record<string, { thread_id?: string }> }>;
    }[];
  };
};

/** Wait for the exact main receipt from the separate session, not just an optimistic badge. */
const waitForMainReceipt = (page: Page, roomId: string, userId: string, eventId: string) =>
  page.waitForResponse(async (response) => {
    if (!response.ok() || !new URL(response.url()).pathname.endsWith('/sync')) return false;
    const sync = (await response.json()) as { rooms?: { join?: Record<string, RoomSync> } };
    return !!sync.rooms?.join?.[roomId]?.ephemeral?.events?.some(
      (event) =>
        event.type === 'm.receipt' &&
        event.content[eventId]?.['m.read']?.[userId]?.thread_id === 'main'
    );
  });

/** The server's unread count for the reader in a room: its main timeline plus every thread. */
const serverCount = async (reader: Account, roomId: string): Promise<number> => {
  const filter = JSON.stringify({
    room: { rooms: [roomId], timeline: { limit: 1, unread_thread_notifications: true } },
  });
  const sync = await matrixFetch<{ rooms?: { join?: Record<string, RoomSync> } }>(
    HOMESERVER,
    `/sync?timeout=0&filter=${encodeURIComponent(filter)}`,
    { accessToken: reader.accessToken }
  );
  const room = sync.rooms?.join?.[roomId];
  const threads = Object.values(room?.unread_thread_notifications ?? {});
  return threads.reduce(
    (total, thread) => total + (thread.notification_count ?? 0),
    room?.unread_notifications?.notification_count ?? 0
  );
};

/** The count the room's sidebar row shows: its badge's number, 0 without one. */
const sidebarCount = async (page: Page, roomName: string): Promise<number> => {
  const text = (await page.getByRole('link', { name: roomName }).first().textContent()) ?? '';
  const digits = text.replace(roomName, '').replace(/\D/g, '');
  return digits ? Number(digits) : 0;
};

/** Samples both sources so a count mismatch shows the badge and the server value. */
const badgeAndServer = async (page: Page, reader: Account, roomId: string, roomName: string) => {
  const [badge, server] = await Promise.all([
    sidebarCount(page, roomName),
    serverCount(reader, roomId),
  ]);
  return { badge, server };
};

const expectUnreadCounts = (
  page: Page,
  reader: Account,
  roomId: string,
  roomName: string,
  count: number
) =>
  expect
    .poll(() => badgeAndServer(page, reader, roomId, roomName), { timeout: 30_000 })
    .toEqual({ badge: count, server: count });

/** Saves a screenshot when OPEN_ROOM_READ_SHOTS names a directory. */
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

/** Keeps the pointer off the sidebar, whose rows swap their badge for buttons under it. */
const parkPointer = (page: Page) => page.mouse.move(VIEWPORT.width - 40, VIEWPORT.height / 2);

/** Returning at the live edge reads both short and long gaps without moving the unread line. */
const readOnFocus = async (page: Page, browserName: string) => {
  const reader = await registerAndLogin(`${browserName}_focus_reader`);
  const writer = await registerAndLogin(`${browserName}_focus_writer`);
  const roomName = `Harbor Log ${browserName} ${RUN}`;
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: roomName,
    invite: [writer.userId],
  });
  await joinRoom(HOMESERVER, writer.accessToken, roomId);

  const labels = new Map<string, string>();
  const label = (eventId: string) => labels.get(eventId) ?? eventId;
  const send = async (title: string) => {
    const eventId = await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, message(title));
    labels.set(eventId, title);
    return eventId;
  };
  let lastRead = '';
  for (let index = 1; index <= HISTORY - 2; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    lastRead = await send(`Log entry ${index}`);
  }
  // The reader read the room, then two more messages came.
  await matrixFetch(
    HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(lastRead)}`,
    {
      method: 'POST',
      accessToken: reader.accessToken,
      body: JSON.stringify({ thread_id: 'main' }),
    }
  );
  await send(`Log entry ${HISTORY - 1}`);
  await send(`Log entry ${HISTORY}`);

  await shortenSyncPolls(page);
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: reader.username,
    password: PASSWORD,
  });
  await parkPointer(page);
  const receipts = recordReceipts(page, label);

  // Opening the room reads its two new messages, which fit on screen below the line.
  await openPath(page, `/home/${encodeURIComponent(roomId)}/`);
  await expect(inTimeline(page, `Log entry ${HISTORY}:`)).toBeVisible({
    timeout: 60_000,
  });
  await expect
    .poll(() => receipts.map((receipt) => receipt.event), { timeout: 20_000 })
    .toContain(`Log entry ${HISTORY}`);
  expect(await unreadLineRows(page)).toEqual([
    expect.stringContaining(`Log entry ${HISTORY - 1}:`),
  ]);
  receipts.splice(0);

  // Five messages arrive while the reader is in another window: nothing is read.
  await blurWindow(page);
  for (let index = 1; index <= 5; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await send(`Away message ${index}`);
  }
  await expect(inTimeline(page, 'Away message 5:')).toBeInViewport({
    timeout: 30_000,
  });
  await expectUnreadCounts(page, reader, roomId, roomName, 5);
  await expect.poll(async () => (await scrollArea(page)).gap).toBeLessThanOrEqual(2);
  await syncRoundTrips(page, 1);
  expect(await badgeAndServer(page, reader, roomId, roomName)).toEqual({ badge: 5, server: 5 });
  expect(receipts, 'receipts while the window is not focused').toEqual([]);

  // Back at the live edge, the five short messages are read and the line stays above the first.
  await refocusWindow(page);
  const shortReceipt = [{ type: 'm.read', event: 'Away message 5', thread: 'main' }];
  await expect
    .poll(() => receipts, { timeout: 15_000, message: 'a receipt for the newest message' })
    .toEqual(shortReceipt);
  expect(await unreadLineRows(page)).toEqual([expect.stringContaining('Away message 1:')]);
  await expectUnreadCounts(page, reader, roomId, roomName, 0);
  await syncRoundTrips(page);
  expect(await badgeAndServer(page, reader, roomId, roomName)).toEqual({ badge: 0, server: 0 });
  expect(receipts, 'one receipt after refocusing at the live edge').toEqual(shortReceipt);
  await shot(page, `${browserName}-refocus-five-read`);
  receipts.splice(0);

  await page.reload();
  await expect(inTimeline(page, 'Away message 5:')).toBeInViewport({ timeout: 60_000 });
  await syncRoundTrips(page);
  await expectUnreadCounts(page, reader, roomId, roomName, 0);
  // Startup can post from the cached timeline before its catch-up sync, but neither repeats
  // the receipt through the fifth message nor rolls back the count the server persisted.
  expect(receipts, 'receipts after reloading the room just read').toEqual(
    receipts.length === 0 ? [] : [{ type: 'm.read', event: `Log entry ${HISTORY}`, thread: 'main' }]
  );
  receipts.splice(0);

  const sendReports = async (title: string) => {
    for (let index = 1; index <= 12; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      const eventId = await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
        msgtype: 'm.text',
        body: [
          `${title} ${index}: the north quay inspection found three loose bollards.`,
          'The harbor master asked for a repair crew before the weekend.',
          'Two pilots reported fog at the outer buoys after midnight.',
          'The ferry schedule moves by ten minutes until the repairs end.',
          'Nothing else to report for this watch.',
        ].join('\n'),
      });
      labels.set(eventId, `${title} ${index}`);
    }
  };

  // The twelve long messages that arrive while away span more than a screen.
  await blurWindow(page);
  await sendReports('Long report');
  await expect(inTimeline(page, 'Long report 12:')).toBeVisible({
    timeout: 30_000,
  });
  await expectUnreadCounts(page, reader, roomId, roomName, 12);
  await expect.poll(async () => (await scrollArea(page)).gap).toBeLessThanOrEqual(2);
  expect(receipts, 'receipts while the window is not focused').toEqual([]);

  // Returning reads through the newest report even though the line takes the view away from it.
  await refocusWindow(page);
  const longReceipt = [{ type: 'm.read', event: 'Long report 12', thread: 'main' }];
  await expect.poll(() => receipts, { timeout: 15_000 }).toEqual(longReceipt);
  await expectUnreadCounts(page, reader, roomId, roomName, 0);
  await expect.poll(() => unreadLineInView(page), { timeout: 15_000 }).toBe(true);
  expect(await unreadLineRows(page)).toEqual([expect.stringContaining('Long report 1:')]);
  expect((await scrollArea(page)).gap).toBeGreaterThan(2);
  expect(receipts).toEqual(longReceipt);
  await shot(page, `${browserName}-refocus-at-line`);

  await backToBottom(page);
  await expectUnreadCounts(page, reader, roomId, roomName, 0);
  await syncRoundTrips(page);
  expect(await badgeAndServer(page, reader, roomId, roomName)).toEqual({ badge: 0, server: 0 });
  expect(receipts, 'receipts after scrolling to the live edge again').toEqual(longReceipt);
  expect(await unreadLineInView(page)).toBe(false);

  // The divider is still there, but with nothing new it must not pull the reader away from latest.
  await blurWindow(page);
  await refocusWindow(page);
  await syncRoundTrips(page, 1);
  await shot(page, `${browserName}-refocus-without-arrivals`);
  expect(
    (await scrollArea(page)).gap,
    'gap after returning with no new messages'
  ).toBeLessThanOrEqual(2);
  expect(receipts, 'receipts after returning with no new messages').toEqual(longReceipt);

  // A later burst starts a fresh boundary, and returning reads it without a scroll to latest.
  receipts.splice(0);
  await blurWindow(page);
  await sendReports('Follow-up report');
  await expect(inTimeline(page, 'Follow-up report 12:')).toBeInViewport({ timeout: 30_000 });
  await expectUnreadCounts(page, reader, roomId, roomName, 12);
  await expect.poll(async () => (await scrollArea(page)).gap).toBeLessThanOrEqual(2);
  expect(receipts, 'receipts while away for the later burst').toEqual([]);
  const followUpReceipt = [{ type: 'm.read', event: 'Follow-up report 12', thread: 'main' }];
  await refocusWindow(page, true);
  await expect.poll(() => receipts).toEqual(followUpReceipt);
  await expect.poll(() => unreadLineInView(page)).toBe(true);
  expect(await unreadLineRows(page)).toEqual([expect.stringContaining('Follow-up report 1:')]);
  expect((await scrollArea(page)).gap).toBeGreaterThan(2);
  await expectUnreadCounts(page, reader, roomId, roomName, 0);
  expect(receipts, 'one receipt despite repeated focus notifications').toEqual(followUpReceipt);
};

/** A second Matrix session can advance the read position without moving the open timeline. */
const readAcrossClients = async (
  page: Page,
  browserName: string,
  mode:
    | 'history'
    | 'partial'
    | 'partial-refocus'
    | 'classic-reply'
    | 'visible'
    | 'thread-only'
    | 'thread-after-edit' = 'history'
) => {
  // Keep some of the unread rows below the viewport when Jump shows the first one.
  const classicReply = mode === 'classic-reply';
  if (mode === 'partial' || classicReply) await page.setViewportSize({ ...VIEWPORT, height: 460 });
  const scenario = `${browserName}_${mode}`;
  const partialAdvance = mode === 'partial' || mode === 'partial-refocus' || classicReply;
  const threadCount = Number(
    mode === 'thread-only' || mode === 'thread-after-edit' || classicReply
  );
  const reader = await registerAndLogin(`${scenario}_reader`);
  const writer = await registerAndLogin(`${scenario}_writer`);
  const roomName = `Quay Watch ${browserName} ${RUN}`;
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: roomName,
    invite: [writer.userId],
  });
  await joinRoom(HOMESERVER, writer.accessToken, roomId);
  const send = (body: string, expanded = false) =>
    sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
      msgtype: 'm.text',
      body,
      ...(expanded && { 'io.mindroom.thread_summary': true }),
    });
  const prior = await send('Last watch: the supply boat left at dusk.');
  // Fill the default 20-event startup window without adding any visible messages or replies.
  for (let index = 0; index < 20; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await sendStateEvent(HOMESERVER, reader.accessToken, roomId, 'org.example.quay_watch', '', {
      index,
    });
  }
  // The API session is separate from the device signed in by the browser below.
  await postReadReceipt(HOMESERVER, reader.accessToken, roomId, prior, 'main');
  const replyTitle = 'Mooring inspection reply:';
  let first = '';
  let second = '';
  let replyId = '';
  let fourth = '';
  let newest = '';
  for (let index = 1; index <= 5; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    newest = await send(
      [
        `Watch report ${index}: the crew finished a circuit of the north quay.`,
        'The tide gauge is back in service after its morning inspection.',
        'Two barges are waiting for the fog to lift.',
        'The replacement lines are in the west shed.',
        'Leave enough space for the noon ferry to turn.',
        'The next watch should check the lamp at the outer buoy.',
        // A Jump must reveal the divider below this row, not the top of the read report.
        ...(mode === 'partial' && index === 2
          ? Array.from({ length: 32 }, (_, i) => `Inspection point ${i + 1}: no repairs needed.`)
          : []),
      ].join('\n\n'),
      mode === 'partial' && index === 2
    );
    if (index === 1) first = newest;
    if (index === 2) {
      second = newest;
      if (classicReply) {
        // eslint-disable-next-line no-await-in-loop
        replyId = await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
          ...answerIn(
            first,
            [
              replyTitle,
              ...Array.from(
                { length: 32 },
                (_, i) => `Tie-off point ${i + 1}: line checked and secure.`
              ),
            ].join('\n\n')
          ),
          'io.mindroom.thread_summary': true,
        });
      }
    }
    if (index === 4) fourth = newest;
  }
  if (threadCount && !classicReply) {
    await sendRoomMessage(
      HOMESERVER,
      writer.accessToken,
      roomId,
      answerIn(prior, 'The boat is back.')
    );
  }

  const older = deferred<void>();
  await page.route(
    (url) =>
      decodeURIComponent(url.pathname).endsWith(`/rooms/${roomId}/messages`) &&
      url.searchParams.get('dir') === 'b',
    async (route) => {
      await older.promise;
      await route.continue();
    }
  );
  const latest = inTimeline(page, 'Watch report 5:');
  const jump = page.getByRole('button', { name: 'Jump to Unread', exact: true });
  const mark = page.getByRole('button', { name: 'Mark as Read', exact: true });
  try {
    await shortenSyncPolls(page);
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
    });
    if (classicReply) {
      await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'classic' });
    }
    await parkPointer(page);
    await blurWindow(page);
    const receipts = recordReceipts(page, (id) => id);
    await openPath(page, `/home/${encodeURIComponent(roomId)}/`);
    await expect(latest).toBeInViewport({ timeout: 60_000 });
    await expect(jump).toBeVisible();
    await expect.poll(async () => (await scrollArea(page)).gap).toBeLessThanOrEqual(2);

    // At the newest row without the prior marker, focus must not discard the unread history.
    await refocusWindow(page);
    await expectUnreadCounts(page, reader, roomId, roomName, 5 + threadCount);
    await syncRoundTrips(page);
    expect(receipts, 'refocus with the prior marker still unloaded').toEqual([]);

    // The advance alone must not move the blurred browser or send a receipt.
    if (partialAdvance) {
      await blurWindow(page);
      await Promise.all([
        waitForMainReceipt(page, roomId, reader.userId, second),
        postReadReceipt(HOMESERVER, reader.accessToken, roomId, second, 'main'),
      ]);
      await syncRoundTrips(page);
      await expectUnreadCounts(page, reader, roomId, roomName, 3 + threadCount);
      await expect(latest).toBeInViewport();
      await expect.poll(async () => (await scrollArea(page)).gap).toBeLessThanOrEqual(2);
      if (mode === 'partial-refocus') {
        for (const report of [3, 4, 5]) {
          // eslint-disable-next-line no-await-in-loop
          await expect(inTimeline(page, `Watch report ${report}:`)).toBeAttached();
        }
        expect(receipts, 'a remote advance while blurred does not read the rest').toEqual([]);
        const beforeFocus = await latest.boundingBox();
        if (!beforeFocus) throw new Error('The newest main row must be in view before refocus');

        await refocusWindow(page);
        const read = [{ type: 'm.read', event: newest, thread: 'main' }];
        await expect.poll(() => receipts, { timeout: 12_000 }).toEqual(read);
        await expectUnreadCounts(page, reader, roomId, roomName, 0);
        await expect(latest).toBeInViewport();
        await expect.poll(async () => (await scrollArea(page)).gap).toBeLessThanOrEqual(2);
        const afterFocus = await latest.boundingBox();
        if (!afterFocus) throw new Error('Refocus moved the newest main row out of view');
        expect(Math.abs(afterFocus.y - beforeFocus.y)).toBeLessThanOrEqual(2);
        await expect(jump).toBeHidden();
        await syncRoundTrips(page);
        expect(receipts, 'refocus reads once without jumping').toEqual(read);
        await shot(page, `${scenario}-refocus-read`);

        await page.reload();
        await expect(latest).toBeInViewport({ timeout: 60_000 });
        await expect(jump).toBeHidden();
        await syncRoundTrips(page);
        await expectUnreadCounts(page, reader, roomId, roomName, 0);
        expect(receipts, 'reload does not repeat the main receipt').toEqual(read);
        return;
      }
      const report = page.locator(`[data-message-id="${classicReply ? replyId : second}"]`).first();
      await expect
        .poll(async () => (await report.boundingBox())?.height ?? 0)
        .toBeGreaterThan((await scrollArea(page)).height);
      await expect(inTimeline(page, 'Watch report 3:')).not.toBeInViewport();
      await jump.click();
    } else {
      // An explicit jump fetches the detached marker if no other device advanced it.
      await Promise.all([
        page.waitForResponse(
          (response) =>
            response.ok() &&
            decodeURIComponent(new URL(response.url()).pathname).endsWith(
              `/rooms/${roomId}/context/${prior}`
            )
        ),
        jump.click(),
      ]);
    }
    older.resolve();
    const firstUnreadText = classicReply ? replyTitle : `Watch report ${partialAdvance ? 3 : 1}:`;
    const firstUnread = inTimeline(page, firstUnreadText);
    await expect(firstUnread).toBeInViewport({ timeout: 30_000 });
    await expect.poll(() => unreadLineInView(page)).toBe(true);
    expect(await unreadLineRows(page)).toEqual([expect.stringContaining(firstUnreadText)]);
    await expect.poll(async () => (await scrollArea(page)).gap).toBeGreaterThan(2);
    await blurWindow(page);
    await refocusWindow(page);
    await syncRoundTrips(page);
    await expectUnreadCounts(
      page,
      reader,
      roomId,
      roomName,
      (partialAdvance ? 3 : 5) + threadCount
    );
    expect(receipts, 'refocus while reading older rows').toEqual([]);
    expect(await unreadLineInView(page), 'the divider stays visible after Jump').toBe(true);
    await shot(page, `${scenario}-jump-divider`);

    if (classicReply) return;

    if (mode === 'visible') {
      await expect(latest).not.toBeInViewport();
      await expect(jump).toBeHidden();
      const beforeAdvance = await firstUnread.boundingBox();
      if (!beforeAdvance) throw new Error('Expected the old unread row to be visible');
      await blurWindow(page);
      await Promise.all([
        waitForMainReceipt(page, roomId, reader.userId, fourth),
        postReadReceipt(HOMESERVER, reader.accessToken, roomId, fourth, 'main'),
      ]);
      await syncRoundTrips(page);
      await expectUnreadCounts(page, reader, roomId, roomName, 1);
      expect(await unreadLineInView(page)).toBe(true);
      expect(await unreadLineRows(page)).toEqual([expect.stringContaining(firstUnreadText)]);
      const afterAdvance = await firstUnread.boundingBox();
      if (!afterAdvance)
        throw new Error('The external receipt moved the old unread row out of view');
      expect(Math.abs(afterAdvance.y - beforeAdvance.y)).toBeLessThanOrEqual(2);
      await expect(latest).not.toBeInViewport();
      await shot(page, `${scenario}-remote-advance`);
      await expect(jump).toBeVisible({ timeout: 5_000 });
      await expect(mark).toBeVisible();
      await jump.click();
      await expect(latest).toBeInViewport();
      await expect.poll(() => unreadLineInView(page)).toBe(true);
      expect(await unreadLineRows(page)).toEqual([expect.stringContaining('Watch report 5:')]);
      await expect(jump).toBeHidden();
      await shot(page, `${scenario}-after-jump`);
      await syncRoundTrips(page);
      await expectUnreadCounts(page, reader, roomId, roomName, 1);
      expect(receipts, 'the browser did not advance the main receipt').toEqual([]);
      return;
    }

    if (mode === 'thread-after-edit') {
      await sendMessageEdit(
        HOMESERVER,
        writer.accessToken,
        roomId,
        newest,
        'Watch report 5: the log was corrected.'
      );
      await expect(inTimeline(page, 'the log was corrected.')).toBeAttached();
    }
    const beforeClear = await firstUnread.boundingBox();
    if (!beforeClear) throw new Error('Expected the first unread row to be visible');
    await Promise.all([
      waitForMainReceipt(page, roomId, reader.userId, newest),
      postReadReceipt(HOMESERVER, reader.accessToken, roomId, newest, 'main'),
    ]);
    await syncRoundTrips(page);
    await expectUnreadCounts(page, reader, roomId, roomName, threadCount);
    expect(await unreadLineInView(page)).toBe(true);
    await expect.poll(async () => (await scrollArea(page)).gap).toBeGreaterThan(2);
    const afterClear = await firstUnread.boundingBox();
    if (!afterClear) throw new Error('The external receipt moved the first unread row out of view');
    expect(Math.abs(afterClear.y - beforeClear.y)).toBeLessThanOrEqual(2);
    if (threadCount) await blurWindow(page);
    await backToBottom(page);
    await expect(latest).toBeInViewport();
    if (threadCount) {
      await expect.poll(() => unreadLineInView(page)).toBe(false);
      await expect(jump).toBeVisible();
      await expect(mark).toBeVisible();
      await shot(page, `${scenario}-remote-clear`);
      await jump.click();
      await expect.poll(() => unreadLineInView(page), { timeout: 5_000 }).toBe(true);
      expect(await unreadLineRows(page)).toEqual([expect.stringContaining(firstUnreadText)]);
      await shot(page, `${scenario}-after-jump`);
      await backToBottom(page);
      await expect(mark).toBeVisible();
      await syncRoundTrips(page);
      await expectUnreadCounts(page, reader, roomId, roomName, threadCount);
      expect(receipts, 'jumping to the old divider did not read the thread').toEqual([]);
      return;
    }
    await expect(jump).toBeHidden();
    await page.reload();
    await expect(latest).toBeInViewport({ timeout: 60_000 });
    await expect(jump).toBeHidden();
    await syncRoundTrips(page);
    await expectUnreadCounts(page, reader, roomId, roomName, 0);
    expect(receipts, 'the separate Matrix session alone read the five messages').toEqual([]);
  } finally {
    older.resolve();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
};

/**
 * A room with two unread threads, one of which holds an older reply of the reader's, and unread
 * messages: its sidebar badge equals the server's count before the room opens, while it is open,
 * and after the reader leaves it. The messages after the threads push them out of the first
 * /sync's rows, so the client loads the threads' replies only when the room opens.
 */
const openRoomBadge = async (page: Page, browserName: string) => {
  const reader = await registerAndLogin(`${browserName}_badge_reader`);
  const writer = await registerAndLogin(`${browserName}_badge_writer`);
  const roomName = `Supply Desk ${browserName} ${RUN}`;
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: roomName,
    invite: [writer.userId],
  });
  await joinRoom(HOMESERVER, writer.accessToken, roomId);
  const otherName = `Quiet Corner ${browserName} ${RUN}`;
  const otherId = await createRoom(HOMESERVER, reader.accessToken, { name: otherName });

  const say = (content: Record<string, unknown>, account: Account = writer) =>
    sendRoomMessage(HOMESERVER, account.accessToken, roomId, content);
  const asked = await say(message('Which crates go to berth four'));
  // The reader once answered in this thread; then the writer wrote twice more there.
  await say(answerIn(asked, 'The red crates, as last week.'), reader);
  await say(answerIn(asked, 'Two of them are still on the quay, can you check?'));
  await say(answerIn(asked, 'Also the forklift needs a new battery.'));
  const second = await say(message('Who signs the delivery notes today'));
  for (let index = 1; index <= 3; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await say(answerIn(second, `Delivery note ${index} is waiting at the gate.`));
  }
  for (let index = 1; index <= 24; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await say(message(`Gate log ${index}`));
  }
  await say(message('The crane inspection moved to Thursday'));

  await shortenSyncPolls(page);
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: reader.username,
    password: PASSWORD,
  });
  await parkPointer(page);
  await openPath(page, `/home/${encodeURIComponent(otherId)}/`);
  await expect(page.getByRole('link', { name: roomName }).first()).toBeVisible({
    timeout: 60_000,
  });

  await syncRoundTrips(page);
  const before = await badgeAndServer(page, reader, roomId, roomName);
  expect(before.server, 'server count before the room opens').toBeGreaterThan(0);
  expect(before.badge, 'badge before the room opens').toBe(before.server);

  await openPath(page, `/home/${encodeURIComponent(roomId)}/`);
  await expect(inTimeline(page, 'The crane inspection moved to Thursday')).toBeVisible({
    timeout: 60_000,
  });
  await page.waitForTimeout(3_000);
  await syncRoundTrips(page);
  const open = await badgeAndServer(page, reader, roomId, roomName);
  // The two threads stay unread: the reader opened neither.
  expect(open.server, 'server count with the room open').toBeGreaterThanOrEqual(5);
  expect(open.badge, 'badge with the room open').toBe(open.server);
  await shot(page, `${browserName}-open-room-badge`);

  // Get a new main-timeline message while scrolled away, then dismiss a menu in the older rows.
  const area = await scrollArea(page);
  await page.mouse.move(area.x, area.y);
  await page.mouse.wheel(0, area.top - area.bottom);
  await expect.poll(async () => (await scrollArea(page)).gap).toBeGreaterThan(2);
  const receipts = recordReceipts(page, (id) => id);
  const tailId = await say(message('Rain later at the wharf'));
  await expect.poll(() => sidebarCount(page, roomName)).toBe(open.badge + 1);
  await expect(inTimeline(page, 'Rain later at the wharf:')).not.toBeInViewport();

  const rowId = await page.getByTestId('room-virtual-inner').evaluate((list, viewport) => {
    const visible = Array.from(list.querySelectorAll('[data-message-id]')).find((row) => {
      const { top, bottom } = row.getBoundingClientRect();
      return (
        top >= viewport.top && bottom <= viewport.bottom && row.textContent?.includes('Gate log')
      );
    });
    return visible?.getAttribute('data-message-id');
  }, area);
  expect(rowId).toBeTruthy();
  const row = page.locator(`[data-message-id="${rowId}"]`);
  await row.hover();
  const more = row.getByRole('button', { name: 'More Options', exact: true });
  const opener = await more.elementHandle();
  await more.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await parkPointer(page);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect.poll(() => opener.evaluate((button) => button.matches(':focus'))).toBe(true);
  const stillUnread = open.badge + 1;
  await syncRoundTrips(page);
  expect(await badgeAndServer(page, reader, roomId, roomName)).toEqual({
    badge: stillUnread,
    server: stillUnread,
  });
  expect(receipts, 'receipts after dismissing the menu').toEqual([]);

  await page.keyboard.press('Escape');
  await expect.poll(() => receipts).toEqual([{ type: 'm.read', event: tailId, thread: 'main' }]);
  await expect(page.getByRole('textbox', { name: 'Send a message...', exact: true })).toBeFocused();
  // Plain Escape reads the room's messages, so only the five unopened replies stay unread.
  await expect.poll(() => serverCount(reader, roomId)).toBe(5);

  await openPath(page, `/home/${encodeURIComponent(otherId)}/`);
  await syncRoundTrips(page);
  const after = await badgeAndServer(page, reader, roomId, roomName);
  expect(after, 'unread replies after leaving the room').toEqual({ badge: 5, server: 5 });
};

/**
 * A reload keeps a room's badge while the client starts: the room has two unread messages after
 * the reader's own receipt, and its row shows 2 in every frame it is on screen.
 */
const badgeThroughReload = async (page: Page, browserName: string) => {
  const reader = await registerAndLogin(`${browserName}_reload_reader`);
  const writer = await registerAndLogin(`${browserName}_reload_writer`);
  const roomName = `Tide Table ${browserName} ${RUN}`;
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: roomName,
    invite: [writer.userId],
  });
  await joinRoom(HOMESERVER, writer.accessToken, roomId);
  const reading = (index: number) =>
    sendRoomMessage(HOMESERVER, writer.accessToken, roomId, message(`Tide reading ${index}`));
  let lastRead = '';
  for (let index = 1; index <= 4; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    lastRead = await reading(index);
  }
  // The reader read the room, then two more messages came. (The server resets the counts on any
  // receipt, wherever it points, so the receipt names the newest message of its time.)
  await matrixFetch(
    HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(lastRead)}`,
    {
      method: 'POST',
      accessToken: reader.accessToken,
      body: JSON.stringify({ thread_id: 'main' }),
    }
  );
  await reading(5);
  await reading(6);

  await shortenSyncPolls(page);
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: reader.username,
    password: PASSWORD,
  });
  await parkPointer(page);
  await expect.poll(() => sidebarCount(page, roomName), { timeout: 60_000 }).toBe(2);
  await syncRoundTrips(page);

  // Every frame after the reload records what the room's row shows, from when it first shows.
  await page.addInitScript((name: string) => {
    const samples: string[] = [];
    (window as unknown as { badgeSamples: string[] }).badgeSamples = samples;
    const sample = () => {
      const row = Array.from(document.querySelectorAll('a')).find((link) =>
        link.textContent?.includes(name)
      );
      if (row) samples.push((row.textContent ?? '').replace(name, '').replace(/\D/g, ''));
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, roomName);
  await page.reload();
  await expect.poll(() => sidebarCount(page, roomName), { timeout: 60_000 }).toBe(2);
  await syncRoundTrips(page);
  const settled = await badgeAndServer(page, reader, roomId, roomName);
  const samples = await page.evaluate(
    () => (window as unknown as { badgeSamples: string[] }).badgeSamples
  );
  expect(samples.length, 'frames with the row').toBeGreaterThan(0);
  expect([...new Set(samples)], 'what the row showed after the reload').toEqual(['2']);
  expect(settled).toEqual({ badge: 2, server: 2 });
};

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

/** Runs a case in Playwright's WebKit, in a page of the spec's viewport. */
const inWebKit = async (run: (page: Page) => Promise<void>) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  const browser: Browser = await launchWebKit();
  try {
    const page = await (await browser.newContext({ viewport: VIEWPORT })).newPage();
    await run(page);
  } finally {
    await browser.close();
  }
};

test('returning at the live edge reads the room and keeps the unread line (Chromium)', async ({
  page,
}) => {
  await readOnFocus(page, 'chromium');
});

test('returning at the live edge reads the room and keeps the unread line (WebKit)', async () => {
  await inWebKit((page) => readOnFocus(page, 'webkit'));
});

test('the open room’s badge equals the server’s count (Chromium)', async ({ page }) => {
  await openRoomBadge(page, 'chromium');
});

test('the open room’s badge equals the server’s count (WebKit)', async () => {
  await inWebKit((page) => openRoomBadge(page, 'webkit'));
});

test('a reload keeps the room’s badge while the client starts (Chromium)', async ({ page }) => {
  await badgeThroughReload(page, 'chromium');
});

test('a reload keeps the room’s badge while the client starts (WebKit)', async () => {
  await inWebKit((page) => badgeThroughReload(page, 'webkit'));
});

test.describe('a room with an unloaded read marker', () => {
  test('Jump to Unread loads the marker and another client can clear the badge (Chromium)', async ({
    page,
  }) => {
    await readAcrossClients(page, 'chromium');
  });

  test('Jump to Unread loads the marker and another client can clear the badge (WebKit)', async () => {
    await inWebKit((page) => readAcrossClients(page, 'webkit'));
  });

  test('Jump to Unread uses the marker another client advanced (Chromium)', async ({ page }) => {
    await readAcrossClients(page, 'chromium', 'partial');
  });

  test('Jump to Unread uses the marker another client advanced (WebKit)', async () => {
    await inWebKit((page) => readAcrossClients(page, 'webkit', 'partial'));
  });

  for (const { mode, title } of [
    { mode: 'classic-reply', title: 'Classic Jump shows the first unread threaded reply' },
    { mode: 'partial-refocus', title: 'refocus reads a remote partial advance without jumping' },
    { mode: 'visible', title: 'a visible old divider does not hide Jump to Unread' },
    { mode: 'thread-only', title: 'Jump to Unread keeps the divider when only threads are unread' },
    {
      mode: 'thread-after-edit',
      title: 'an invisible edit cannot replace the usable unread divider',
    },
  ] as const) {
    test(`${title} (Chromium)`, async ({ page }) => readAcrossClients(page, 'chromium', mode));
    test(`${title} (WebKit)`, async () =>
      inWebKit((page) => readAcrossClients(page, 'webkit', mode)));
  }
});
