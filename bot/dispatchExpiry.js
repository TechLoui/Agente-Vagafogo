const DEFAULT_TIME_ZONE = "America/Sao_Paulo";

function validDateKey(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function currentDateKey(now = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const value = (type) => (parts.find((part) => part.type === type) || {}).value || "";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

function normalizeDateKey(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const date = /^(\d{4}-\d{2}-\d{2})/.exec(raw)?.[1] || "";
  return validDateKey(date) ? date : "";
}

function classifyDispatchValidity(notAfterDate, now = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  if (notAfterDate === undefined || notAfterDate === null || String(notAfterDate).trim() === "") {
    return "sem_validade";
  }
  const limit = normalizeDateKey(notAfterDate);
  if (!limit) return "data_invalida";
  return limit < currentDateKey(now, timeZone) ? "expirado" : "valido";
}

module.exports = {
  classifyDispatchValidity,
  currentDateKey,
  normalizeDateKey,
};
