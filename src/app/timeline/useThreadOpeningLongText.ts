import { useLayoutEffect, useMemo, useReducer } from 'react';
import type { EventTimelineSet, MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import {
  createThreadFirstPaintGate,
  getTailLongTextSources,
  hasColdLongTextSource,
} from '../threads/open/threadOpenFirstPaint';
import type { ThreadFirstPaint } from '../threads/open/threadSessionTypes';
import { useViewScopedFlag } from './roomTimelineViewScope';

/**
 * The session can read seed history before it publishes rows, but only the viewport knows which
 * rows a closed turn hides. Check that projected tail before mounting tiles, so the reveal and
 * its scroll measurements start with the same text. Both checks spend the original open budget.
 */
export const useThreadOpeningLongText = ({
  visit,
  opensAtLatest,
  hasClosedTurns,
  firstPaint,
  mx,
  rows,
  timelineSetFor,
  isHidden,
  revision,
}: {
  visit: string;
  opensAtLatest: boolean;
  hasClosedTurns: boolean;
  firstPaint?: ThreadFirstPaint;
  mx: MatrixClient;
  rows: readonly MatrixEvent[];
  timelineSetFor: (row: MatrixEvent) => Pick<EventTimelineSet, 'relations'> | undefined;
  isHidden: (row: MatrixEvent) => boolean;
  revision: string;
}): boolean => {
  const checked = useViewScopedFlag(visit);
  const [, repaint] = useReducer((n: number) => n + 1, 0);
  const checking = !checked.current.value && opensAtLatest && rows.length > 0;
  const tail = useMemo(() => {
    void revision; // Relations can change without replacing the row object.
    return checking && hasClosedTurns
      ? getTailLongTextSources(rows, timelineSetFor, isHidden).filter(
          (source) => !firstPaint?.wasTried(source)
        )
      : [];
  }, [checking, firstPaint, hasClosedTurns, isHidden, revision, rows, timelineSetFor]);
  const tailRef = useLatestRef(tail);
  const deadline = firstPaint?.deadline;
  const wait =
    checking &&
    (deadline === undefined || Date.now() < deadline) &&
    hasColdLongTextSource(tail, mx);
  useLayoutEffect(() => {
    if (!checking || deadline === undefined) return undefined;
    if (!wait) {
      checked.current.value = true;
      return undefined;
    }
    const gate = createThreadFirstPaintGate({
      held: true,
      deadline,
      mx,
      readTail: () => tailRef.current,
      onRelease: () => {
        if (checked.current.viewKey !== visit) return;
        checked.current.value = true;
        repaint();
      },
    });
    gate.ready();
    return gate.cancel;
  }, [checked, checking, deadline, mx, tailRef, visit, wait]);
  return wait;
};
