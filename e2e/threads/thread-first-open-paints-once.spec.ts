import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { COMPACT_VIEW, expectCompactCardCount } from '../helpers/compactCards';
import { createRoom } from '../helpers/createRoom';
import { deferred, settlePaint } from '../helpers/threadHistory';
import { WEBKIT_EXECUTABLE } from '../helpers/webkit';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  joinRoom,
  postReadReceipt,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
  threadRelation,
  type MatrixSession,
} from '../helpers/matrix';

// The first open of a thread the client knows only from its card (its root and newest reply,
// with the replies between them on the server) paints once: the first frame that shows replies
// already holds the ones between, with a long agent reply whole (its sidecar loaded), and no
// later frame adds a row above them, replaces the reply's preview, or shows a loading box or line.
// The client holds that first paint for at most 600 ms (THREAD_FIRST_PAINT_CAP_MS): when the
// thread's replies or the long reply's sidecar reach the page later than that, as on a loaded
// machine, it paints what it has, and the checks of the one paint do not apply.
// THREAD_FIRST_OPEN_SHOTS names a directory for the screencast frames of the open.
const PASSWORD = 'thread-first-open-password';
const SHOTS = process.env.THREAD_FIRST_OPEN_SHOTS;
const SAMPLE_MS = 4_000;
const FIRST_PAINT_CAP_MS = 600;
const REPLIES = 12;
const ROOM_MESSAGES_AFTER = 25;
const SIDECAR_HOLD_MS = 110;
const FOLDED_SIDECAR_HOLD_MS = 900;
const SUMMARY = 'Release summary';
const SIDECAR_ONLY = 'This closing paragraph is only in the sidecar.';
const SAMPLE_OPTIONS = { marker: SIDECAR_ONLY, sampleMs: SAMPLE_MS };

test.use({
  viewport: { width: 1440, height: 900 },
  launchOptions: async ({ browserName }, provide) =>
    provide(
      browserName === 'chromium' ? CHROMIUM_WITH_SCROLLBARS : { executablePath: WEBKIT_EXECUTABLE }
    ),
});

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

type Frame = {
  t: number;
  /** The thread's rows in the DOM, in order. */
  ids: string[];
  /** The rows at least partly in view, in order. */
  visible: string[];
  /** The tops of the rows in view, from the top of the scroll area, in order. */
  tops: number[];
  /** Whether the long reply's row shows its whole text (null while it is not mounted). */
  longWhole: boolean | null;
  /** Whether the list shows the "Loading full response" line anywhere. */
  loadingLine: boolean;
  fold?: { closed: boolean; textTops: (number | null)[] };
};

type SampleTarget = { longId: string; markers?: { id: string; text: string }[] };

type SamplerWindow = {
  firstOpenFrames: Frame[];
  firstOpenLoads: { replies?: number; sidecar?: number };
  startFirstOpenFrames: (releaseSidecar?: boolean) => void;
  releaseFirstOpenSidecar?: (which: 0 | 1) => Promise<void>;
};

const readSamples = (page: Page) =>
  page.evaluate(() => {
    const win = window as unknown as SamplerWindow;
    return { frames: win.firstOpenFrames ?? [], loads: win.firstOpenLoads ?? {} };
  });

const send = (session: MatrixSession, roomId: string, content: Record<string, unknown>) =>
  sendRoomMessage(HOMESERVER, session.accessToken, roomId, content, 'tfo');

