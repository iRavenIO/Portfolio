"use strict";

// Reads the public free/busy iCal feed for the owner's calendar and turns it
// into a rolling window of office-hour busy blocks. The feed is published with
// "see only free/busy (hide details)", so it carries no titles or attendees;
// nothing but clock times ever leaves this module.

const DEFAULT_FEED_URL =
  "https://calendar.google.com/calendar/ical/kousha%40iraven.io/public/basic.ics";
const DEFAULT_TIME_ZONE = "Europe/Amsterdam";
const DEFAULT_WORKING_HOURS = "08:00-18:00";
const DEFAULT_DAYS = 14;

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 86_400_000;

function zoneOffsetMinutes(instant, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });

  const parts = {};
  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }

  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return (asUtc - instant.getTime()) / 60_000;
}

// Local wall-clock time in `timeZone` to the UTC instant it names. Two passes
// settle the offset correctly across a DST boundary.
function zonedToUtc(year, month, day, hour, minute, timeZone) {
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0);
  let instant = new Date(naive);
  for (let pass = 0; pass < 2; pass += 1) {
    instant = new Date(naive - zoneOffsetMinutes(instant, timeZone) * 60_000);
  }
  return instant;
}

function zonedParts(instant, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });

  const parts = {};
  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }

  return parts;
}

function parseClockText(value) {
  const match = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(String(value == null ? "" : value));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || minute > 59) return null;
  return { hour, minute, total: hour * 60 + minute };
}

function formatMinutes(total) {
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function unfoldIcs(text) {
  return String(text).replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "");
}

function parseIcsValue(value, params, timeZone) {
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (dateOnly) {
    return zonedToUtc(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]), 0, 0, params.TZID || timeZone);
  }

  const stamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(value);
  if (!stamp) return null;

  const [, y, mo, d, h, mi, s, zulu] = stamp;
  if (zulu) return new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)));
  return zonedToUtc(Number(y), Number(mo), Number(d), Number(h), Number(mi), params.TZID || timeZone);
}

function parseBusyIntervals(icsText, timeZone) {
  const intervals = [];
  let current = null;

  for (const line of unfoldIcs(icsText).split("\n")) {
    const trimmed = line.trim();

    if (trimmed === "BEGIN:VEVENT") {
      current = {};
      continue;
    }

    if (trimmed === "END:VEVENT") {
      if (current && current.start && current.end && current.end > current.start) {
        intervals.push({ start: current.start, end: current.end });
      }
      current = null;
      continue;
    }

    if (!current) continue;

    const separator = trimmed.indexOf(":");
    if (separator === -1) continue;

    const [name, ...paramParts] = trimmed.slice(0, separator).split(";");
    if (name !== "DTSTART" && name !== "DTEND") continue;

    const params = {};
    for (const part of paramParts) {
      const equals = part.indexOf("=");
      if (equals > 0) params[part.slice(0, equals).toUpperCase()] = part.slice(equals + 1);
    }

    const parsed = parseIcsValue(trimmed.slice(separator + 1).trim(), params, timeZone);
    if (!parsed) continue;

    if (name === "DTSTART") current.start = parsed;
    else current.end = parsed;
  }

  return intervals;
}

function mergeRanges(ranges) {
  const merged = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
      continue;
    }
    merged.push({ ...range });
  }
  return merged;
}

function buildWeekLabel(first, last) {
  const sameMonth = first.month === last.month && first.year === last.year;
  const head = sameMonth ? `${first.day}` : `${first.day} ${MONTH_NAMES[first.month - 1]}`;
  return `${head} - ${last.day} ${MONTH_NAMES[last.month - 1]} ${last.year}`;
}

