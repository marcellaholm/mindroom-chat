import { expect, test, type Request } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as homeserver,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { createPrivateRoom, joinRoom, matrixFetch } from '../helpers/matrix';
import { roomMoreOptions } from '../helpers/roomMenu';

// Opt-in diagnostic on a disposable Matrix + LiveKit slot (scripts/e2e-rtc.sh).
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
  test.setTimeout(120_000);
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
  const read = <T>(suffix: string) =>
    matrixFetch<T>(homeserver, `${roomPath}${suffix}`, { accessToken: bob.accessToken });
  const roomMembership = async () =>
    (await read<{ membership: string }>(`/state/m.room.member/${encodeURIComponent(alice.userId)}`))
      .membership;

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
  await owner.route(
    (url) => url.pathname.endsWith(`${roomPath}${statePath}`),
    async (route) => {
      if (isWithdrawal(route.request())) await new Promise((resolve) => setTimeout(resolve, 6_500));
      await route.continue();
    }
  );
  const [result] = await Promise.all([
    owner.waitForResponse((response) => isWithdrawal(response.request())),
    (async () => {
      await Promise.all([
        owner.waitForRequest(isWithdrawal),
        panel.getByRole('button', { name: 'End', exact: true }).click(),
      ]);
      await leave.click();
      await expect.poll(roomMembership).toBe('leave');
    })(),
  ]);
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
