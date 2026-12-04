import { format } from "date-fns";
import EventSummaryDAO from "../daos/event_summary.dao";

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

const INTERVAL_MS = 5 * 60 * 1000;
const LOOKBACK_HOURS = 3;
const SETTLE_MS = 10 * 60 * 1000;

const TAG = '[event_summary]';

let summarizedUntil: Date | null = null;
let running = false;

export const getSummarizedUntil = () => summarizedUntil;

const floorHour = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;

const fmt = (ms: number) => format(ms, 'yyyy-MM-dd HH:mm');

const seconds = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`;

const shortError = (e: any) => {
    const message = String(e?.meta?.message ?? e?.message ?? e).split('\n')[0];

    return `${e?.code ? `${e.code} ` : ''}${message.length > 300 ? `${message.slice(0, 300)}...` : message}`;
};

const resolveFrom = async (now: number) => {
    const recent = floorHour(now) - LOOKBACK_HOURS * HOUR_MS;

    if (summarizedUntil) return { from: Math.min(recent, summarizedUntil.getTime()), reason: 'scheduled' };

    const latest = await EventSummaryDAO.getLatestHour();

    if (latest) return { from: Math.min(recent, latest.getTime() - LOOKBACK_HOURS * HOUR_MS), reason: `resume after ${fmt(latest.getTime())}` };

    console.log(`${TAG} table is empty, looking up the oldest event (scans the whole event table)`);

    const lookupStarted = Date.now();
    const bounds = await EventSummaryDAO.getEventTimeBounds();

    if (!bounds.min) {
        console.log(`${TAG} event table is empty (${seconds(lookupStarted)})`);
        return { from: recent, reason: 'no events' };
    }

    console.log(`${TAG} events span ${fmt(bounds.min.getTime())} to ${fmt(bounds.max!.getTime())} (${seconds(lookupStarted)})`);

    return { from: floorHour(bounds.min.getTime()), reason: 'full backfill' };
};

const refreshOnce = async () => {
    if (running) return;

    running = true;

    const startedAt = Date.now();
    let current: number | null = null;

    try {
        const { from, reason } = await resolveFrom(startedAt);
        const to = floorHour(startedAt) + HOUR_MS;
        const days = Math.ceil((to - from) / DAY_MS);
        const multiDay = days > 1;
        let rows = 0;

        if (multiDay) console.log(`${TAG} refresh ${fmt(from)} to ${fmt(to)} (${days} days, ${reason})`);

        for (let start = from; start < to; start += DAY_MS) {
            const end = Math.min(start + DAY_MS, to);
            const dayStarted = Date.now();

            current = start;

            const { inserted } = await EventSummaryDAO.refresh(new Date(start), new Date(end));

            rows += inserted;

            if (multiDay && inserted > 0) console.log(`${TAG}   ${fmt(start)}: ${inserted} rows in ${seconds(dayStarted)}`);
        }

        summarizedUntil = new Date(floorHour(startedAt - SETTLE_MS));

        if (multiDay) console.log(`${TAG} done: ${rows} rows in ${seconds(startedAt)}, summary reads enabled up to ${fmt(summarizedUntil.getTime())}`);
        else console.log(`${TAG} refreshed ${fmt(from)} to ${fmt(to)} (${reason}): ${rows} rows in ${seconds(startedAt)}`);
    } catch (e) {
        const at = current === null ? 'while finding the start' : `on ${fmt(current)}`;

        console.log(`${TAG} refresh failed ${at} after ${seconds(startedAt)}: ${shortError(e)}`);
        console.log(`${TAG} earlier days are saved; retrying in ${INTERVAL_MS / 60000} min`);
    } finally {
        running = false;
    }
};

export function startEventSummaryRefresh() {
    console.log(`${TAG} job started: every ${INTERVAL_MS / 60000} min, ${LOOKBACK_HOURS} h lookback`);

    const loop = async () => {
        await refreshOnce();
        setTimeout(loop, INTERVAL_MS);
    };

    loop();
}
