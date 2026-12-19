const DEFAULT_TZ = "Asia/Kolkata";

/** Calendar date YYYY-MM-DD in a named IANA time zone. */
function todayInTimeZone(timeZone = DEFAULT_TZ, date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function todayIndia(date = new Date()) {
  return todayInTimeZone(DEFAULT_TZ, date);
}

/** Current hour (0-23) in a named IANA time zone. */
function hourInTimeZone(timeZone = DEFAULT_TZ, date = new Date()) {
  const h = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(date);
  return Number(h);
}

/** Current minute (0-59) in a named IANA time zone (differs from UTC for half-hour offsets like IST). */
function minuteInTimeZone(timeZone = DEFAULT_TZ, date = new Date()) {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone, minute: "2-digit" }).format(date));
}

module.exports = {
  DEFAULT_TZ,
  hourInTimeZone,
  minuteInTimeZone,
  todayInTimeZone,
  todayIndia,
};
