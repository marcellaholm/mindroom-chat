package com.mindroom_ai.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.app.Application;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.android.controller.ServiceController;
import org.robolectric.annotation.Config;
import org.robolectric.shadow.api.Shadow;
import org.robolectric.shadows.ShadowApplication;
import org.robolectric.shadows.ShadowNotificationManager;
import org.robolectric.shadows.ShadowService;

@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE, sdk = 33)
public class MindRoomCallServiceLifecycleTest {

    private static final class Reply extends PluginCall {
        boolean resolved;
        Boolean active;

        Reply(String method, String room) {
            super(null, "MindRoomCall", "test", method, new JSObject().put("roomName", room));
        }

        @Override
        public void resolve(JSObject result) {
            active = result.getBool("active");
            resolve();
        }

        @Override
        public void resolve() {
            resolved = true;
        }
    }

    private static final class TestPlugin extends MindRoomCallPlugin {
        @Override
        public Context getContext() {
            return RuntimeEnvironment.getApplication();
        }
    }

    private final Application app = RuntimeEnvironment.getApplication();
    private final ShadowApplication requests = Shadow.extract(app);
    private final ShadowNotificationManager notifications = Shadow.extract(app.getSystemService(NotificationManager.class));
    private final TestPlugin plugin = new TestPlugin();

    private void start(TestPlugin caller, String name) {
        Reply reply = new Reply("start", name);
        caller.start(reply);
        assertTrue(reply.resolved);
        assertEquals(Boolean.TRUE, reply.active);
    }

    private Intent submit(TestPlugin caller, String name) {
        start(caller, name);
        Intent intent = requests.getNextStartedService();
        assertNotNull(intent);
        assertEquals(MindRoomCallService.class.getName(), intent.getComponent().getClassName());
        return intent;
    }

    private void end(TestPlugin caller) {
        Reply reply = new Reply("stop", null);
        caller.stop(reply);
        assertTrue(reply.resolved);
        assertNull("Must not tear down the service by component", requests.getNextStoppedService());
    }

    // The framework shadow queues starts; deliver them explicitly to hold the promotion window open.
    private void deliver(MindRoomCallService service, Intent intent, int id) {
        assertEquals(Service.START_NOT_STICKY, service.onStartCommand(intent, 0, id));
    }

    private void assertForeground(String name) {
        assertEquals(1, notifications.size());
        Notification notice = notifications.getNotification(4101);
        assertNotNull(notice);
        assertEquals(name == null ? "MindRoom call in progress" : "Call in " + name,
            notice.extras.getCharSequence(Notification.EXTRA_TITLE));
    }

