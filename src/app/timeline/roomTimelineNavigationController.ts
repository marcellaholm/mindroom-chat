import { requestBottomPin, type ScrollToBottomState } from './bottomFollowOwner';
import {
  useCallback,
  type Dispatch,
  type MouseEvent,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { Room } from 'matrix-js-sdk';
import type { NavigateRoomThreadOptions } from '../navigation/threadNavigation';
import type { NavigateOptions } from 'react-router-dom';
import {
  getInitialTimeline,
  type RoomUnreadInfo,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import { useLatestRef } from '../lib/hooks/useLatestRef';

type OpenEventHandler = (
  eventId: string,
  highlight?: boolean,
  onScroll?: (scrolled: boolean) => void
) => void | Promise<void>;

export type RoomTimelineNavigationControllerOptions = {
  /** Event the route focuses (a permalink), if any. */
  eventId?: string;
  handleOpenEvent: OpenEventHandler;
  navigateRoom?: (roomId: string, eventId?: string, opts?: NavigateOptions) => void;
  navigateRoomThread: (
    roomId: string,
    threadId: string,
    eventId?: string,
    opts?: NavigateRoomThreadOptions
  ) => void;
  room: Room;
  scrollToBottomRef: MutableRefObject<ScrollToBottomState>;
  setAtBottom: Dispatch<SetStateAction<boolean>>;
  setTimeline?: Dispatch<SetStateAction<Timeline>>;
  threadId?: string;
  setUnreadInfo?: Dispatch<SetStateAction<RoomUnreadInfo | undefined>>;
  unreadDestination?: RoomUnreadInfo;
  scrollToUnreadRow?: (markerId: string) => boolean;
};

/** Jump to Latest, Jump to Unread, and reply-quote navigation for the room or thread timeline. */
export const useRoomTimelineNavigationController = (o: RoomTimelineNavigationControllerOptions) => {
  const { handleOpenEvent, scrollToBottomRef, setAtBottom } = o;
  const optsRef = useLatestRef(o);
  const handleJumpToLatest = useCallback((): void => {
    const cur = optsRef.current;
    const leavePermalink = Boolean(cur.eventId);
    if (!cur.threadId) {
      if (leavePermalink) cur.navigateRoom?.(cur.room.roomId, undefined, { replace: true });
      cur.setTimeline?.(getInitialTimeline(cur.room));
    } else if (leavePermalink) {
      cur.navigateRoomThread(cur.room.roomId, cur.threadId, undefined, {
        replace: true,
        preserveOverviewOrigin: true,
      });
    }
    // An instant jump: the newest rows replace the window, so there is nothing to animate.
    requestBottomPin(scrollToBottomRef);
    setAtBottom(true);
  }, [optsRef, scrollToBottomRef, setAtBottom]);

  /** Keep the reading divider in place until the reader asks for the current unread position. */
  const handleJumpToUnread = useCallback((): void => {
    const cur = optsRef.current;
    const { unreadDestination: marker } = cur;
    if (cur.threadId || !marker) return;
    cur.setUnreadInfo?.((previous) =>
      previous?.readUptoEventId === marker.readUptoEventId ? previous : marker
    );
    if (!cur.scrollToUnreadRow?.(marker.readUptoEventId)) {
      void cur.handleOpenEvent(marker.readUptoEventId, false);
    }
  }, [optsRef]);

  /** Click on a reply quote: open the quoted event (`data-event-id` on the clicked element). */
  const handleOpenReply = useCallback(
    (evt: MouseEvent<HTMLElement>) => {
      const targetId = evt.currentTarget.getAttribute('data-event-id');
      if (!targetId) return;
      void handleOpenEvent(targetId, true);
    },
    [handleOpenEvent]
  );

  return {
    handleJumpToLatest,
    handleJumpToUnread,
    handleOpenReply,
  };
};