/** An agent's long reply as MindRoom sends one: a preview event and the whole content in a file. */
const sendLongReply = async (
  agent: MatrixSession,
  roomId: string,
  rootId: string,
  { lineCount = 40, previewLength = 600, groupedCaption = false } = {}
) => {
  const lines = Array.from(
    { length: lineCount },
    (_, index) =>
      `- Check ${index + 1}: the deploy of service ${
        index + 1
      } passed, see https://status.example.org/checks/${index + 1} for its log.`
  );
  const body = `${SUMMARY}\n\n${lines.join('\n')}\n\n${SIDECAR_ONLY}`;
  const full = {
    msgtype: 'm.text',
    body,
    format: 'org.matrix.custom.html',
    formatted_body: `<p>${SUMMARY}</p><ul>${lines
      .map((line) => `<li>${line.slice(2)}</li>`)
      .join('')}</ul><p>${SIDECAR_ONLY}</p>`,
    'io.mindroom.stream_status': 'completed',
    ...threadRelation(rootId),
  };
  const upload = async (filename: string, mimetype: string, body: Buffer<ArrayBuffer>) => {
    const response = await fetch(`${HOMESERVER}/_matrix/media/v3/upload?filename=${filename}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agent.accessToken}`, 'Content-Type': mimetype },
      body,
    });
    expect(response.ok).toBe(true);
    const { content_uri: url } = (await response.json()) as { content_uri: string };
    return url;
  };
  const sidecar = Buffer.from(JSON.stringify(full));
  const url = await upload('message-content.json', 'application/json', sidecar);
  const submission = { id: 'ribbon-checklist', version: 2, total: 2 };
  let anchorId: string | undefined;
  if (groupedCaption) {
    const filename = 'ribbon-checklist.dat';
    const file = Buffer.from('Blue ribbon checklist.');
    const mimetype = 'application/octet-stream';
    anchorId = await send(agent, roomId, {
      msgtype: 'm.file',
      body: filename,
      filename,
      info: { mimetype, size: file.length },
      url: await upload(filename, mimetype, file),
      'io.mindroom.submission': { ...submission, index: 0, role: 'attachment', more: true },
      ...threadRelation(rootId),
    });
  }
  const preview = `${body.slice(0, previewLength)}\n\n[Message continues in attached file]`;
  const id = await send(agent, roomId, {
    msgtype: 'm.file',
    body: preview,
    filename: 'message-content.json',
    info: { mimetype: 'application/json', size: sidecar.length },
    url,
    'io.mindroom.long_text': {
      version: 2,
      encoding: 'matrix_event_content_json',
      original_event_size: sidecar.length,
      preview_size: preview.length,
      is_complete_content: true,
    },
    ...(groupedCaption && {
      'io.mindroom.submission': { ...submission, index: 1, role: 'caption', more: false },
    }),
    ...threadRelation(rootId),
  });
  return { id: anchorId ?? id, url };
};

/**
 * Samples the open thread after every painted frame into `window.firstOpenFrames`. The sample is
 * a task that runs ahead of the page's own (`user-blocking`), so it reads what the frame painted:
 * behind them it would also read what they commit before the next frame, which that frame's
 * layout work (the room's footer inset, a pin to the end) still changes before anything paints.
 */
