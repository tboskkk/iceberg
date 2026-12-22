/**
 * Scheduled event windows
 *
 * ScheduledEventDates.json maps a DateDefinitionKey id to a start and end time
 * (epoch ms). ClaimableReward.json entries point at one through
 * DateDefinitionKey.Id, and a reward can only be claimed while its window is open.
 */

import config from "../config.ts";

/**
 * Whether the event with this DateDefinitionKey id is running at `now`.
 *
 * - An id missing from ScheduledEventDates.json is closed.
 * - A window whose end is not after its start (0/0 placeholders, or the
 *   start == end entry used for always-available rewards such as the welcome
 *   tee) has nothing to enforce and counts as open.
 * - Otherwise the window runs from start up to, not including, end.
 */
const MAX_RECURRING_LENGTH = 366 * 24 * 60 * 60 * 1000;

function shiftYears(timestamp: number, years: number): number {
    const date = new Date(timestamp);
    date.setUTCFullYear(date.getUTCFullYear() + years);
    return date.getTime();
}

export function currentEventWindow(dateKeyId: number | undefined, now: number = Date.now()): { start: number; end: number } | null {
    if (dateKeyId === undefined) return null;
    const window = config.scheduledEventDates[dateKeyId];
    if (!window) return null;
    if (!window.recurring || window.end <= window.start || window.end - window.start > MAX_RECURRING_LENGTH) {
        return { start: window.start, end: window.end };
    }
    const offset = new Date(now).getUTCFullYear() - new Date(window.start).getUTCFullYear();
    let fallback: { start: number; end: number } | null = null;
    for (const years of [offset - 1, offset, offset + 1]) {
        const start = shiftYears(window.start, years);
        const end = shiftYears(window.end, years);
        if (now < end) {
            if (now >= start) return { start, end };
            if (fallback === null) fallback = { start, end };
        }
    }
    return fallback;
}

export function isEventActive(dateKeyId: number | undefined, now: number = Date.now()): boolean {
    if (dateKeyId === undefined) return false;
    const window = currentEventWindow(dateKeyId, now);
    if (!window) return false;
    if (window.end <= window.start) return true;
    return now >= window.start && now < window.end;
}
