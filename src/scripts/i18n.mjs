/**
 * `t()`, and the ordering rule that decides where it can be called. DESIGN.md §10.11.
 *
 * `game.i18n` is empty during `init`: `Game#initialize` calls the `init` hook, then
 * `registerSettings()`, and only then awaits `i18n.initialize()`, so a `localize` call there returns
 * its key verbatim. Nothing in this module localizes at registration time.
 *
 * Registration takes a key instead, localized by Foundry at render:
 *
 * | Registered | Localized by |
 * | --- | --- |
 * | a setting's `name` / `hint` | `applications/settings/config.mjs:116-117` |
 * | a menu's `name` / `label` / `hint` | `templates/settings/config-category.hbs:4,10,14` |
 * | a keybinding's `name` / `hint` | `applications/sidebar/apps/controls-config.mjs:154` |
 * | a scene control tool's `title` | `templates/ui/scene-controls-tools.hbs:5` |
 * | an `ApplicationV2`'s `window.title` | `ApplicationV2#title` |
 * | a `DataField`'s `label` / `hint` | the form-group helper |
 *
 * Those sites hold a literal `"PF1LIGHTING.…"`, keeping a key greppable from JSON entry to
 * consumer. {@link t} covers everything else (window markup, dialogs, notifications, the readout
 * chip), all of which runs long after `ready`.
 *
 * A `DataField`'s `choices` is the exception: Foundry localizes choice labels only with
 * `localize: true`, which `RegionBehaviorConfig` does not pass. `choices` accepts a function,
 * evaluated at render (`model/areas.mjs`).
 *
 * Not translated: the console. `game.pf1Lighting.*` readouts, `console.error` diagnostics, and
 * `TIER_NAME` (what `api.tierName()` hands other modules) stay English as developer output.
 *
 * Settings with `config: false` (§10.6) are plain English too: only `game.pf1Lighting.settings()`
 * prints their names. Only settings with a rendered row are keyed; the two debug overlays likewise.
 * `ui.notifications` is always translated: a toast is UI whatever provoked it.
 */

const ROOT = "PF1LIGHTING";

/**
 * A localized string, at render time only.
 *
 * @param {string} path - Below `PF1LIGHTING.`, e.g. `"Visuals.Levels.Legend"`
 * @param {object} [data] - Interpolation values; switches to `game.i18n.format`
 * @returns {string}
 */
export function t(path, data) {
  const key = `${ROOT}.${path}`;
  return data ? game.i18n.format(key, data) : game.i18n.localize(key);
}