const installFrameSampler = (
  options: typeof SAMPLE_OPTIONS & {
    target: SampleTarget;
    mediaPath?: string;
    mediaOrigin?: string;
    holdMs?: readonly [visible: number, folded: number];
  }
) => {
  const win = window as unknown as SamplerWindow;
  let start = performance.now();
  win.firstOpenFrames = [];
  win.firstOpenLoads = {};
  new PerformanceObserver((list) =>
    list.getEntries().forEach((entry) => {
      const { name, startTime, responseEnd } = entry as PerformanceResourceTiming;
      const loads = win.firstOpenLoads;
      if (options.mediaPath) {
        // Prefetch can start before the click; what matters is when the body can reach the app.
        if (
          responseEnd >= start &&
          name.startsWith(`${options.mediaOrigin}/`) &&
          decodeURIComponent(new URL(name).pathname).endsWith(options.mediaPath)
        ) {
          loads.sidecar ??= responseEnd - start;
        }
      } else if (startTime >= start) {
        if (name.includes('/relations/')) loads.replies ??= responseEnd - start;
        if (name.includes('/media/download/')) loads.sidecar ??= responseEnd - start;
      }
    })
  ).observe({ type: 'resource' });
  const { scheduler } = window as unknown as {
    scheduler?: { postTask: (task: () => void, options: { priority: 'user-blocking' }) => void };
  };
  const afterPaint = () =>
    requestAnimationFrame(() => {
      if (scheduler) scheduler.postTask(sample, { priority: 'user-blocking' });
      else setTimeout(sample, 0);
    });
  const sample = () => {
    const inner = document.querySelector<HTMLElement>('[data-timeline-rows][data-thread-count]');
    let scroller = inner?.parentElement ?? null;
    while (scroller && !/^(auto|scroll)$/.test(window.getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    const { longId, markers } = options.target;
    if (!scroller || !inner || window.getComputedStyle(inner).visibility === 'hidden') {
      // Missing or hidden rows are empty frames too, including after the first readable frame.
      win.firstOpenFrames.push({
        t: performance.now() - start,
        ids: [],
        visible: [],
        tops: [],
        longWhole: null,
        loadingLine: false,
      });
    } else {
      const box = scroller.getBoundingClientRect();
      const composer = document.querySelector<HTMLElement>('[contenteditable="true"]');
      const bottom = Math.min(box.bottom, composer?.getBoundingClientRect().top ?? box.bottom);
      const rows = [...scroller.querySelectorAll<HTMLElement>('[data-message-id]')];
      const longRow = longId ? scroller.querySelector(`[data-message-id="${longId}"]`) : null;
      const inView = rows.filter((row) => {
        const rowBox = row.getBoundingClientRect();
        return rowBox.bottom > box.top + 1 && rowBox.top < bottom - 1;
      });
      const top = Math.max(
        box.top,
        scroller.querySelector('[data-thread-header-banner]')?.getBoundingClientRect().bottom ??
          box.top
      );
      const fold = markers && {
        closed: [...inner.querySelectorAll('[data-turn-break] button[aria-expanded="false"]')].some(
          (button) => button.textContent?.trim() === '10 earlier messages'
        ),
        // Track glyphs, not rows: the reply's preview and full body can have different heights.
        textTops: markers.map(({ id, text }) => {
          const row = inView.find((candidate) => candidate.dataset.messageId === id);
          if (!row) return null;
          const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
          const range = document.createRange();
          for (let node = walk.nextNode(); node; node = walk.nextNode()) {
            const offset = node.textContent?.indexOf(text) ?? -1;
            if (offset < 0 || getComputedStyle(node.parentElement!).visibility !== 'visible')
              continue;
            range.setStart(node, offset);
            range.setEnd(node, offset + text.length);
            const rect = range.getBoundingClientRect();
            if (rect.height && rect.width && rect.top >= top && rect.bottom <= bottom)
              return rect.top - box.top;
          }
          return null;
        }),
      };
      win.firstOpenFrames.push({
        t: performance.now() - start,
        ids: rows.map((row) => row.dataset.messageId ?? ''),
        visible: inView.map((row) => row.dataset.messageId ?? ''),
        tops: inView.map((row) => Math.round(row.getBoundingClientRect().top - box.top)),
        longWhole: longRow ? !!longRow.textContent?.includes(options.marker) : null,
        loadingLine: !!scroller.textContent?.includes('Loading full response'),
        fold,
      });
    }
    if (performance.now() - start < options.sampleMs) {
      afterPaint();
    }
  };
  win.startFirstOpenFrames = (releaseSidecar = false) => {
    // The times count from the click that opens the thread; the client's cap starts with the
    // open, right after it.
    document.addEventListener(
      'click',
      () => {
        start = performance.now();
        win.firstOpenFrames = [];
        win.firstOpenLoads = {};
        if (releaseSidecar) {
          const release = (which: 0 | 1) =>
            setTimeout(() => void win.releaseFirstOpenSidecar?.(which), options.holdMs?.[which]);
          release(0);
          release(1);
        }
        afterPaint();
      },
      { capture: true, once: true }
    );
  };
};

const revealOlderThreadCard = async (page: Page, roomName: string, rootId: string) => {
  await page.getByRole('link', { name: roomName }).first().click();
  const view = page.locator(COMPACT_VIEW);
  // Backfill can move the older thread into the trailing compact block.
  await expectCompactCardCount(view, ROOM_MESSAGES_AFTER + 1, { timeout: 60_000 });
  await view.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const card = page.locator(`[data-thread-root-id="${rootId}"]`);
  await expect(card).toBeVisible({ timeout: 60_000 });
  return card;
};

/** Saves what Chromium paints from now until `stop` is called, one JPEG per frame. */
const recordScreencast = async (page: Page, dir: string) => {
  mkdirSync(dir, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  const started = Date.now();
  let index = 0;
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    index += 1;
    const name = `${String(index).padStart(3, '0')}-${Date.now() - started}ms.jpg`;
    writeFileSync(`${dir}/${name}`, Buffer.from(data, 'base64'));
    void cdp.send('Page.screencastFrameAck', { sessionId });
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, everyNthFrame: 1 });
  return async () => {
    await cdp.send('Page.stopScreencast');
    await cdp.detach();
  };
};

const createThreadRoom = async () => {
  const run = Date.now().toString(36);
  const reader = await registerDisposableUser(`tfo_reader_${run}`, PASSWORD);
  const colleague = await registerDisposableUser(`tfo_colleague_${run}`, PASSWORD);
  const agent = await registerAgentAccount(HOMESERVER, 'helper');
  const roomName = `Release room ${run}`;
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: roomName,
    invite: [colleague.userId, agent.userId],
  });
  await joinRoom(HOMESERVER, colleague.accessToken, roomId);
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  return { reader, colleague, agent, roomId, roomName };
};

