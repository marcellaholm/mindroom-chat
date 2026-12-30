import { expect, test, type Request, type Route } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as homeserver,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { createPrivateRoom, joinRoom, matrixFetch } from '../helpers/matrix';
import { roomMoreOptions } from '../helpers/roomMenu';

// Use an already provisioned disposable Matrix + LiveKit stack; pass --rtc when preparing an
// explicit slot with scripts/e2e-slot.sh. Opt in by running this spec directly in Chromium:
// E2E_CROSS_TAB_LEAVE_DIAGNOSTIC=1 npx playwright test \
//   e2e/calls/cross-tab-leave-diagnostic.spec.ts --project=chromium
test.skip(
  process.env.E2E_CROSS_TAB_LEAVE_DIAGNOSTIC !== '1',
  'Set E2E_CROSS_TAB_LEAVE_DIAGNOSTIC=1'
);
test.use({
  launchOptions: {
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--mute-audio'],
  },
});

const callMember = 'org.matrix.msc3401.call.member';

test('second-tab Room Leave can overtake a slow MatrixRTC withdrawal (#187)', async ({
  page: owner,
}) => {
  test.setTimeout(150_000);
  const run = randomUUID().slice(0, 8);
  const alice = await registerDisposableUser(`leaver_${run}`, randomUUID());
  const bob = await registerDisposableUser(`observer_${run}`, randomUUID());
  const roomId = await createPrivateRoom(homeserver, bob.accessToken, {
    name: 'Cross-tab call diagnostic',
    preset: 'trusted_private_chat',
    invite: [alice.userId],
  });
  await joinRoom(homeserver, alice.accessToken, roomId);
  const roomPath = `/rooms/${encodeURIComponent(roomId)}`;
  const read = <T>(suffix: string, signal = AbortSignal.timeout(10_000)) =>
    matrixFetch<T>(homeserver, `${roomPath}${suffix}`, { accessToken: bob.accessToken, signal });
  const roomMembership = async (signal?: AbortSignal) =>
    (
      await read<{ membership: string }>(
        `/state/m.room.member/${encodeURIComponent(alice.userId)}`,
        signal
      )
    ).membership;

  // Exercise the SDK's standard state-event withdrawal even on servers with delayed events.
  await owner.route(
    (url) =>
      url.pathname.includes(`${roomPath}/delayed_event/${callMember}/`) ||
      url.searchParams.has('org.matrix.msc4140.delay'),
    (route) => route.fulfill({ status: 404, json: { errcode: 'M_UNRECOGNIZED' } })
  );
  await loginWithPassword(owner, {
    homeserver,
    username: alice.username,
    password: alice.password,
  });
  const leaver = await owner.context().newPage();
  const roomUrl = `/home/${encodeURIComponent(roomId)}/`;
  await Promise.all([owner.goto(roomUrl), leaver.goto(roomUrl)]);
  const panel = owner.getByTestId('call-panel');
  await owner.locator('[data-room-call-button]').click();
  await panel.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(owner.locator(`[data-call-tile="${alice.userId}"]`)).toHaveAttribute(
    'data-connected',
    'true',
    { timeout: 60_000 }
  );
  const ownMemberships = (
    await read<{ type: string; sender: string; state_key: string; content: object }[]>('/state')
  ).filter((event) => event.type === callMember && event.sender === alice.userId);
  expect(ownMemberships).toHaveLength(1);
  const [original] = ownMemberships;
  if (!original) throw new Error('Bob did not see the call membership');
  expect(original.content).toEqual(expect.objectContaining({ device_id: expect.any(String) }));
  const statePath = `/state/${callMember}/${encodeURIComponent(original.state_key)}`;
  const callState = () => read<object>(statePath);
  expect(await roomMembership()).toBe('join');
  await expect(leaver.locator('[data-call-tab]')).toHaveCount(0);

  await roomMoreOptions(leaver).click();
  await leaver.getByRole('menuitem', { name: 'Leave Room', exact: true }).click();
  const leave = leaver.getByRole('alertdialog').getByRole('button', { name: 'Leave', exact: true });
  await expect(leave).toBeVisible();

  const isWithdrawal = (request: Request) =>
    request.method() === 'PUT' &&
    new URL(request.url()).pathname.endsWith(`${roomPath}${statePath}`) &&
    request.postData() === '{}';
  const hold: { withdrawal?: { route: Route; notBefore: number }; closed: boolean } = {
    closed: false,
  };
  await owner.route(
    (url) => url.pathname.endsWith(`${roomPath}${statePath}`),
    async (route) => {
      if (!isWithdrawal(route.request())) return route.continue();
      // Keep retries from bypassing the hold, including after a failed setup check.
      if (hold.closed || hold.withdrawal) return route.abort();
      // The test owns continuing or aborting this paused browser request.
      hold.withdrawal = { route, notBefore: performance.now() + 6_500 };
    }
  );

  const result = await test.step('Order Room Leave before the held withdrawal', async () => {
    let released = false;
    try {
      await panel.getByRole('button', { name: 'End', exact: true }).click({ timeout: 10_000 });
      await expect
        .poll(() => Boolean(hold.withdrawal), {
          timeout: 10_000,
          message: 'End must start an actual MatrixRTC withdrawal before clicking Leave',
        })
        .toBe(true);
      const pending = hold.withdrawal;
      if (!pending) throw new Error('No intercepted MatrixRTC withdrawal');

      const leaveBy = performance.now() + 15_000;
      const cannotOrder = (cause?: unknown) =>
        new Error('Could not order Room Leave before withdrawal: Bob did not observe Leave', {
          cause,
        });
      await leave.click({ timeout: 5_000 });
      for (;;) {
        const remaining = Math.ceil(leaveBy - performance.now());
        if (remaining <= 0) throw cannotOrder();
        const signal = AbortSignal.timeout(remaining);
        const membership = await roomMembership(signal).catch((error: unknown) => {
          if (signal.aborted) throw cannotOrder(error);
          throw error;
        });
        if (membership === 'leave') break;
        await delay(Math.min(100, remaining));
      }

      // Both gates are required: the hold exceeds the app's 5s window and Bob saw Leave.
      while (performance.now() < pending.notBefore) {
        await delay(Math.ceil(pending.notBefore - performance.now()));
      }
      const [response, sent] = await Promise.allSettled([
        owner.waitForResponse((res) => res.request() === pending.route.request(), {
          timeout: 10_000,
        }),
        pending.route.continue(),
      ]);
      released = sent.status === 'fulfilled';
      if (sent.status === 'rejected') throw sent.reason;
      if (response.status === 'rejected') throw response.reason;
      return response.value;
    } finally {
      hold.closed = true;
      // Abort a paused request on setup failure without hiding the original error.
      if (!released) await hold.withdrawal?.route.abort().catch(() => {});
    }
  });
  if (!result.ok()) {
    expect(result.status()).toBe(403);
    expect(await result.json()).toMatchObject({ errcode: 'M_FORBIDDEN' });
  }
  const beforeRejoin = await callState();
  await matrixFetch(homeserver, `${roomPath}/invite`, {
    method: 'POST',
    accessToken: bob.accessToken,
    body: JSON.stringify({ user_id: alice.userId }),
  });
  await joinRoom(homeserver, alice.accessToken, roomId);
  expect(await roomMembership()).toBe('join');
  const afterRejoin = await callState();

  // Only this exact unchanged membership and Matrix refusal are the known failure.
  if (!result.ok() && Object.keys(beforeRejoin).length && Object.keys(afterRejoin).length) {
    expect([beforeRejoin, afterRejoin]).toEqual([original.content, original.content]);
    test.fail(true, '#187: the server refuses withdrawal after Leave and rejoin exposes the ghost');
  }
  expect([beforeRejoin, afterRejoin], 'Bob sees no call membership before or after rejoin').toEqual(
    [{}, {}]
  );
});
