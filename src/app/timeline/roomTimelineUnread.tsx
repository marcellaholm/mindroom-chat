import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useTranslation } from 'react-i18next';
import { RoomEvent, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { Icons } from 'folds';
import { getLiveTimeline, getRoomUnreadInfo } from '../event-store/timeline/timelinePagination';
import { getRoomUnreadAction, roomToUnreadAtom } from '../matrix/state/roomToUnread';
import { useRoomUnread } from '../matrix/state/useUnread';
import { useRoomIgnoredThreads } from '../preferences/roamingIgnoredThreads';
import { useViewScopedState } from './roomTimelineViewScope';
import { FloatingAction } from './RoomTimelineOverlays';

/**
 * The room's read marker as the timeline shows it: the "New messages" line, and the Jump to
 * Unread and Mark as Read pills while that line is out of view.
 */

export type RoomUnread = ReturnType<typeof getRoomUnreadInfo>;

/**
 * The read marker of the room on screen, read when the room opens: the timeline stays mounted
 * across rooms, so another room reads its own marker in that render. `skip` (a thread or an
 * event the room opens at) leaves it empty. Updates meant for a room no longer shown are dropped.
 */
export const useRoomUnreadInfo = (
  room: Room,
  skip: boolean
): [RoomUnread, Dispatch<SetStateAction<RoomUnread>>] =>
  useViewScopedState<RoomUnread>(room.roomId, () =>
    skip ? undefined : getRoomUnreadInfo(room, true)
  );

/** Select a main-room jump without replacing the divider with an unusable boundary. */
export const getRoomTimelineUnreadDestination = (
  room: Room,
  unreadInfo: RoomUnread,
  roomUnread: boolean,
  isEligibleRow: (event: MatrixEvent) => boolean
): RoomUnread => {
  if (!unreadInfo || (!roomUnread && unreadInfo.inLiveTimeline)) return undefined;
  const current = getRoomUnreadInfo(room);
  if (current) {
    const { readUptoEventId } = current;
    if (current.inLiveTimeline) {
      const events = getLiveTimeline(room).getEvents();
      const index = events.findIndex((event) => event.getId() === readUptoEventId);
      if (events.slice(index + 1).some(isEligibleRow)) return current;
    } else {
      // An unthreaded receipt can point into a thread. A different unloaded marker must be
      // known to be in the main timeline, but the retained marker can still be fetched.
      const receipt = room.getReadReceiptForUserId?.(room.myUserId);
      if (
        readUptoEventId === unreadInfo.readUptoEventId ||
        room.getUnfilteredTimelineSet().findEventById(readUptoEventId) ||
        (receipt?.eventId === readUptoEventId && receipt.data.thread_id === 'main')
      )
        return current;
    }
  }
  return roomUnread ? unreadInfo : undefined;
};

/** The current Jump to Unread target, independent of the divider kept in the reader's view. */
export const useRoomTimelineUnreadDestination = (
  mx: MatrixClient,
  room: Room,
  unreadInfo: RoomUnread,
  showsIgnoredThreads: boolean,
  isEligibleRow: (event: MatrixEvent) => boolean
): RoomUnread => {
  const badgeUnread = !!useRoomUnread(room.roomId, roomToUnreadAtom);
  const ignoredThreads = useRoomIgnoredThreads(room.roomId);
  // The badge can be clear while the view still renders unread replies from ignored threads.
  const checkRaw =
    !badgeUnread &&
    !!unreadInfo &&
    showsIgnoredThreads &&
    Object.keys(ignoredThreads).length > 0 &&
    typeof room.getLiveTimeline === 'function';
  const hasDivider = !!unreadInfo;
  const subscribe = useCallback(
    (refresh: () => void) => {
      if (!hasDivider) return () => undefined;
      room.on?.(RoomEvent.Receipt, refresh);
      if (checkRaw) {
        room.on?.(RoomEvent.UnreadNotifications, refresh);
        room.on?.(RoomEvent.Timeline, refresh);
      }
      return () => {
        room.removeListener?.(RoomEvent.Receipt, refresh);
        if (checkRaw) {
          room.removeListener?.(RoomEvent.UnreadNotifications, refresh);
          room.removeListener?.(RoomEvent.Timeline, refresh);
        }
      };
    },
    [checkRaw, hasDivider, room]
  );
  const getSnapshot = useMemo(() => {
    let destination: RoomUnread;
    return () => {
      const roomUnread = badgeUnread || (checkRaw && getRoomUnreadAction(mx, room).type === 'PUT');
      const next = getRoomTimelineUnreadDestination(room, unreadInfo, roomUnread, isEligibleRow);
      if (
        destination?.readUptoEventId !== next?.readUptoEventId ||
        destination?.inLiveTimeline !== next?.inLiveTimeline ||
        destination?.scrollTo !== next?.scrollTo
      ) {
        destination = next;
      }
      return destination;
    };
  }, [badgeUnread, checkRaw, isEligibleRow, mx, room, unreadInfo]);
  return useSyncExternalStore(subscribe, getSnapshot);
};

/** Whether `element` is (partly) inside the visible area of the scroll container `area`. */
export const useShownInScrollArea = (element: Element | null, area: Element | null): boolean => {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!element || !area || typeof IntersectionObserver === 'undefined') {
      setShown(false);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (latest) setShown(latest.isIntersecting);
      },
      { root: area }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, area]);
  return shown;
};

/**
 * Mark as Read sends the receipt; in the room nothing is unread afterwards, so the line and the
 * pill go, also for a marker older than the rows.
 */
export const useMarkRoomAsRead = (
  handleMarkAsRead: () => void,
  setUnreadInfo: Dispatch<SetStateAction<RoomUnread>>
) =>
  useCallback(() => {
    handleMarkAsRead();
    setUnreadInfo(undefined);
  }, [handleMarkAsRead, setUnreadInfo]);

/** The Jump to Unread and Mark as Read pills, in `TopActions`. */
export function UnreadActions({
  onJumpToUnread,
  onMarkAsRead,
}: {
  onJumpToUnread: () => void;
  onMarkAsRead?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <FloatingAction
        primary
        icon={Icons.MessageUnread}
        label={t('mindroomUi.threads.mindroomRoomTimeline.jumpToUnread')}
        onSelect={onJumpToUnread}
      />
      {onMarkAsRead && (
        <FloatingAction
          icon={Icons.CheckTwice}
          label={t('mindroomUi.threads.mindroomRoomTimeline.markAsRead')}
          onSelect={onMarkAsRead}
        />
      )}
    </>
  );
}
