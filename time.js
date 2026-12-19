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

module.exports = {
  DEFAULT_TZ,
  todayInTimeZone,
  todayIndia,
};