    @Test
    public void coldCancelWaitsForPromotionAndStopsTheDeliveredStart() {
        Intent first = submit(plugin, "First");
        end(plugin);
        assertEquals(0, notifications.size());
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        assertFalse(state.isStoppedBySelf());
        deliver(ctl.get(), first, 1);
        assertForeground("First");
        assertTrue(state.isStoppedBySelf());
        assertEquals(1, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void nextStartSupersedesColdCancellationAndOwnsTheOnlyNotification() {
        Intent first = submit(plugin, "First");
        end(plugin);
        Intent next = submit(plugin, "Next");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        deliver(ctl.get(), first, 1);
        deliver(ctl.get(), next, 2);
        assertFalse(state.isStoppedBySelf());
        assertForeground("Next");
        end(plugin);
        assertTrue(state.isStoppedBySelf());
        assertEquals(2, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void failedPromotionStopsOnlyItsOwnStart() {
        Intent first = submit(plugin, "First");
        Intent next = submit(plugin, "Next");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        state.setThrowInStartForeground(new SecurityException("Synthetic promotion failure"));
        deliver(ctl.get(), first, 1);
        assertTrue(state.isStoppedBySelf());
        assertEquals(1, state.getStopSelfResultId());
        assertEquals(0, notifications.size());
        state.setThrowInStartForeground(null);
        deliver(ctl.get(), next, 2);
        assertForeground("Next");
        end(plugin);
        assertEquals(2, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void sameDisplayedRoomDoesNotResubmitUntilTheServiceIsLost() {
        Intent first = submit(plugin, "  First\tRoom  ");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        deliver(ctl.get(), first, 1);
        assertForeground("First Room");

        start(plugin, "First Room");
        assertNull("Healthy same-title reassertion must not submit a start", requests.peekNextStartedService());
        assertFalse(state.isStoppedBySelf());
        assertForeground("First Room");
        ctl.destroy();
        assertEquals(0, notifications.size());

        Intent retry = submit(plugin, "First Room");
        ServiceController<MindRoomCallService> restarted = Robolectric.buildService(MindRoomCallService.class, retry).create();
        deliver(restarted.get(), retry, 1);
        assertForeground("First Room");
        end(plugin);
        restarted.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void changedTitlePromotesAndEquivalentDefaultTitleDoesNot() {
        Intent first = submit(plugin, "First");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        deliver(ctl.get(), first, 1);
        assertForeground("First");

        Intent changed = submit(plugin, null);
        deliver(ctl.get(), changed, 2);
        assertForeground(null);
        start(plugin, " \t ");
        assertNull("Equivalent default title must not submit a start", requests.peekNextStartedService());
        assertFalse(state.isStoppedBySelf());
        assertForeground(null);
        end(plugin);
        assertEquals(2, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void failedRefreshCanRetryOnANewService() {
        Intent first = submit(plugin, "First");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        deliver(ctl.get(), first, 1);
        assertForeground("First");

        Intent refresh = submit(plugin, "Refresh");
        state.setThrowInStartForeground(new SecurityException("Synthetic refresh failure"));
        deliver(ctl.get(), refresh, 2);
        assertTrue(state.isStoppedBySelf());
        assertEquals(2, state.getStopSelfResultId());
        assertForeground("First");
        ctl.destroy();
        assertEquals(0, notifications.size());

        Intent retry = submit(plugin, "Refresh");
        ServiceController<MindRoomCallService> restarted = Robolectric.buildService(MindRoomCallService.class, retry).create();
        ShadowService restartedState = Shadow.extract(restarted.get());
        deliver(restarted.get(), retry, 1);
        assertForeground("Refresh");
        assertFalse(restartedState.isStoppedBySelf());
        end(plugin);
        assertTrue(restartedState.isStoppedBySelf());
        assertEquals(1, restartedState.getStopSelfResultId());
        restarted.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    public void oldBridgeShutdownDoesNotEndTheReplacement() {
        Intent first = submit(plugin, "Same");
        ServiceController<MindRoomCallService> ctl = Robolectric.buildService(MindRoomCallService.class, first).create();
        ShadowService state = Shadow.extract(ctl.get());
        deliver(ctl.get(), first, 1);
        TestPlugin successor = new TestPlugin();
        Intent next = submit(successor, "Same");
        plugin.handleOnDestroy();
        assertFalse(state.isStoppedBySelf());
        assertNull(requests.getNextStoppedService());
        Reply obsolete = new Reply("start", "Obsolete");
        plugin.start(obsolete);
        assertEquals(Boolean.FALSE, obsolete.active);
        assertNull(requests.peekNextStartedService());
        deliver(ctl.get(), next, 2);
        assertFalse(state.isStoppedBySelf());
        assertForeground("Same");
        successor.handleOnDestroy();
        assertEquals(2, state.getStopSelfResultId());
        ctl.destroy();
        assertEquals(0, notifications.size());
    }

    @Test
    @Config(sdk = 35)
    public void noPermissionDoesNotQueueAServiceStart() {
        Reply denied = new Reply("start", "Denied");
        plugin.start(denied);
        assertEquals(Boolean.FALSE, denied.active);
        assertNull(requests.peekNextStartedService());
        end(plugin);
        assertEquals(0, notifications.size());
    }
}
