import { useCallback, useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import type { EventTimelineSet, MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import {
  createThreadFirstPaintGate,
  getTailLongTextSources,
  hasColdLongTextSource,
} from '../threads/open/threadOpenFirstPaint';
import type { ThreadOpening } from '../threads/open/threadSessionTypes';
import { useViewScopedFlag } from './roomTimelineViewScope';

const EMPTY_TAIL: ReturnType<typeof getTailLongTextSources> = [];
const neverTried = () => false;

/** Project the opening tail before tiles mount, but keep checking until they are presented. */
export const useThreadOpeningLongText = ({
  visit,
  opensAtLatest,
  opening,
  mx,
  rows,
  timelineSetFor,
  projectEvent,
  revision,
}: {
  visit: string;
  opensAtLatest: boolean;
  opening: ThreadOpening | undefined;
  mx: MatrixClient;
  rows: readonly MatrixEvent[];
  timelineSetFor: (row: MatrixEvent) => Pick<EventTimelineSet, 'relations'> | undefined;
  projectEvent?: (row: MatrixEvent) => MatrixEvent | undefined;
  revision: string;
}) => {
  const presented = useViewScopedFlag(visit);
  const [, repaint] = useReducer((n: number) => n + 1, 0);
  const { paint } = opening ?? {};
  const gateRef = useRef<{
    paint: NonNullable<ThreadOpening['paint']>;
    gate: ReturnType<typeof createThreadFirstPaintGate>;
  }>(undefined);
  const gate = gateRef.current?.paint === paint ? gateRef.current?.gate : undefined;
  const historyPending = !presented.current.value && (!opening || opening.historyPending);
  const checking =
    !historyPending &&
    !presented.current.value &&
    opensAtLatest &&
    paint !== undefined &&
    Date.now() < paint.deadline;
  const tail = useMemo(() => {
    void revision; // Relations can change without replacing the row object.
    return checking ? getTailLongTextSources(rows, timelineSetFor, projectEvent) : EMPTY_TAIL;
  }, [checking, projectEvent, revision, rows, timelineSetFor]);
  const waitingForText = gate?.holds(tail) ?? hasColdLongTextSource(tail, mx);

  useLayoutEffect(() => {
    if (!paint) return undefined;
    const gate = createThreadFirstPaintGate(mx, repaint);
    gateRef.current = { paint, gate };
    return () => {
      gate.cancel();
      gateRef.current = undefined;
    };
  }, [mx, paint, visit]);
  useLayoutEffect(() => {
    if (!waitingForText || !paint) return;
    if (Date.now() >= paint.deadline || !gateRef.current?.gate.holds(tail)) repaint();
    else gateRef.current.gate.prepare(tail);
  }, [paint, tail, waitingForText]);

  const present = useCallback(() => {
    if (presented.current.viewKey !== visit) return;
    presented.current.value = true;
    // A restarted opening owns a new paint token even though the visit stays shown.
    paint?.admit(gateRef.current?.gate.wasTried ?? neverTried);
  }, [paint, presented, visit]);
  return { held: historyPending || waitingForText, present };
};
