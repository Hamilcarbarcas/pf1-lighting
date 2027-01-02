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