const openCompactRoom = async (
  page: Page,
  { reader, colleague, roomId }: Awaited<ReturnType<typeof createThreadRoom>>,
  target: SampleTarget,
  sampler: Omit<Parameters<typeof installFrameSampler>[0], 'target'> = SAMPLE_OPTIONS
) => {
  // Move the thread out of first sync, leaving its root and newest reply on the card.
  for (let index = 1; index <= ROOM_MESSAGES_AFTER; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await send(colleague, roomId, { msgtype: 'm.text', body: `Room note ${index}` });
  }
  await page.addInitScript(installFrameSampler, { ...sampler, target });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await seedRoomOverviewState({
    page,
    roomId,
    userId: reader.userId,
    viewMode: 'compact',
    filterState: createDefaultThreadFilterState(),
  });
};

const sampleOpenClick = (page: Page, cold = false) =>
  page.evaluate((cold) => (window as unknown as SamplerWindow).startFirstOpenFrames(cold), cold);

const checkFirstOpen = async (page: Page, afterSpeculation: boolean) => {
  test.setTimeout(300_000);
  const fixture = await createThreadRoom();
  const { reader, colleague, agent, roomId, roomName } = fixture;
  const rootId = await send(reader, roomId, {
    msgtype: 'm.text',
    body: 'Release checklist for this week. Post every step here.',
  });
  for (let index = 1; index <= REPLIES; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await send(index % 2 ? colleague : agent, roomId, {
      msgtype: 'm.text',
      body: `Step ${index}: done.`,
      ...threadRelation(rootId),
    });
  }
  const { id: longId } = await sendLongReply(agent, roomId, rootId);
  // A person sends the newest reply, so the long reply ends the agent's turn: a finished turn
  // folds the messages before its last one (threadTurnFolds.ts), and a folded row is not painted.
  const newestId = await send(colleague, roomId, {
    msgtype: 'm.text',
    body: 'Secret for the deploy: sent.',
    ...threadRelation(rootId),
  });
  await openCompactRoom(page, fixture, { longId });
  const [speculativePage, card] = await Promise.all([
    afterSpeculation
      ? page.waitForResponse(
          (response) => {
            const url = new URL(response.url());
            // The SDK's initial page omits the limit used by the background backfill.
            return (
              response.ok() &&
              !url.searchParams.has('limit') &&
              decodeURIComponent(url.pathname).endsWith(`/rooms/${roomId}/relations/${rootId}`)
            );
          },
          { timeout: 60_000 }
        )
      : undefined,
    revealOlderThreadCard(page, roomName, rootId),
  ]);
  if (speculativePage) {
    const { chunk } = (await speculativePage.json()) as { chunk: unknown[] };
    expect(chunk).toHaveLength(REPLIES + 2);
    await settlePaint(page);
  }

  const label = afterSpeculation ? 'speculative-open' : 'first-open';
  const stopScreencast = SHOTS ? await recordScreencast(page, `${SHOTS}/${label}`) : undefined;
  await sampleOpenClick(page);
  await card.click();
  await expect(page.locator(`[data-message-id="${newestId}"]`)).toBeAttached({ timeout: 30_000 });
  await page.waitForTimeout(SAMPLE_MS);
  await stopScreencast?.();
  const { frames, loads } = await readSamples(page);
  const dataAt = Math.round(Math.max(loads.replies ?? 0, loads.sidecar ?? 0));
  writeFileSync(test.info().outputPath('frames.json'), JSON.stringify({ dataAt, frames }));

  const painted = frames.findIndex((frame) => frame.ids.some((id) => id !== rootId));
  expect(painted, 'a frame shows replies').toBeGreaterThanOrEqual(0);
  const first = frames[painted]!;
  test
    .info()
    .annotations.push({ type: 'first paint', description: `${first.t} ms after the click` });
  expect(
    frames.filter((frame) => frame.loadingLine),
    'frames with a loading line'
  ).toEqual([]);
  const later = frames.slice(painted + 1);
  // A row the first frame did not have, placed before one it had, came in above it.
  const insertedAbove = later.filter((frame) =>
    frame.ids.some(
      (id, index) =>
        !first.ids.includes(id) &&
        frame.ids.slice(index + 1).some((next) => first.ids.includes(next))
    )
  );
  if (dataAt > FIRST_PAINT_CAP_MS && first.t >= FIRST_PAINT_CAP_MS) {
    // The open's data came after the cap, so the client painted without waiting for all of it.
    // A paint before the cap waited for nothing more.
    test.info().annotations.push({
      type: 'capped open',
      description: `the open's data arrived ${dataAt} ms after the click`,
    });
    const last = frames[frames.length - 1]!;
    expect(last.ids, 'the thread ends with the long reply').toContain(longId);
    expect(last.longWhole, 'the thread ends with the long reply whole').toBe(true);
    // A capped paint that already holds replies the card did not know had the thread's replies
    // (only the sidecar was late): no row comes in above them either.
    if (first.ids.some((id) => ![rootId, longId, newestId].includes(id))) {
      expect(insertedAbove, 'frames with a row inserted above the capped first paint').toEqual([]);
    }
    return;
  }
  expect(first.ids, 'the first painted frame holds the long reply').toContain(longId);
  expect(first.longWhole, 'the first painted frame shows the long reply whole').toBe(true);
  expect(insertedAbove, 'frames with a row inserted above the first paint').toEqual([]);
  expect(
    later.filter((frame) => frame.visible.join() !== first.visible.join()),
    'frames whose rows in view differ from the first paint'
  ).toEqual([]);
  // The same rows, at the same place: a row that lands above the view must not move them.
  expect(
    later.filter((frame) =>
      frame.tops.some((top, index) => Math.abs(top - (first.tops[index] ?? top)) > 1)
    ),
    'frames whose rows in view moved from where the first paint had them'
  ).toEqual([]);
};

