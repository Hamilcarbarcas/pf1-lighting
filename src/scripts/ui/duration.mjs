/** Spans of game time in words, for the HUD and the Light Effects window. */

import { t } from "../i18n.mjs";

const HOUR = 3600;

/** A span of game time, rounded to the largest readable unit. */
export function duration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return t("Effects.Seconds", { n: s });
  if (s < HOUR) return t("Effects.Minutes", { n: Math.round(s / 60) });
  if (s < 24 * HOUR) return t("Effects.Hours", { n: Math.round(s / HOUR) });
  return t("Effects.Days", { n: Math.round(s / (24 * HOUR)) });
}

const MINUTE = 60;
const DAY = 24 * HOUR;
const UNITS = [["ClockDays", DAY], ["ClockHours", HOUR], ["ClockMinutes", MINUTE], ["ClockSeconds", 1]];

/** A span of game time in its largest units, two unless told otherwise: 3h 20m, 35m 14s. */
export function clock(seconds, units = 2) {
  let rest = Math.max(0, Math.floor(seconds));
  const first = UNITS.findIndex(([, size]) => rest >= size);
  if (first < 0) return t("Fuel.ClockSeconds", { n: 0 });
  const parts = [];
  for (const [key, size] of UNITS.slice(first, first + units)) {
    const n = Math.floor(rest / size);
    rest %= size;
    if (n) parts.push(t(`Fuel.${key}`, { n }));
  }
  return parts.join(" ");
}

/** What a light item's fuel state says in full, for a tooltip. `state` is `light-items.fuelOf`'s. */
export function fuelText(state) {
  if (!state.left) return t("Fuel.EmptyTip", { fuel: state.fuel });
  return t(state.fills ? "Fuel.LeftIn" : "Fuel.LeftOn", { time: clock(state.left) });
}
