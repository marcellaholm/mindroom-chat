import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import type { ThreadViewportTrace } from './threadViewportTrace';
import { reactionOrEditEvent } from '../matrix/room';
import { useViewScopedFlag, useViewScopedState } from './roomTimelineViewScope';

/** The longest a thread's rows stay hidden while it opens, whatever holds them back. */
export const THREAD_REVEAL_AFTER_MS = 1_500;

type ThreadOpeningRevealOptions = {
  /** The thread visit key: room, thread, target event, and fork point. */
  viewKey: string;
  trace?: ThreadViewportTrace;
  /** Whether the open thread opens at its newest reply (no target event). */
  opensAtLatest: boolean;
  /** The rows of the thread's virtual list. */
  rows: readonly MatrixEvent[];
  admissionPending?: boolean;
  onPresent?: () => void;
  /** Leading non-event virtual items before the thread's rows. */
  indexOffset?: number;
  scrollRef: RefObject<HTMLElement | null>;
  /** Whether the reader took the position over: a gesture, a jump, a request for older history. */
  readerTookOver: () => boolean;
  /** Place an untouched opening; return true if alignment finishes on the next frame. */
  beforeReveal?: () => boolean | void;
  scrollOffset?: number | null;
  contentSize?: number;
  viewportSize?: number;
  rangeEnd?: number;
  readerScrolled?: boolean;
};

/**
 * Whether an opening thread keeps its rows hidden. A thread that opens at its newest reply renders
 * the rows the client already holds (the root and the newest replies) before its open pins them
 * to the bottom, and on a long thread they would paint at the top and jump there a moment later.
 * The rows stay hidden until the view first rests at the end of its scroll range with the list's
 * last tile mounted (the virtual list can still hold the rows of the scroll position before the
 * pin), checked after changes to rows or scroll geometry, after the pins; or the reader takes over; or
 * THREAD_REVEAL_AFTER_MS pass. Once shown, they stay shown for the view. The last tile is the last
 * row's that is not an edit or a reaction: those have no tile once they measure to no height
 * (renderTimelineTiles), and a streamed reply leaves its edits at the end of the list.
 */
export const useThreadOpeningReveal = ({
  viewKey,
  trace,
  opensAtLatest,
  rows,
  admissionPending = false,
  onPresent,
  indexOffset = 0,
  scrollRef,
  readerTookOver,
  beforeReveal,
  scrollOffset,
  contentSize,
  viewportSize,
  rangeEnd,
  readerScrolled,
}: ThreadOpeningRevealOptions): boolean => {
  // The existing deadline samples the rows and DOM that are present when it fires.
  const reportReveal = useLatestRef(
    (expectedView: string, timedOut: boolean, readyAtEnd?: boolean) => {
      if (!trace || expectedView !== viewKey) return;
      trace('reveal', scrollRef.current, {
        rowCount: rows.length,
        openingActive: !readerTookOver(),
        timedOut,
        readyAtEnd,
      });
    }
  );

  const beforeRevealRef = useLatestRef(beforeReveal);
  const didReveal = useViewScopedFlag(viewKey);
  const revealFrame = useRef<number>(undefined);
  useLayoutEffect(() => {
    const visit = didReveal.current;
    return () => {
      if (revealFrame.current === undefined) return;
      cancelAnimationFrame(revealFrame.current);
      revealFrame.current = undefined;
      visit.value = false;
    };
  }, [didReveal, viewKey]);
  const [revealed, setRevealed] = useViewScopedState(viewKey, () => !opensAtLatest);
  const lastTileIndex = useMemo(
    () => (revealed ? -1 : rows.findLastIndex((row) => !reactionOrEditEvent(row))),
    [revealed, rows]
  );
  useLayoutEffect(() => {
    if (admissionPending) {
      // A new projected tail can invalidate placement before the reveal commits.
      if (revealed && didReveal.current.value) {
        didReveal.current.value = false;
        setRevealed(false);
      }
      return;
    }
    if (revealed) {
      onPresent?.();
      return;
    }
    if (didReveal.current.value || rows.length === 0) return;
    const scrollArea = scrollRef.current;
    const atEnd =
      !!scrollArea &&
      lastTileIndex >= 0 &&
      scrollArea.scrollHeight - scrollArea.clientHeight - scrollArea.scrollTop <= 1 &&
      !!scrollArea.querySelector(`[data-index="${lastTileIndex + indexOffset}"]`);
    const tookOver = readerTookOver();
    if (atEnd || tookOver) {
      didReveal.current.value = true;
      const reveal = () => {
        revealFrame.current = undefined;
        reportReveal.current(viewKey, false, atEnd);
        setRevealed(true);
      };
      // Queue behind unread alignment, but still reveal if a newer scroll cancels it.
      if (atEnd && !tookOver && beforeRevealRef.current?.()) {
        revealFrame.current = requestAnimationFrame(reveal);
      } else reveal();
    }
  }, [
    viewKey,
    admissionPending,
    onPresent,
    revealed,
    rows.length,
    lastTileIndex,
    indexOffset,
    scrollRef,
    scrollOffset,
    contentSize,
    viewportSize,
    rangeEnd,
    readerScrolled,
    readerTookOver,
    beforeRevealRef,
    didReveal,
    reportReveal,
    setRevealed,
  ]);

  useEffect(() => {
    if (revealed) return undefined;
    const timer = setTimeout(() => {
      reportReveal.current(viewKey, true);
      setRevealed(true);
    }, THREAD_REVEAL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [revealed, reportReveal, setRevealed, viewKey]);

  return admissionPending || !revealed;
};