test('a thread opened for the first time paints its replies once, its long reply whole', async ({
  page,
}) => {
  await checkFirstOpen(page, false);
});

test('a thread opened after its card loads also paints once, its long reply whole', async ({
  page,
}) => {
  await checkFirstOpen(page, true);
});

const checkFoldedColdOpen = async (page: Page, browserName: string, groupedCaption = false) => {
  test.setTimeout(180_000);
  const fixture = await createThreadRoom();
  const { reader, colleague, agent, roomId, roomName } = fixture;
  // Make the thread tall enough to bottom-pin even while the long reply is a short preview.
  const rootId = await send(reader, roomId, {
    msgtype: 'm.text',
    body: Array.from({ length: 32 }, (_, index) => `Ribbon sample ${index + 1} is ready.`).join(
      '\n\n'
    ),
  });
  const reply = (session: MatrixSession, body: string) =>
    send(session, roomId, { msgtype: 'm.text', body, ...threadRelation(rootId) });
  const before = 'Place the blue ribbon on the left.';
  const beforeId = await reply(colleague, before);
  const { id: longId, url } = await sendLongReply(agent, roomId, rootId, {
    lineCount: groupedCaption ? 5 : 9,
    previewLength: 50,
    groupedCaption,
  });
  const after = 'Now lay out the green ribbon.';
  const afterId = await reply(colleague, after);
  // The lower turn folds ten rows, including its own slow long reply inside the raw tail.
  let foldedUrl = '';
  for (let index = 1; index <= 11; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (index === 6) foldedUrl = (await sendLongReply(agent, roomId, rootId)).url;
    // eslint-disable-next-line no-await-in-loop
    else await reply(agent, `Green ribbon check ${index} passed.`);
  }
  const newestId = await reply(colleague, 'The ribbon samples are ready to pack.');
  // Land at the latest reply rather than the first unread one.
  await postReadReceipt(HOMESERVER, reader.accessToken, roomId, newestId, rootId);

  const mediaPath = (uri: string) => `/download/${uri.slice('mxc://'.length)}`;
  const paths = [mediaPath(url), mediaPath(foldedUrl)];
  const mediaOrigin = new URL(HOMESERVER).origin;
  const matchesMedia = (url: URL) =>
    url.origin === mediaOrigin
      ? paths.findIndex((path) => decodeURIComponent(url.pathname).endsWith(path))
      : -1;
  const gates = [deferred<void>(), deferred<void>()] as const;
  await page.context().route(
    (url) => matchesMedia(url) !== -1,
    async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      // Fetch real Matrix media, but don't let any prefetch warm the app before the open.
      const gate = gates[matchesMedia(new URL(route.request().url()))]!;
      const [response] = await Promise.all([route.fetch(), gate.promise]);
      await route.fulfill({ response });
    }
  );
  await page.exposeFunction('releaseFirstOpenSidecar', (which: 0 | 1) => gates[which].resolve());
  await openCompactRoom(
    page,
    fixture,
    {
      longId,
      markers: [
        { id: beforeId, text: before },
        { id: longId, text: SUMMARY },
        { id: afterId, text: after },
      ],
    },
    {
      ...SAMPLE_OPTIONS,
      mediaPath: paths[0],
      mediaOrigin,
      holdMs: [SIDECAR_HOLD_MS, FOLDED_SIDECAR_HOLD_MS],
    }
  );
  const card = await revealOlderThreadCard(page, roomName, rootId);
  const open = async (phase: 'cold' | 'warm') => {
    await sampleOpenClick(page, phase === 'cold');
    await card.click();
    await expect(page.locator(`[data-message-id="${longId}"]`)).toContainText(SIDECAR_ONLY);
    await page.waitForTimeout(SAMPLE_MS);
    const samples = await readSamples(page);
    writeFileSync(test.info().outputPath(`${phase}-frames.json`), JSON.stringify(samples));
    if (!groupedCaption && SHOTS && browserName === 'webkit') {
      mkdirSync(`${SHOTS}/folded-turn-webkit`, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/folded-turn-webkit/${phase}.png` });
    }
    return samples;
  };
  const stopScreencast =
    !groupedCaption && SHOTS && browserName === 'chromium'
      ? await recordScreencast(page, `${SHOTS}/folded-turn`)
      : undefined;
  const [cold, warm] = await (async () => {
    try {
      const cold = await open('cold');
      await page.getByRole('button', { name: /\bback\b/i }).click();
      await expect(card).toBeVisible();
      return [cold, await open('warm')] as const;
    } finally {
      gates.forEach((gate) => gate.resolve());
      await stopScreencast?.();
    }
  })();

  expect(
    cold.loads.sidecar,
    'the real sidecar arrived after the click and hold'
  ).toBeGreaterThanOrEqual(SIDECAR_HOLD_MS - 1);
  expect(cold.loads.sidecar, 'the real sidecar arrived within the opening budget').toBeLessThan(
    FIRST_PAINT_CAP_MS
  );
  for (const [phase, { frames }] of [
    ['cold', cold],
    ['warm', warm],
  ] as const) {
    const firstMarker = frames.findIndex((frame) =>
      frame.fold?.textTops.some((top) => top !== null)
    );
    expect(firstMarker, `${phase}: a frame paints text`).toBeGreaterThanOrEqual(0);
    const painted = frames.slice(firstMarker);
    expect(painted.length, `${phase}: multiple frames paint text`).toBeGreaterThan(1);
    const first = painted[0]!;
    expect(
      first.fold!.textTops.every((top) => top !== null),
      `${phase}: all text fits`
    ).toBe(true);
    expect(
      painted.filter((frame) => !frame.fold?.closed || !frame.ids.includes(newestId)),
      `${phase}: lower turn stays folded`
    ).toEqual([]);
    expect(
      painted
        .filter(
          (frame) =>
            !frame.fold ||
            frame.fold.textTops.some(
              (top, index) => top === null || Math.abs(top - first.fold!.textTops[index]!) > 1
            )
        )
        .map((frame) => ({ t: frame.t, textTops: frame.fold?.textTops })),
      `${phase}: no visible text moves after first paint (see ${phase}-frames.json)`
    ).toEqual([]);
    expect(first.longWhole, `${phase}: first visible paint has the full reply`).toBe(true);
  }
};

test.describe('cold open above a folded turn', () => {
  test.use({ serviceWorkers: 'block' });

  test(
    'a visible long reply before a folded turn keeps its text in place on cold open',
    { tag: '@webkit' },
    async ({ page, browserName }) => {
      await checkFoldedColdOpen(page, browserName);
    }
  );

  test(
    'a visible grouped caption before a folded turn keeps its text in place on cold open',
    { tag: '@webkit' },
    async ({ page, browserName }) => {
      await checkFoldedColdOpen(page, browserName, true);
    }
  );
});