function buildAvailability(icsText, options = {}) {
  const timeZone = options.timeZone || DEFAULT_TIME_ZONE;
  const workingHours = options.workingHours || DEFAULT_WORKING_HOURS;
  const dayCount = Number(options.days) > 0 ? Number(options.days) : DEFAULT_DAYS;
  const now = options.now ? new Date(options.now) : new Date();

  const [openText, closeText] = String(workingHours).split("-");
  const open = parseClockText(openText);
  const close = parseClockText(closeText);
  if (!open || !close || close.total <= open.total) {
    throw new Error(`working hours must look like '08:00-18:00', got '${workingHours}'`);
  }

  const intervals = parseBusyIntervals(icsText, timeZone);
  const today = zonedParts(now, timeZone);
  const days = [];
  let firstParts = null;
  let lastParts = null;

  for (let offset = 0; offset < dayCount; offset += 1) {
    const cursor = new Date(Date.UTC(today.year, today.month - 1, today.day) + offset * DAY_MS);
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth() + 1;
    const day = cursor.getUTCDate();
    const weekday = cursor.getUTCDay();
    const parts = { year, month, day };

    if (offset === 0) firstParts = parts;
    lastParts = parts;

    const entry = {
      date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
      label: `${DAY_NAMES[weekday]} ${day}`
    };

    if (weekday === 0 || weekday === 6) {
      entry.closed = true;
      days.push(entry);
      continue;
    }

    const windowStart = zonedToUtc(year, month, day, open.hour, open.minute, timeZone).getTime();
    const windowEnd = zonedToUtc(year, month, day, close.hour, close.minute, timeZone).getTime();
    const span = windowEnd - windowStart;

    const clipped = [];
    for (const interval of intervals) {
      const start = Math.max(interval.start.getTime(), windowStart);
      const end = Math.min(interval.end.getTime(), windowEnd);
      if (end <= start) continue;
      clipped.push({
        start: open.total + Math.round(((start - windowStart) / span) * (close.total - open.total)),
        end: open.total + Math.round(((end - windowStart) / span) * (close.total - open.total))
      });
    }

    entry.busy = mergeRanges(clipped).map((range) => `${formatMinutes(range.start)}-${formatMinutes(range.end)}`);
    days.push(entry);
  }

  return {
    generatedAt: new Date().toISOString(),
    timezoneLabel: timeZone,
    workingHours: `${formatMinutes(open.total)}-${formatMinutes(close.total)}`,
    weekLabel: firstParts && lastParts ? buildWeekLabel(firstParts, lastParts) : "",
    days
  };
}

async function fetchFeed(feedUrl, timeoutMs) {
  const response = await fetch(feedUrl, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: "text/calendar" },
    redirect: "follow"
  });

  if (!response.ok) throw new Error(`calendar feed responded ${response.status}`);

  const text = await response.text();
  if (!text.includes("BEGIN:VCALENDAR")) throw new Error("calendar feed is not iCalendar data");
  return text;
}

function createAvailabilityReader(config = {}) {
  const feedUrl = config.feedUrl || DEFAULT_FEED_URL;
  const ttlMs = Number(config.ttlMs) > 0 ? Number(config.ttlMs) : 300_000;
  const timeoutMs = Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : 8_000;
  const options = {
    timeZone: config.timeZone,
    workingHours: config.workingHours,
    days: config.days
  };

  let cache = null;
  let inFlight = null;

  async function load() {
    const icsText = await fetchFeed(feedUrl, timeoutMs);
    const payload = buildAvailability(icsText, options);
    cache = { at: Date.now(), payload };
    return payload;
  }

  return {
    async read() {
      if (cache && Date.now() - cache.at < ttlMs) {
        return { payload: cache.payload, cached: true };
      }

      if (!inFlight) {
        inFlight = load().finally(() => {
          inFlight = null;
        });
      }

      try {
        return { payload: await inFlight, cached: false };
      } catch (error) {
        // Serve a stale copy rather than nothing when the feed is unreachable.
        if (cache) return { payload: cache.payload, cached: true, stale: true, error: error.message };
        throw error;
      }
    }
  };
}

module.exports = {
  DEFAULT_FEED_URL,
  DEFAULT_TIME_ZONE,
  DEFAULT_WORKING_HOURS,
  buildAvailability,
  createAvailabilityReader,
  parseBusyIntervals,
  zonedToUtc
};
